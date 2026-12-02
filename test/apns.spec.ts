import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sendAlert } from "../src/apns";

let p8: string;
let publicKey: CryptoKey;
const encoder = new TextEncoder();

beforeAll(async () => {
	const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
	publicKey = keys.publicKey;
	const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey) as ArrayBuffer);
	p8 = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function outgoingPayload(title: string, body: string, tag: string | null) {
	const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
	vi.stubGlobal("fetch", fetchMock);
	expect(await sendAlert({
		p8,
		keyId: "payload-test-key",
		teamId: "payload-test-team",
		bundleId: "test.ping",
		environment: "sandbox",
		deviceToken: "ab".repeat(32),
		title,
		body,
		tag,
		dryRun: false,
	})).toEqual({ ok: true, apnsId: "ok" });
	expect(fetchMock).toHaveBeenCalledTimes(1);
	return fetchMock.mock.calls[0][1]!.body as string;
}

describe("APNs provider token", () => {
	async function concurrentSend(keyId: string) {
		return sendAlert({
			p8,
			keyId,
			teamId: "coalescing-test-team",
			bundleId: "test.ping",
			environment: "sandbox",
			deviceToken: "ab".repeat(32),
			title: "probe",
			body: "test",
			tag: null,
			dryRun: false,
		});
	}

	it("shares signing work between simultaneous cold sends", async () => {
		const sign = vi.spyOn(crypto.subtle, "sign");
		const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		const results = await Promise.all([
			concurrentSend("coalescing-test-key"),
			concurrentSend("coalescing-test-key"),
		]);

		expect(results).toEqual([{ ok: true, apnsId: "ok" }, { ok: true, apnsId: "ok" }]);
		expect(sign).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(new Headers(fetchMock.mock.calls[0][1]!.headers).get("authorization"))
			.toBe(new Headers(fetchMock.mock.calls[1][1]!.headers).get("authorization"));
	});

	it("evicts failed signing work so a later send can retry", async () => {
		const failure = new Error("signing failed");
		const sign = vi.spyOn(crypto.subtle, "sign").mockRejectedValueOnce(failure);
		const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		const results = await Promise.allSettled([
			concurrentSend("retry-test-key"),
			concurrentSend("retry-test-key"),
		]);
		expect(results).toEqual([
			{ status: "rejected", reason: failure },
			{ status: "rejected", reason: failure },
		]);
		expect(sign).toHaveBeenCalledTimes(1);
		expect(fetchMock).not.toHaveBeenCalled();

		expect(await concurrentSend("retry-test-key")).toEqual({ ok: true, apnsId: "ok" });
		expect(await concurrentSend("retry-test-key")).toEqual({ ok: true, apnsId: "ok" });
		expect(sign).toHaveBeenCalledTimes(2);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("refreshes a rejected provider token without evicting its replacement on a late rejection", async () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
		const sign = vi.spyOn(crypto.subtle, "sign");
		const expired = () => Response.json({ reason: "ExpiredProviderToken" }, { status: 403 });
		let resolveLate!: (response: Response) => void;
		const lateResponse = new Promise<Response>((resolve) => { resolveLate = resolve; });
		const fetchMock = vi.fn<typeof fetch>()
			.mockReturnValueOnce(lateResponse)
			.mockImplementationOnce(async () => expired())
			.mockImplementation(async () => new Response(null, { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		const late = concurrentSend("expired-test-key");
		const first = await concurrentSend("expired-test-key");
		expect(first).toMatchObject({ ok: false, status: 403, reason: "ExpiredProviderToken" });
		clock.mockReturnValue(1_800_000_001_000);
		expect(await concurrentSend("expired-test-key")).toEqual({ ok: true, apnsId: "ok" });

		resolveLate(expired());
		expect(await late).toEqual(first);
		expect(await concurrentSend("expired-test-key")).toEqual({ ok: true, apnsId: "ok" });
		const authorizations = fetchMock.mock.calls.map(([, init]) => new Headers(init!.headers).get("authorization"));
		expect(authorizations[0]).toBe(authorizations[1]);
		expect(authorizations[2]).not.toBe(authorizations[0]);
		expect(authorizations[3]).toBe(authorizations[2]);
		expect(sign).toHaveBeenCalledTimes(2);
	});

	it("signs the outgoing JWT and refreshes it at the cache expiry boundary", async () => {
		const issuedAt = 1_800_000_000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(issuedAt * 1000 + 123);
		const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const send = async () => {
			expect(await sendAlert({
				p8,
				keyId: "signing-test-key",
				teamId: "signing-test-team",
				bundleId: "test.ping",
				environment: "sandbox",
				deviceToken: "ab".repeat(32),
				title: "probe",
				body: "test",
				tag: null,
				dryRun: false,
			})).toEqual({ ok: true, apnsId: "ok" });
			const authorization = new Headers(fetchMock.mock.lastCall![1]!.headers).get("authorization");
			expect(authorization).toMatch(/^bearer [A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$/);
			return authorization!.slice("bearer ".length);
		};
		const decode = (segment: string) =>
			Uint8Array.from(atob(segment.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
		const assertToken = async (token: string, iat: number) => {
			const [header, claims, signature] = token.split(".");
			const decoder = new TextDecoder();
			expect(JSON.parse(decoder.decode(decode(header)))).toEqual({ alg: "ES256", kid: "signing-test-key" });
			expect(JSON.parse(decoder.decode(decode(claims)))).toEqual({ iss: "signing-test-team", iat });
			expect(await crypto.subtle.verify(
				{ name: "ECDSA", hash: "SHA-256" },
				publicKey,
				decode(signature),
				encoder.encode(`${header}.${claims}`),
			)).toBe(true);
		};

		const first = await send();
		await assertToken(first, issuedAt);

		clock.mockReturnValue((issuedAt + 50 * 60) * 1000 - 1);
		expect(await send()).toBe(first);

		clock.mockReturnValue((issuedAt + 50 * 60) * 1000);
		const refreshed = await send();
		expect(refreshed).not.toBe(first);
		await assertToken(refreshed, issuedAt + 50 * 60);
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});
});

describe("APNs payload byte limit", () => {
	it.each([
		{ name: "CJK", title: "probe", body: "界".repeat(2000), tag: null },
		{ name: "emoji", title: "界".repeat(200), body: "😀".repeat(1000), tag: "a".repeat(64) },
		{ name: "quotes and backslashes", title: "t".repeat(200), body: '"\\'.repeat(1000), tag: "ci" },
		{ name: "control characters", title: "\u0001".repeat(200), body: "\u0000".repeat(2000), tag: "ci" },
	])("bounds the complete serialized $name payload without splitting code points", async ({ title, body, tag }) => {
		const serialized = await outgoingPayload(title, body, tag);
		expect(encoder.encode(serialized).byteLength).toBeLessThanOrEqual(4096);
		const payload = JSON.parse(serialized);
		const shortened = payload.aps.alert.body as string;
		expect(payload).toEqual({ aps: { alert: { title, body: shortened }, sound: "default" }, ...(tag === null ? {} : { tag }) });
		expect(shortened.length).toBeGreaterThan(0);
		expect(shortened.length).toBeLessThan(body.length);
		expect(shortened.isWellFormed()).toBe(true);
		expect(body.startsWith(shortened)).toBe(true);
		// The next complete code point must exceed the budget, so text is not over-trimmed.
		payload.aps.alert.body += Array.from(body.slice(shortened.length))[0];
		expect(encoder.encode(JSON.stringify(payload)).byteLength).toBeGreaterThan(4096);
	});

	it.each([null, "ci"])("preserves small payloads with tag %s", async (tag) => {
		const title = "build 😀";
		const body = 'green 界\n"quoted"\\';
		expect(await outgoingPayload(title, body, tag)).toBe(JSON.stringify({
			aps: { alert: { title, body }, sound: "default" },
			tag: tag ?? undefined,
		}));
	});

	it.each([0, 1])("handles a payload %i bytes above the exact limit", async (excess) => {
		const title = "t".repeat(200);
		const tag = "a".repeat(64);
		const empty = JSON.stringify({ aps: { alert: { title, body: "" }, sound: "default" }, tag });
		const budget = 4096 - encoder.encode(empty).byteLength;
		const fittingBody = '"'.repeat(Math.floor(budget / 2)) + "a".repeat(budget % 2);
		const serialized = await outgoingPayload(title, fittingBody + "x".repeat(excess), tag);
		expect(encoder.encode(serialized).byteLength).toBe(4096);
		expect(JSON.parse(serialized).aps.alert).toEqual({ title, body: fittingBody });
	});
});
