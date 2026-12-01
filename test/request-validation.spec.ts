import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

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
