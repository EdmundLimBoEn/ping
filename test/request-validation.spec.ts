import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const DEVICE = "b".repeat(64);
const PREFS = {
	muted: true,
	timezone: "Asia/Singapore",
	quiet: { start: "22:00", end: "07:00" },
	muted_tags: ["ci"],
};

function owner(path: string, method: string, body?: Record<string, unknown>) {
	return SELF.fetch(`https://ping.test${path}`, {
		method,
		headers: {
			authorization: `Bearer ${env.OWNER_SECRET}`,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

describe("preference request validation", () => {
	it("stores valid preferences and accepts clearing optional settings", async () => {
		const response = await owner("/prefs", "PUT", PREFS);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(PREFS);
		expect(await (await owner("/prefs", "GET")).json()).toEqual(PREFS);

		const cleared = await owner("/prefs", "PUT", { muted: false, timezone: "UTC" });
		expect(cleared.status).toBe(200);
		expect(await cleared.json()).toEqual({
			muted: false, timezone: "UTC", quiet: null, muted_tags: [],
		});
	});

	it("acknowledges each overlapping preference replacement independently", async () => {
		const other = {
			muted: false,
			timezone: "America/New_York",
			quiet: { start: "01:00", end: "06:00" },
			muted_tags: ["deploy"],
		};
		// Hold the first PUT after its database write while the second PUT completes.
		const written = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const pauseAfterWrite = async <T>(result: Promise<T>): Promise<T> => {
			const value = await result;
			written.resolve();
			await resume.promise;
			return value;
		};
		const db: D1Database = {
			batch: env.DB.batch.bind(env.DB),
			exec: env.DB.exec.bind(env.DB),
			withSession: env.DB.withSession.bind(env.DB),
			dump: env.DB.dump.bind(env.DB),
			prepare(sql) {
				const statement = env.DB.prepare(sql);
				if (!sql.trimStart().startsWith("UPDATE prefs")) return statement;
				return {
					...statement,
					bind(...args: unknown[]) {
						const bound = statement.bind(...args);
						return {
							...bound,
							run: <T>() => pauseAfterWrite(bound.run<T>()),
							first: <T>() => pauseAfterWrite(bound.first<T>()),
						} as D1PreparedStatement;
					},
				} as D1PreparedStatement;
			},
		};
		const firstPending = worker.fetch(new Request("https://ping.test/prefs", {
			method: "PUT",
			headers: {
				authorization: `Bearer ${env.OWNER_SECRET}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(PREFS),
		}), { ...env, DB: db });
		expect(await Promise.race([written.promise, firstPending])).toBeUndefined();
		let second: Response;
		try {
			second = await owner("/prefs", "PUT", other);
		} finally {
			resume.resolve();
		}
		const first = await firstPending;
		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		expect(await first.json()).toEqual(PREFS);
		expect(await second.json()).toEqual(other);
		const persisted = await owner("/prefs", "GET");
		expect(persisted.status).toBe(200);
		expect([PREFS, other]).toContainEqual(await persisted.json());
	});

	it("rejects a replacement when the singleton is missing", async () => {
		await env.DB.prepare("DELETE FROM prefs WHERE id = 1").run();
		try {
			const response = await owner("/prefs", "PUT", PREFS);
			expect(response.status).toBe(500);
			expect(await response.json()).toEqual({ error: "misconfigured" });
		} finally {
			await env.DB.prepare("INSERT INTO prefs (id, updated_at) VALUES (1, 0)").run();
		}
	});

	it("defaults an omitted timezone to UTC", async () => {
		const seed = await owner("/prefs", "PUT", PREFS);
		expect(seed.status).toBe(200);
		const response = await owner("/prefs", "PUT", { muted: true });
		expect(response.status).toBe(200);
		const expected = { muted: true, timezone: "UTC", quiet: null, muted_tags: [] };
		expect(await response.json()).toEqual(expected);
		expect(await (await owner("/prefs", "GET")).json()).toEqual(expected);
	});

	it.each([
		{ field: "muted", value: "false", error: "invalid_muted" },
		{ field: "muted", value: 0, error: "invalid_muted" },
		{ field: "muted", value: [], error: "invalid_muted" },
		{ field: "muted", value: null, error: "invalid_muted" },
		{ field: "muted", value: undefined, error: "invalid_muted" },
		{ field: "timezone", value: 123, error: "invalid_timezone" },
		{ field: "timezone", value: null, error: "invalid_timezone" },
		{ field: "timezone", value: "Not/AZone", error: "invalid_timezone" },
		{ field: "muted_tags", value: null, error: "invalid_muted_tags" },
		{ field: "muted_tags", value: [123], error: "invalid_muted_tags" },
		{ field: "quiet", value: { start: 22, end: "07:00" }, error: "invalid_quiet" },
	])("rejects malformed $field ($value) without changing preferences", async ({ field, value, error }) => {
		const seed = await owner("/prefs", "PUT", PREFS);
		expect(seed.status).toBe(200);
		const response = await owner("/prefs", "PUT", { ...PREFS, [field]: value });
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error });
		expect(await (await owner("/prefs", "GET")).json()).toEqual(PREFS);
	});
});

describe("device environment validation", () => {
	it.each(["sandbox", "production"])("registers a device in %s", async (environment) => {
		const response = await owner("/devices", "POST", { token: DEVICE, environment });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, token: DEVICE, environment });
		expect(await env.DB.prepare("SELECT environment FROM devices WHERE token = ?").bind(DEVICE).first()).toEqual({ environment });
	});

	it.each(["staging", "Production", "", 1, null, undefined])(
		"rejects invalid environment %s without changing the registration",
		async (environment) => {
			const seed = await owner("/devices", "POST", { token: DEVICE, environment: "production" });
			expect(seed.status).toBe(200);
			const before = await env.DB.prepare("SELECT * FROM devices WHERE token = ?").bind(DEVICE).first();
			const response = await owner("/devices", "POST", { token: DEVICE, environment });
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: "invalid_environment" });
			expect(await env.DB.prepare("SELECT * FROM devices WHERE token = ?").bind(DEVICE).first()).toEqual(before);
		},
	);
});

describe("device token validation", () => {
	it.each(["", "a", "a".repeat(65), "ag", "aa\n\n"])("rejects invalid hex token %j without inserting a device", async (token) => {
		const response = await owner("/devices", "POST", { token, environment: "sandbox" });
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_token" });
		expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM devices WHERE token = ?").bind(token).first()).toEqual({ count: 0 });
	});

	it("rejects a token exceeding the JSON body size limit", async () => {
		const token = "a".repeat(64 * 1024);
		const response = await owner("/devices", "POST", { token, environment: "sandbox" });
		expect(response.status).toBe(413);
		expect(await response.json()).toEqual({ error: "invalid_json" });
		expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM devices WHERE token = ?").bind(token).first()).toEqual({ count: 0 });
	});

	it.each([2, 64, 66, 200, 202])("registers a %i-character hex token", async (length) => {
		const token = "a".repeat(length);
		const response = await owner("/devices", "POST", { token, environment: "sandbox" });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, token, environment: "sandbox" });
		expect(await env.DB.prepare("SELECT environment FROM devices WHERE token = ?").bind(token).first()).toEqual({ environment: "sandbox" });
	});
});
