import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { unstable_getVarsForDev } from "wrangler";

const script = fileURLToPath(new URL("../scripts/mint-bot-key.mjs", import.meta.url));

for (const [name, args] of [
	["unknown flag", ["fixture", "--apply-local", "--unknown"]],
	["extra slug", ["fixture", "extra", "--apply-remote"]],
]) {
	test(`rejects ${name} before minting or invoking Wrangler`, () => {
		const cwd = mkdtempSync(join(tmpdir(), "ping-mint-"));
		try {
			const marker = join(cwd, "wrangler-called");
			writeFileSync(join(cwd, "npx"), '#!/bin/sh\ntouch wrangler-called\n', { mode: 0o755 });
			const result = spawnSync(process.execPath, [script, ...args], {
				cwd,
				env: { PATH: cwd + ":/usr/bin:/bin", BOT_KEY_PEPPER: "throwaway-test-pepper" },
				encoding: "utf8",
			});
			assert.ifError(result.error);
			assert.equal(result.status, 2);
			assert.equal(result.stdout.length, 0, "unexpected credential output");
			assert.match(result.stderr, /Usage:/);
			assert.equal(existsSync(marker), false, "Wrangler was invoked");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
}

test("quickstart mint examples generate distinct keys for their labeled targets", () => {
	const cwd = mkdtempSync(join(tmpdir(), "ping-mint-"));
	try {
		writeFileSync(join(cwd, "npx"), '#!/bin/sh\nprintf "Wrangler argument: %s\\n" "$@"\n', { mode: 0o755 });
		const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
		const secrets = [];
		for (const [label, target] of [["Local", "local"], ["Remote", "remote"]]) {
			const section = readme.split(`### ${label} setup\n`)[1]?.split(/\n#{2,3} /)[0];
			const commands = [...(section ?? "").matchAll(/^node scripts\/mint-bot-key\.mjs (.+)$/gm)];
			assert.equal(commands.length, 1, `expected one ${label} mint example`);
			const args = commands[0][1].split(" ");
			const pepper = randomBytes(24).toString("hex");
			const result = spawnSync(process.execPath, [script, ...args], {
				cwd,
				env: { PATH: cwd + ":/usr/bin:/bin", BOT_KEY_PEPPER: pepper },
				encoding: "utf8",
			});
			assert.equal(result.status, 0, "mint failed");
			const secret = result.stdout.match(/^Secret \(shown once\): (png_[\w-]+)$/m)?.[1];
			assert.ok(secret, "missing mint output");
			const calls = [...result.stdout.matchAll(/^Wrangler argument: (--local|--remote)$/gm)];
			assert.deepEqual(calls.map((call) => call[1]), [`--${target}`]);
			const digest = result.stdout.match(/^Wrangler argument: INSERT INTO bots .+ VALUES \('steve', '([a-f0-9]{64})', /m)?.[1];
			const expected = createHmac("sha256", pepper).update(secret).digest("hex");
			assert.ok(digest === expected, `mint output does not match ${target} digest`);
			secrets.push(secret);
		}
		assert.ok(secrets[0] !== secrets[1], "mint invocations reused a secret");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("minted keys authenticate and rotate with Wrangler's .dev.vars semantics", async (t) => {
	const pepper = randomBytes(24).toString("hex");
	const otherPepper = randomBytes(24).toString("hex");
	const worker = await build({
		entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
		bundle: true,
		format: "esm",
		write: false,
	});
	for (const [name, baseline, rotated, override] of [
		["LF", `BOT_KEY_PEPPER=${pepper}\n`, `BOT_KEY_PEPPER=${pepper}\n`],
		["CRLF", `BOT_KEY_PEPPER=${pepper}\n`, `BOT_KEY_PEPPER=${pepper}\r\n`],
		["double-quoted CRLF", `BOT_KEY_PEPPER="${pepper}\nsecond"\n`, `BOT_KEY_PEPPER="${pepper}\r\nsecond"\r\n`],
		["single quotes", `BOT_KEY_PEPPER=${pepper}\n`, `BOT_KEY_PEPPER='${pepper}'\n`],
		["environment override", `BOT_KEY_PEPPER=${pepper}\n`, `BOT_KEY_PEPPER=${otherPepper}\r\n`, pepper],
	]) {
		await t.test(name, async () => {
			const cwd = mkdtempSync(join(tmpdir(), "ping-mint-"));
			let mf;
			try {
				const varsPath = join(cwd, ".dev.vars");
				writeFileSync(varsPath, rotated, { mode: 0o600 });
				const bindings = unstable_getVarsForDev(
					join(cwd, "wrangler.jsonc"),
					undefined,
					{},
					undefined,
					true,
				);
				mf = new Miniflare(convertV4MiniflareOptions({
					modules: true,
					script: worker.outputFiles[0].text,
					compatibilityDate: "2026-10-19",
					bindings: { BOT_KEY_PEPPER: override ?? bindings.BOT_KEY_PEPPER.value },
					d1Databases: ["DB"],
				}));
				const db = await mf.getD1Database("DB");
				await db.exec("CREATE TABLE bots (slug TEXT PRIMARY KEY, secret_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);");
				async function mint(contents, environmentPepper) {
					writeFileSync(varsPath, contents, { mode: 0o600 });
					const result = spawnSync(process.execPath, [script, "fixture"], {
						cwd,
						env: environmentPepper ? { BOT_KEY_PEPPER: environmentPepper } : {},
						encoding: "utf8",
					});
					assert.equal(result.status, 0, "mint failed");
					const secret = result.stdout.match(/^Secret \(shown once\): (png_[\w-]+)$/m)?.[1];
					const sql = result.stdout.split("\nSQL:\n")[1];
					assert.ok(secret && sql, "missing mint output");
					try {
						await db.prepare(sql).run();
					} catch {
						assert.fail("minted SQL failed");
					}
					return secret;
				}
				async function authenticate(secret, expectedStatus, expectedError) {
					// An authenticated request reaches title validation before notification delivery.
					const response = await mf.dispatchFetch("https://ping.test/notify", {
						method: "POST",
						headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
						body: "{}",
					});
					assert.equal(response.status, expectedStatus);
					assert.ok((await response.json()).error === expectedError, "unexpected response error");
				}
				const old = await mint(baseline);
				await authenticate(old, 400, "invalid_title");
				const current = await mint(rotated, override);
				await authenticate(current, 400, "invalid_title");
				await authenticate(old, 401, "unauthorized");
			} finally {
				await mf?.dispose();
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	}
});
