import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("home notify example uses the configured URL and bearer token", async () => {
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

	const result = spawnSync("/bin/sh", ["-c", 'curl() { printf "%s\\0" "$@"; }\n' + example], {
		env: { PING_URL: "https://fixture.example", STEVE_BOT_SECRET: "fixture-token" },
		encoding: "utf8",
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0);
	assert.deepEqual(result.stdout.split("\0"), [
		"-sS",
		"https://fixture.example/notify",
		"-H",
		"content-type: application/json",
		"-H",
		"authorization: Bearer fixture-token",
		"-d",
		'{"title":"steve","body":"deploy finished","tag":"ci"}',
		"",
	]);
});
