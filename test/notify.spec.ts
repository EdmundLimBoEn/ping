import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import * as apns from "../src/apns";
import * as db from "../src/db";
import { hmacHex } from "../src/hash";

const OWNER = "test-owner-secret";
const STEVE = "steve-secret";
const OTHER = "other-test-secret";
const DEVICE = "ab".repeat(32);

async function seed() {
	const secretHash = await hmacHex("pepper", STEVE);
	await env.DB.prepare("DELETE FROM bot_notification_rate_limits").run();
	await env.DB.prepare("DELETE FROM bots").run();
	await env.DB.prepare("DELETE FROM devices").run();
	await env.DB.prepare("DELETE FROM notifications").run();
	await env.DB.prepare(
		"UPDATE prefs SET muted = 0, timezone = 'UTC', quiet_start = NULL, quiet_end = NULL, muted_tags = '[]'",
	).run();
	await env.DB.prepare("INSERT INTO bots (slug, secret_hash, created_at) VALUES (?, ?, ?)")
		.bind("steve", secretHash, Date.now())
		.run();
	await env.DB.prepare("INSERT INTO bots (slug, secret_hash, created_at) VALUES (?, ?, ?)")
		.bind("other", await hmacHex("pepper", OTHER), Date.now())
		.run();
}

function ownerHeaders(): HeadersInit {
	return {
		authorization: `Bearer ${OWNER}`,
		"content-type": "application/json",
	};
}

async function notify(extra: Record<string, unknown> = {}, secret = STEVE) {
	return SELF.fetch("https://ping.test/notify", {
		method: "POST",
		headers: {
			authorization: `Bearer ${secret}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({ title: "build", body: "green", tag: "ci", ...extra }),
	});
}

describe("notify delivery", () => {
	beforeEach(seed);

	it("stores an inbox row when no devices are registered", async () => {
		const response = await notify();
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			bot: "steve",
			push: "none",
			reason: "no_devices",
			sent: 0,
		});
		const inbox = await SELF.fetch("https://ping.test/inbox", {
			headers: { authorization: `Bearer ${OWNER}` },
		});
		const payload = (await inbox.json()) as {
			groups: { bot: string; items: { title: string; push: string }[] }[];
		};
		expect(payload.groups).toHaveLength(1);
		expect(payload.groups[0].bot).toBe("steve");
		expect(payload.groups[0].items[0].title).toBe("build");
		expect(payload.groups[0].items[0].push).toBe("none");
	});

	it("skips push when muted and still writes the inbox", async () => {
		await SELF.fetch("https://ping.test/prefs", {
			method: "PUT",
			headers: ownerHeaders(),
			body: JSON.stringify({ muted: true, timezone: "UTC" }),
		});
		const response = await notify();
		expect(await response.json()).toMatchObject({
			push: "skipped",
			reason: "muted",
		});
	});

	it("skips push for a muted tag", async () => {
		await SELF.fetch("https://ping.test/prefs", {
			method: "PUT",
			headers: ownerHeaders(),
			body: JSON.stringify({ muted: false, timezone: "UTC", muted_tags: ["ci"] }),
		});
		const muted = await notify();
		expect(await muted.json()).toMatchObject({ push: "skipped", reason: "muted_tag" });
		const other = await notify({ tag: "chat" });
		expect(await other.json()).toMatchObject({ push: "none", reason: "no_devices" });
	});

	it("skips push during quiet hours", async () => {
		const fixedNow = new Date("2026-11-05T12:00:00Z");
		const preferences = {
			muted: false,
			timezone: "UTC",
			quiet: { start: "11:00", end: "13:00" },
		};
		const prefs = await SELF.fetch("https://ping.test/prefs", {
			method: "PUT",
			headers: ownerHeaders(),
			body: JSON.stringify(preferences),
		});
		expect(prefs.status).toBe(200);
		expect(await prefs.json()).toMatchObject(preferences);

		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(fixedNow);
			// Call the handler in this isolate so it observes the mocked Date.
			const response = await worker.fetch(
				new Request("https://ping.test/notify", {
					method: "POST",
					headers: {
						authorization: `Bearer ${STEVE}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ title: "build", body: "green", tag: "ci" }),
				}),
				env,
			);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				push: "skipped",
				reason: "quiet_hours",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("sends in dry-run after a device is registered", async () => {
		await SELF.fetch("https://ping.test/devices", {
			method: "POST",
			headers: ownerHeaders(),
			body: JSON.stringify({ token: DEVICE, environment: "sandbox" }),
		});
		const response = await notify();
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			bot: "steve",
			push: "sent",
			reason: null,
			sent: 1,
			failed: 0,
		});
	});
});

describe("notification quota", () => {
	beforeEach(seed);

	it("limits concurrent dummy notifications without storing rejected requests", async () => {
		await SELF.fetch("https://ping.test/devices", {
			method: "POST",
			headers: ownerHeaders(),
			body: JSON.stringify({ token: DEVICE, environment: "sandbox" }),
		});
		const responses = await Promise.all(Array.from({ length: 30 }, () => notify()));
		const accepted = responses.filter((response) => response.status === 200);
		const rejected = responses.filter((response) => response.status === 429);
		expect(accepted).toHaveLength(20);
		expect(rejected).toHaveLength(10);
		for (const response of accepted) {
			expect(await response.json()).toMatchObject({ push: "sent", sent: 1 });
		}
		for (const response of rejected) {
			expect(await response.json()).toEqual({ error: "rate_limited" });
		}
		expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM notifications").first("count")).toBe(20);
	});

	it.each(["ABORT", "IGNORE"])("does not charge quota when inbox insert fails (%s)", async (failure) => {
		await env.DB.prepare("INSERT INTO bot_notification_rate_limits (bot, window_start, count) VALUES (?, ?, ?)")
			.bind("steve", Date.now(), 19).run();
		const quotaCount = () => env.DB.prepare("SELECT count FROM bot_notification_rate_limits WHERE bot = 'steve'").first("count");
		const inboxCount = () => env.DB.prepare("SELECT COUNT(*) AS count FROM notifications").first("count");
		await env.DB.prepare(
			`CREATE TRIGGER reject_inbox_insert BEFORE INSERT ON notifications BEGIN SELECT RAISE(${failure}${failure === "ABORT" ? ", 'insert failed'" : ""}); END`,
		).run();
		try {
			expect((await notify()).status).toBe(500);
			expect(await quotaCount()).toBe(19);
			expect(await inboxCount()).toBe(0);
		} finally {
			await env.DB.prepare("DROP TRIGGER reject_inbox_insert").run();
		}
		expect((await notify()).status).toBe(200);
		expect(await quotaCount()).toBe(20);
		expect(await inboxCount()).toBe(1);
		expect((await notify()).status).toBe(429);
		expect(await inboxCount()).toBe(1);
	});

	async function seedFullWindow(windowStart: number) {
		await env.DB.prepare("INSERT INTO bot_notification_rate_limits (bot, window_start, count) VALUES (?, ?, ?)")
			.bind("steve", windowStart, 20)
			.run();
	}

	// SELF runs in another isolate and does not observe the mocked Date.
	function notifyAt(now: number, secret = STEVE) {
		vi.setSystemTime(now);
		return worker.fetch(
			new Request("https://ping.test/notify", {
				method: "POST",
				headers: {
					authorization: `Bearer ${secret}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ title: "legitimate", body: "green", tag: "ci" }),
			}),
			env,
		);
	}

	it("does not charge quota or store a notification when device lookup fails", async () => {
		const windowStart = Date.parse("2026-11-05T12:00:00Z");
		await env.DB.prepare("INSERT INTO bot_notification_rate_limits (bot, window_start, count) VALUES (?, ?, ?)")
			.bind("steve", windowStart, 19).run();
		const quotaCount = () => env.DB.prepare("SELECT count FROM bot_notification_rate_limits WHERE bot = 'steve'").first("count");
		const inboxCount = () => env.DB.prepare("SELECT COUNT(*) AS count FROM notifications").first("count");
		const deviceRead = vi.spyOn(db, "listDevices").mockRejectedValueOnce(new Error("device read failed"));
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			expect((await notifyAt(windowStart + 30_000)).status).toBe(500);
			expect(await quotaCount()).toBe(19);
			expect(await inboxCount()).toBe(0);
			expect((await notifyAt(windowStart + 30_000)).status).toBe(200);
			expect(await quotaCount()).toBe(20);
			expect(await inboxCount()).toBe(1);
		} finally {
			vi.useRealTimers();
			deviceRead.mockRestore();
		}
	});

	it("rejects a full quota before reading devices or calling APNs", async () => {
		const windowStart = Date.parse("2026-11-05T12:00:00Z");
		await seedFullWindow(windowStart);
		const deviceRead = vi.spyOn(db, "listDevices").mockRejectedValue(new Error("device read failed"));
		const sendAlert = vi.spyOn(apns, "sendAlert");
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const response = await notifyAt(windowStart + 30_000);
			expect(response.status).toBe(429);
			expect(await response.json()).toEqual({ error: "rate_limited" });
			expect(deviceRead).not.toHaveBeenCalled();
			expect(sendAlert).not.toHaveBeenCalled();
			expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM notifications").first("count")).toBe(0);
		} finally {
			vi.useRealTimers();
			deviceRead.mockRestore();
			sendAlert.mockRestore();
		}
	});

	it("accepts legitimate traffic from another bot while the first is at capacity", async () => {
		const windowStart = Date.parse("2026-11-05T12:00:00Z");
		await seedFullWindow(windowStart);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			expect((await notifyAt(windowStart + 30_000)).status).toBe(429);
			const response = await notifyAt(windowStart + 30_000, OTHER);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ bot: "other", push: "none" });
		} finally {
			vi.useRealTimers();
		}
	});

	it("allows legitimate traffic again after the quota window expires", async () => {
		const windowStart = Date.parse("2026-11-05T12:00:00Z");
		await seedFullWindow(windowStart);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			expect((await notifyAt(windowStart + 59_999)).status).toBe(429);
			expect((await notifyAt(windowStart + 60_000)).status).toBe(200);
		} finally {
			vi.useRealTimers();
		}
	});

	it("returns success after a failed inbox prune and restores the cap on the next insert", async () => {
		await env.DB.prepare(
			`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 500)
			 INSERT INTO notifications (id, bot, title, body, created_at, push)
			 SELECT 'old-' || n, 'steve', 'old', 'old', n + 1, 'none' FROM numbers`,
		).run();
		await env.DB.prepare("INSERT INTO devices (token, environment, updated_at) VALUES (?, 'sandbox', ?)")
			.bind(DEVICE, Date.now()).run();
		await env.DB.prepare(
			"CREATE TRIGGER reject_inbox_prune BEFORE DELETE ON notifications BEGIN SELECT RAISE(ABORT, 'prune failed'); END",
		).run();

		let firstId: string;
		try {
			const response = await notify();
			expect(response.status).toBe(200);
			const result = (await response.json()) as { id: string };
			expect(result).toMatchObject({ bot: "steve", push: "sent", sent: 1, failed: 0, reason: null });
			firstId = result.id;
			expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM notifications WHERE bot = 'steve'").first("count")).toBe(501);
			expect(await env.DB.prepare("SELECT push FROM notifications WHERE id = ?").bind(firstId).first("push")).toBe("sent");
		} finally {
			await env.DB.prepare("DROP TRIGGER reject_inbox_prune").run();
		}

		const response = await notify();
		expect(response.status).toBe(200);
		const result = (await response.json()) as { id: string };
		expect(result).toMatchObject({ bot: "steve", push: "sent", sent: 1, failed: 0, reason: null });
		expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM notifications WHERE bot = 'steve'").first("count")).toBe(500);
		expect(await env.DB.prepare("SELECT push FROM notifications WHERE id = ?").bind(firstId).first("push")).toBe("sent");
		expect(await env.DB.prepare("SELECT push FROM notifications WHERE id = ?").bind(result.id).first("push")).toBe("sent");
		expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM notifications WHERE id IN ('old-1', 'old-2')").first("count")).toBe(0);
		expect(await env.DB.prepare("SELECT count FROM bot_notification_rate_limits WHERE bot = 'steve'").first("count")).toBe(2);
	});

	it("prunes only the sending bot's excess retained inbox messages", async () => {
		await env.DB.prepare(
			`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 500)
			 INSERT INTO notifications (id, bot, title, body, created_at, push)
			 SELECT 'old-' || n, 'steve', 'old', 'old', n + 1, 'none' FROM numbers`,
		).run();
		await env.DB.prepare(
			"INSERT INTO notifications (id, bot, title, body, created_at, push) VALUES ('legitimate', 'other', 'old', 'old', 1, 'none')",
		).run();
		expect((await notify()).status).toBe(200);
		expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM notifications WHERE bot = 'steve'").first("count")).toBe(500);
		expect(await env.DB.prepare("SELECT id FROM notifications WHERE id = 'old-1'").first()).toBeNull();
		expect(await env.DB.prepare("SELECT id FROM notifications WHERE id = 'legitimate'").first("id")).toBe("legitimate");
	});
});
