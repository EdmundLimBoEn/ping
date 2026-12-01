import { afterEach, describe, expect, it, vi } from "vitest";
import { readJson } from "../src/http";
import worker from "../src/index";

const LIMIT = 64 * 1024;

function request(body: BodyInit, headers?: HeadersInit): Parameters<typeof worker.fetch>[0] {
	return new Request("https://ping.test/notify", { method: "POST", body, headers, ...{ duplex: "half" } });
}

describe("JSON body limit", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each([undefined, "1", String(8 * 1024 * 1024)])(
		"cancels an oversized unauthenticated stream with Content-Length %s",
		async (contentLength) => {
			const chunk = new TextEncoder().encode(" ".repeat(4096));
			let chunksRead = 0;
			const cancel = vi.fn();
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					chunksRead += 1;
					controller.enqueue(chunk);
					if (chunksRead === 2048) {
						controller.enqueue(new TextEncoder().encode("{}"));
						controller.close();
					}
				},
				cancel,
			});
			const accessEnv = vi.fn(() => {
				throw new Error("Oversized requests must not access bindings");
			});
			const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected APNs call"));
			const response = await worker.fetch(
				request(stream, contentLength === undefined ? {} : { "content-length": contentLength }),
				new Proxy({} as Env, { get: accessEnv }),
			);

			expect(response.status).toBe(413);
			expect(cancel).toHaveBeenCalledOnce();
			expect(chunksRead).toBeLessThanOrEqual(LIMIT / chunk.byteLength + 2);
			expect(accessEnv).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("accepts exactly the byte limit, including split UTF-8 characters", async () => {
		const value = { body: "é".repeat((LIMIT - 12) / 2) + "a" };
		const bytes = new TextEncoder().encode(JSON.stringify(value));
		expect(bytes.byteLength).toBe(LIMIT);
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes.slice(0, 10));
				controller.enqueue(bytes.slice(10));
				controller.close();
			},
		});
		await expect(readJson(request(stream))).resolves.toEqual(value);
	});

	it("rejects malformed UTF-8 in notification text", async () => {
		const bytes = new TextEncoder().encode('{"body":"a"}');
		bytes[9] = 0xff;
		await expect(readJson(request(bytes))).rejects.toMatchObject({ status: 400, code: "invalid_json" });
	});

	it.each([false, true])("cancels an unfinished malformed UTF-8 stream (cancel rejects: %s)", async (rejectCancel) => {
		const cancel = vi.fn(async () => {
			if (rejectCancel) throw new Error("Cancellation failed");
		});
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([0xff]));
			},
			cancel,
		});
		const accessEnv = vi.fn(() => {
			throw new Error("Malformed requests must not access bindings");
		});
		const response = await worker.fetch(request(stream), new Proxy({} as Env, { get: accessEnv }));

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_json" });
		expect(cancel).toHaveBeenCalledOnce();
		expect(accessEnv).not.toHaveBeenCalled();
	});

	it.each([
		{ chunk: new Uint8Array([0xff]), status: 400 },
		{ chunk: new Uint8Array(LIMIT + 1), status: 413 },
	])("rejects with $status without waiting for cancellation cleanup", async ({ chunk, status }) => {
		let finishCleanup!: () => void;
		const cleanup = new Promise<void>((resolve) => {
			finishCleanup = resolve;
		});
		let cancellationStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			cancellationStarted = resolve;
		});
		const cancel = vi.fn(() => {
			cancellationStarted();
			return cleanup;
		});
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(chunk);
			},
			cancel,
		});
		const bodyRequest = request(stream);
		const result = readJson(bodyRequest).catch((err: unknown) => err);
		try {
			await started;
			const pending = Symbol("pending");
			const settled = await Promise.race([
				result,
				new Promise((resolve) => setTimeout(() => resolve(pending), 0)),
			]);
			expect(settled).toMatchObject({ status, code: "invalid_json" });
			expect(cancel).toHaveBeenCalledOnce();
			expect(bodyRequest.body?.locked).toBe(false);
			expect(stream.locked).toBe(false);
		} finally {
			finishCleanup();
			await result;
		}
	});

	it("rejects one byte over the limit even when the character count is smaller", async () => {
		const body = JSON.stringify({ body: "é".repeat((LIMIT - 12) / 2) + "aa" });
		expect(new TextEncoder().encode(body).byteLength).toBe(LIMIT + 1);
		await expect(readJson(request(body))).rejects.toMatchObject({ status: 413 });
	});

	it.each(["", "{", "null", "[]", '"text"'])("preserves invalid JSON handling for %s", async (body) => {
		await expect(readJson(request(body))).rejects.toMatchObject({ status: 400, code: "invalid_json" });
	});
});
