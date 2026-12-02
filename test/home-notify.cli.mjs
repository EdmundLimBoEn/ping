import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("home notify example uses the configured URL and bearer token", async (t) => {
	const worker = await build({
		entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
		bundle: true,
		format: "esm",
		write: false,
	});
	const { default: app } = await import(
		"data:text/javascript;base64," + Buffer.from(worker.outputFiles[0].text).toString("base64")
	);
	const response = await app.fetch(new Request("https://ping.test/"), {});
	assert.equal(response.status, 200);
	const example = (await response.text()).match(/<pre>(curl[\s\S]*?)<\/pre>/)?.[1];
	assert.ok(example, "notify example is missing");

	for (const base of ["https://fixture.example", "https://fixture.example/"]) {
		const result = spawnSync("/bin/sh", ["-c", 'curl() { printf "%s\\0" "$@"; }\n' + example], {
			env: { PING_URL: base, STEVE_BOT_SECRET: "fixture-token" },
			encoding: "utf8",
		});
		assert.ifError(result.error);
		assert.equal(result.status, 0);
		assert.deepEqual(result.stdout.split("\0"), [
			"-sS",
			"--fail-with-body",
			"https://fixture.example/notify",
			"-H",
			"content-type: application/json",
			"-H",
			"authorization: Bearer fixture-token",
			"-d",
			'{"title":"steve","body":"deploy finished","tag":"ci"}',
			"",
		]);
	}

	const run = promisify(execFile);
	let status = 200;
	let body = '{"ok":true}';
	const server = createServer((request, response) => {
		request.resume();
		response.writeHead(status, { "content-type": "application/json" });
		response.end(body);
	});
	t.after(() => new Promise((resolve) => server.close(resolve)));
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const curlHome = await mkdtemp(join(tmpdir(), "ping-curl-"));
	t.after(() => rm(curlHome, { recursive: true, force: true }));
	const options = {
		env: {
			PATH: process.env.PATH,
			CURL_HOME: curlHome,
			PING_URL: `http://127.0.0.1:${server.address().port}`,
			STEVE_BOT_SECRET: "fixture-token",
			NO_PROXY: "*",
		},
		encoding: "utf8",
		timeout: 5000,
	};

	const success = await run("/bin/sh", ["-c", example], options);
	assert.equal(success.stdout, body);

	status = 429;
	body = '{"error":"rate_limited"}';
	await assert.rejects(run("/bin/sh", ["-c", example], options), (error) => {
		assert.equal(error.code, 22);
		assert.equal(error.stdout, body);
		return true;
	});
});

test("README curl examples use exact URLs with either base URL form", async () => {
	const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
	const examples = [...readme.matchAll(/```bash\n(curl[\s\S]*?)\n```/g)].map((match) => match[1]);
	assert.equal(examples.length, 3);

	function assertExampleUrls(examples) {
		for (const base of ["https://fixture.example", "https://other-fixture.example/"]) {
			const urls = examples.map((example) => {
				const result = spawnSync("/bin/sh", ["-c", 'curl() { printf "%s\\0" "$@"; }\n' + example], {
					env: { PING_URL: base, STEVE_BOT_SECRET: "fixture-token", OWNER_SECRET: "fixture-owner" },
					encoding: "utf8",
				});
				assert.ifError(result.error);
				assert.equal(result.status, 0);
				return result.stdout.split("\0")[2];
			});
			const origin = new URL(base).origin;
			assert.deepEqual(urls, [`${origin}/notify`, `${origin}/notify`, `${origin}/inbox`]);
		}
	}

	assertExampleUrls(examples);
	const fixedHostExamples = examples.map((example) => example.replaceAll("${PING_URL%/}", "https://fixture.example"));
	assert.throws(() => assertExampleUrls(fixedHostExamples), { code: "ERR_ASSERTION", operator: "deepStrictEqual" });
});
