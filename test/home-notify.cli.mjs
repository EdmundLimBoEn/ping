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

const mockCurl = 'curl() { printf "%s\\n" "$@"; if [ "$3" = --write-out ]; then printf 200; fi; }\n';

function readmeCurlExamples(readme) {
	return [...readme.matchAll(/```bash\n([\s\S]*?)\n```/g)]
		.map((match) => match[1])
		.filter((command) => command.includes("curl -sS"));
}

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
	const example = (await response.text()).match(/<pre>([\s\S]*?)<\/pre>/)?.[1];
	assert.ok(example, "notify example is missing");

	for (const base of ["https://fixture.example", "https://fixture.example/"]) {
		const result = spawnSync("/bin/sh", ["-c", mockCurl + example], {
			env: { PING_URL: base, STEVE_BOT_SECRET: "fixture-token" },
			encoding: "utf8",
		});
		assert.ifError(result.error);
		assert.equal(result.status, 0);
		assert.deepEqual(result.stdout.split("\n"), [
			"-sS",
			"--fail-with-body",
			"--write-out",
			"%{http_code}",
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
	let body;
	let destinationRequests = 0;
	const server = createServer((request, response) => {
		request.resume();
		if (request.url === "/destination") {
			destinationRequests++;
			response.writeHead(200);
			response.end();
			return;
		}
		response.writeHead(status, {
			"content-type": "application/json",
			...(status === 307 ? { location: "/destination" } : {}),
		});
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

	const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
	const notifyExamples = readmeCurlExamples(readme).filter((command) => command.includes("/notify"));
	assert.equal(notifyExamples.length, 2);
	for (const command of [example, ...notifyExamples]) {
		status = 200;
		body = '{"id":"fixture-id","bot":"steve","push":"none","reason":"no_devices","sent":0,"failed":0}';
		const success = await run("/bin/sh", ["-c", command], options);
		assert.equal(success.stdout, body);

		status = 429;
		body = '{"error":"rate_limited"}';
		await assert.rejects(run("/bin/sh", ["-c", command], options), (error) => {
			assert.equal(error.code, 22);
			assert.equal(error.stdout, body);
			return true;
		});
		status = 307;
		body = '{"error":"redirect"}';
		await assert.rejects(run("/bin/sh", ["-c", command], options), (error) => {
			assert.equal(error.code, 1);
			assert.equal(error.stdout, body);
			return true;
		});
		assert.equal(destinationRequests, 0);
	}
});

test("README curl examples use exact URLs with either base URL form", async () => {
	const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
	const examples = readmeCurlExamples(readme);
	assert.equal(examples.length, 3);

	function assertExampleUrls(examples) {
		for (const base of ["https://fixture.example", "https://other-fixture.example/"]) {
			const urls = examples.map((example) => {
				const result = spawnSync("/bin/sh", ["-c", mockCurl + example], {
					env: { PING_URL: base, STEVE_BOT_SECRET: "fixture-token", OWNER_SECRET: "fixture-owner" },
					encoding: "utf8",
				});
				assert.ifError(result.error);
				assert.equal(result.status, 0);
				return result.stdout.split("\n").find((arg) => arg.startsWith("https://"));
			});
			const origin = new URL(base).origin;
			assert.deepEqual(urls, [`${origin}/notify`, `${origin}/notify`, `${origin}/inbox`]);
		}
	}

	assertExampleUrls(examples);
	const fixedHostExamples = examples.map((example) => example.replaceAll("${PING_URL%/}", "https://fixture.example"));
	assert.throws(() => assertExampleUrls(fixedHostExamples), { code: "ERR_ASSERTION", operator: "deepStrictEqual" });
});
