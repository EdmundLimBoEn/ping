import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listDevices, listInbox } from "../src/db";
import { hmacHex } from "../src/hash";
import worker from "../src/index";

const SECRET = "transport-test-secret";
const TOKENS = ["ab", "cd", "ef"].map((value) => value.repeat(32));

describe("notify APNs failures", () => {
	let p8: string;
	beforeAll(async () => {
		const keyPair = await crypto.subtle.generateKey(
			{ name: "ECDSA", namedCurve: "P-256" },
			true,
			["sign", "verify"],
		) as CryptoKeyPair;
		const key = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey) as ArrayBuffer);
		p8 = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...key))}\n-----END PRIVATE KEY-----`;
	});

	beforeEach(async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		await env.DB.prepare("DELETE FROM bot_notification_rate_limits").run();
		await env.DB.prepare("DELETE FROM notifications").run();
		await env.DB.prepare("DELETE FROM devices").run();
		await env.DB.prepare("DELETE FROM bots").run();
		await env.DB.prepare(
			"UPDATE prefs SET muted = 0, timezone = 'UTC', quiet_start = NULL, quiet_end = NULL, muted_tags = '[]'",
		).run();
		await env.DB.prepare("INSERT INTO bots (slug, secret_hash, created_at) VALUES (?, ?, ?)")
			.bind("transport-test", await hmacHex(env.BOT_KEY_PEPPER, SECRET), Date.now())
			.run();
		for (const token of TOKENS) {
			await env.DB.prepare("INSERT INTO devices (token, environment, updated_at) VALUES (?, ?, ?)")
				.bind(token, "sandbox", Date.now())
				.run();
		}
	});

	afterEach(() => vi.restoreAllMocks());

	it.each([true, false])("persists before dispatch (insert fails: %s)", async (insertFails) => {
		await env.DB.prepare("DELETE FROM devices WHERE token != ?").bind(TOKENS[0]).run();
		if (insertFails) {
			await env.DB.prepare(
				"CREATE TRIGGER reject_notification_insert BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'insert failed'); END",
			).run();
		}
		let duringDispatch: Awaited<ReturnType<typeof listInbox>> | undefined;
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			duringDispatch = await listInbox(env.DB, 50);
			return new Response(null, { status: 200 });
		});
		try {
			const response = await worker.fetch(
				new Request("https://ping.test/notify", {
					method: "POST",
					headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
					body: JSON.stringify({ title: "build", body: "green" }),
				}),
				{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
			);
			if (insertFails) {
				expect(response.status).toBe(500);
				expect(fetchMock).not.toHaveBeenCalled();
				expect(await listInbox(env.DB, 50)).toEqual([]);
			} else {
				expect(response.status).toBe(200);
				const result = await response.json() as { id: string };
				expect(result).toMatchObject({ push: "sent", sent: 1, failed: 0 });
				expect(fetchMock).toHaveBeenCalledTimes(1);
				expect(duringDispatch).toMatchObject([{ id: result.id, push: "pending", skip_reason: null }]);
				expect(await listInbox(env.DB, 50)).toMatchObject([{ id: result.id, push: "sent", skip_reason: null }]);
			}
		} finally {
			if (insertFails) await env.DB.prepare("DROP TRIGGER reject_notification_insert").run();
		}
	});

	it("returns the delivery result when the final outcome write fails", async () => {
		await env.DB.prepare("DELETE FROM devices WHERE token != ?").bind(TOKENS[0]).run();
		await env.DB.prepare(
			"CREATE TRIGGER reject_notification_update BEFORE UPDATE ON notifications BEGIN SELECT RAISE(ABORT, 'update failed'); END",
		).run();
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
		try {
			const response = await worker.fetch(
				new Request("https://ping.test/notify", {
					method: "POST",
					headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
					body: JSON.stringify({ title: "build", body: "green" }),
				}),
				{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
			);
			expect(response.status).toBe(200);
			const result = await response.json() as { id: string };
			expect(result).toMatchObject({ id: expect.any(String), push: "sent", reason: null, sent: 1, failed: 0 });
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(await listInbox(env.DB, 50)).toMatchObject([{ id: result.id, push: "pending", skip_reason: null }]);
		} finally {
			await env.DB.prepare("DROP TRIGGER reject_notification_update").run();
		}
	});

	it.each([
		{
			scenario: "title at 200 units",
			title: "t".repeat(199) + "😀",
			body: "green",
			expectedTitle: "t".repeat(199),
			expectedBody: "green",
		},
		{
			scenario: "body at 2000 units",
			title: "build",
			body: "b".repeat(1999) + "😀",
			expectedTitle: "build",
			expectedBody: "b".repeat(1999),
		},
		{
			scenario: "whole pairs ending at both limits",
			title: "t".repeat(198) + "😀x",
			body: "b".repeat(1998) + "😀x",
			expectedTitle: "t".repeat(198) + "😀",
			expectedBody: "b".repeat(1998) + "😀",
		},
	])("clips notification text without splitting surrogate pairs: $scenario", async ({ title, body, expectedTitle, expectedBody }) => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
		const response = await worker.fetch(
			new Request("https://ping.test/notify", {
				method: "POST",
				headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
				body: JSON.stringify({ title, body }),
			}),
			{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ push: "sent", sent: 3, failed: 0 });
		const expected = { title: expectedTitle, body: expectedBody };
		expect(await listInbox(env.DB, 50)).toMatchObject([expected]);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		for (const [, init] of fetchMock.mock.calls) {
			expect(JSON.parse(init!.body as string).aps.alert).toEqual(expected);
		}
	});

	it.each([
		{ scenario: "corrected environment", environment: "production", elapsed: 0 },
		{ scenario: "refreshed timestamp", environment: "sandbox", elapsed: 1000 },
		{ scenario: "refresh in the same millisecond", environment: "sandbox", elapsed: 0 },
		{ scenario: "unchanged registration", environment: null, elapsed: 0 },
	])("only removes an invalid registration if unchanged: $scenario", async ({ environment, elapsed }) => {
		const registeredAt = 1_800_000_000_000;
		await env.DB.prepare("UPDATE devices SET updated_at = ?").bind(registeredAt).run();
		const started = Promise.withResolvers<void>();
		const rejection = Promise.withResolvers<Response>();
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (String(input).endsWith(`/3/device/${TOKENS[0]}`)) {
				started.resolve();
				return rejection.promise;
			}
			return new Response(null, { status: 200 });
		});
		const pending = worker.fetch(
			new Request("https://ping.test/notify", {
				method: "POST",
				headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
				body: JSON.stringify({ title: "build", body: "green" }),
			}),
			{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
		);
		await started.promise;
		try {
			if (environment) {
				vi.spyOn(Date, "now").mockReturnValue(registeredAt + elapsed);
				const response = await worker.fetch(
					new Request("https://ping.test/devices", {
						method: "POST",
						headers: { authorization: `Bearer ${env.OWNER_SECRET}`, "content-type": "application/json" },
						body: JSON.stringify({ token: TOKENS[0], environment }),
					}),
					env,
				);
				expect(response.status).toBe(200);
			}
		} finally {
			rejection.resolve(new Response(JSON.stringify({ reason: "BadDeviceToken" }), { status: 400 }));
			await pending;
		}
		const response = await pending;
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ sent: 2, failed: 1, push: "sent" });
		expect(fetchMock).toHaveBeenCalledWith(
			`https://api.sandbox.push.apple.com/3/device/${TOKENS[0]}`,
			expect.any(Object),
		);
		const devices = await listDevices(env.DB);
		expect(devices).toHaveLength(environment ? 3 : 2);
		const refreshed = devices.find((device) => device.token === TOKENS[0]);
		if (environment) {
			expect(refreshed).toMatchObject({ token: TOKENS[0], environment });
		} else {
			expect(refreshed).toBeUndefined();
		}
	});

	it.each([
		{ scenario: "older", offset: -1, removed: false },
		{ scenario: "equal", offset: 0, removed: false },
		{ scenario: "newer", offset: 1, removed: true },
		{ scenario: "missing", offset: null, removed: false },
	])("only removes a registration for a newer APNs invalidation: $scenario", async ({ offset, removed }) => {
		const registeredAt = 1_800_000_000_000;
		await env.DB.prepare("UPDATE devices SET updated_at = ?").bind(registeredAt).run();
		const before = await listDevices(env.DB);
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (String(input).endsWith(`/3/device/${TOKENS[0]}`)) {
				return new Response(JSON.stringify({
					reason: "Unregistered",
					timestamp: offset === null ? undefined : registeredAt + offset,
				}), { status: 410 });
			}
			return new Response(null, { status: 200 });
		});
		const response = await worker.fetch(
			new Request("https://ping.test/notify", {
				method: "POST",
				headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
				body: JSON.stringify({ title: "build", body: "green" }),
			}),
			{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ sent: 2, failed: 1, push: "sent" });
		expect(await listDevices(env.DB)).toEqual(
			removed ? before.filter((device) => device.token !== TOKENS[0]) : before,
		);
	});

	it("continues delivery and stores the inbox when stale-device cleanup fails", async () => {
		const devices = await listDevices(env.DB);
		await env.DB.prepare(
			"CREATE TRIGGER reject_device_cleanup BEFORE DELETE ON devices BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END",
		).run();
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (String(input).endsWith(`/3/device/${devices[1].token}`)) {
				return new Response(JSON.stringify({ reason: "BadDeviceToken" }), { status: 400 });
			}
			return new Response(null, { status: 200 });
		});

		try {
			const response = await worker.fetch(
				new Request("https://ping.test/notify", {
					method: "POST",
					headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
					body: JSON.stringify({ title: "build", body: "green", tag: "ci" }),
				}),
				{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
			);

			expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(
				devices.map((device) => `https://api.sandbox.push.apple.com/3/device/${device.token}`),
			);
			expect(response.status).toBe(200);
			const result = (await response.json()) as { id: string };
			expect(result).toMatchObject({ sent: 2, failed: 1, push: "sent" });
			expect(await listInbox(env.DB, 50)).toEqual([
				{
					id: result.id,
					bot: "transport-test",
					title: "build",
					body: "green",
					tag: "ci",
					created_at: expect.any(Number),
					push: "sent",
					skip_reason: null,
				},
			]);
			expect(await listDevices(env.DB)).toEqual(devices);
		} finally {
			await env.DB.prepare("DROP TRIGGER reject_device_cleanup").run();
		}
	});

	it.each(["fetch", "error body"] as const)("delivers to a healthy device before two stalled APNs %s deadlines", async (stage) => {
		const devices = await listDevices(env.DB);
		const controllers: AbortController[] = [];
		const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const controller = new AbortController();
			controllers.push(controller);
			return controller.signal;
		});
		const stalledSignals: AbortSignal[] = [];
		let healthyDelivered = false;
		const healthyAtDeadline: boolean[] = [];
		const onAbort = vi.fn();
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (devices.slice(0, 2).some((device) => String(input).endsWith(`/3/device/${device.token}`))) {
				const signal = init?.signal;
				if (!signal) throw new Error("Missing APNs deadline");
				stalledSignals.push(signal);
				const stall = (reject: (reason: unknown) => void) => {
					signal.addEventListener("abort", () => {
						onAbort();
						reject(signal.reason);
					}, { once: true });
					setTimeout(() => {
						healthyAtDeadline.push(healthyDelivered);
						controllers.find((controller) => controller.signal === signal)!.abort(new DOMException("Deadline exceeded", "TimeoutError"));
					}, 0);
				};
				if (stage === "fetch") return new Promise<Response>((_, reject) => stall(reject));
				const body = new ReadableStream<Uint8Array>({
					pull(controller) {
						stall((reason) => controller.error(reason));
					},
				}, { highWaterMark: 0 });
				return new Response(body, { status: 410 });
			}
			healthyDelivered = true;
			return new Response(null, { status: 200 });
		});

		const response = await worker.fetch(
			new Request("https://ping.test/notify", {
				method: "POST",
				headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
				body: JSON.stringify({ title: "build", body: "green" }),
			}),
			{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
		);

		expect(timeout.mock.calls).toEqual([[5_000], [5_000], [5_000]]);
		expect(healthyAtDeadline).toEqual([true, true]);
		expect(stalledSignals).toEqual(controllers.slice(0, 2).map((controller) => controller.signal));
		for (const signal of stalledSignals) {
			expect(signal.aborted).toBe(true);
			expect(signal.reason.name).toBe("TimeoutError");
		}
		expect(onAbort).toHaveBeenCalledTimes(2);
		expect(response.status).toBe(200);
		const result = (await response.json()) as { id: string };
		expect(result).toMatchObject({ sent: 1, failed: 2, push: "sent" });
		expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(
			devices.map((device) => `https://api.sandbox.push.apple.com/3/device/${device.token}`),
		);
		expect(await listDevices(env.DB)).toEqual(devices);
		expect(await listInbox(env.DB, 50)).toMatchObject([
			{ id: result.id, bot: "transport-test", title: "build", body: "green", push: "sent" },
		]);
	}, 2_000);

	it("starts queued APNs deadlines only when a dispatch slot becomes free", async () => {
		for (const token of ["01", "02", "03", "04"]) {
			await env.DB.prepare("INSERT INTO devices (token, environment, updated_at) VALUES (?, ?, ?)")
				.bind(token.repeat(32), "sandbox", Date.now())
				.run();
		}
		const controllers: AbortController[] = [];
		const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const controller = new AbortController();
			controllers.push(controller);
			return controller.signal;
		});
		const deadlinesAtRelease: number[] = [];
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
			const signal = init!.signal!;
			const controller = controllers.find((controller) => controller.signal === signal)!;
			if (controllers.indexOf(controller) < 6) {
				return new Promise<Response>((_, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					setTimeout(() => {
						deadlinesAtRelease.push(timeout.mock.calls.length);
						controller.abort(new DOMException("Deadline exceeded", "TimeoutError"));
					}, 0);
				});
			}
			expect(signal.aborted).toBe(false);
			return new Response(null, { status: 200 });
		});

		const response = await worker.fetch(
			new Request("https://ping.test/notify", {
				method: "POST",
				headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
				body: JSON.stringify({ title: "build", body: "green" }),
			}),
			{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
		);

		expect(deadlinesAtRelease[0]).toBe(6);
		expect(timeout.mock.calls).toEqual(Array.from({ length: 7 }, () => [5_000]));
		expect(fetchMock).toHaveBeenCalledTimes(7);
		expect(await response.json()).toMatchObject({ sent: 1, failed: 6, push: "sent" });
	});

	it.each([
		{ scenario: "successful transport", sent: 3, failed: 0, push: "sent" },
		{ scenario: "complete transport failure", sent: 0, failed: 3, push: "failed" },
		{ scenario: "partial transport failure", sent: 2, failed: 1, push: "sent" },
	])("consumes exactly one quota slot for $scenario", async ({ sent, failed, push }) => {
		const now = Date.now();
		await env.DB.prepare("INSERT INTO bot_notification_rate_limits (bot, window_start, count) VALUES (?, ?, ?)")
			.bind("transport-test", now, 19)
			.run();

		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (failed === 3 || (failed === 1 && String(input).endsWith(`/3/device/${TOKENS[1]}`))) {
				throw new TypeError("fetch failed");
			}
			return new Response(null, { status: 200 });
		});
		const notify = () => worker.fetch(
			new Request("https://ping.test/notify", {
				method: "POST",
				headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
				body: JSON.stringify({ title: "build", body: "green" }),
			}),
			{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
		);
		const quotaCount = () => env.DB.prepare("SELECT count FROM bot_notification_rate_limits WHERE bot = ?")
			.bind("transport-test")
			.first("count");

		const accepted = await notify();
		expect(accepted.status).toBe(200);
		expect(await accepted.json()).toMatchObject({ push, sent, failed });
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(await quotaCount()).toBe(20);

		const rejected = await notify();
		expect(rejected.status).toBe(429);
		expect(await rejected.json()).toEqual({ error: "rate_limited" });
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(await quotaCount()).toBe(20);
		expect(await listInbox(env.DB, 50)).toMatchObject([{ bot: "transport-test", push }]);
	});

	it.each([
		{ scenario: "the middle device fails", allFail: false, sent: 2, failed: 1, push: "sent" },
		{ scenario: "every device fails", allFail: true, sent: 0, failed: 3, push: "failed" },
	])("preserves the inbox and attempts every device when $scenario", async ({ allFail, sent, failed, push }) => {
		const devices = await listDevices(env.DB);
		// Mock the transport so the worker exercises the real APNs delivery code.
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (allFail || String(input).endsWith(`/3/device/${devices[1].token}`)) {
				throw new TypeError("fetch failed");
			}
			return new Response(null, { status: 200, headers: { "apns-id": "test-apns-id" } });
		});

		const response = await worker.fetch(
			new Request("https://ping.test/notify", {
				method: "POST",
				headers: {
					authorization: `Bearer ${SECRET}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ title: "build", body: "green", tag: "ci" }),
			}),
			{ ...env, APNS_P8: p8, APNS_KEY_ID: "TRANSPORT", APNS_DRY_RUN: "0" },
		);

		expect(response.status).toBe(200);
		const result = (await response.json()) as { id: string };
		expect(result).toEqual({
			id: expect.any(String),
			bot: "transport-test",
			push,
			reason: null,
			sent,
			failed,
		});
		expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(
			devices.map((device) => `https://api.sandbox.push.apple.com/3/device/${device.token}`),
		);
		expect(await listInbox(env.DB, 50)).toEqual([
			{
				id: result.id,
				bot: "transport-test",
				title: "build",
				body: "green",
				tag: "ci",
				created_at: expect.any(Number),
				push,
				skip_reason: null,
			},
		]);
		expect(await listDevices(env.DB)).toEqual(devices);
	});
});
