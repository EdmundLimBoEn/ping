import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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
