import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { deleteDevice, deleteDeviceIfUnchanged, listDevices, upsertDevice } from "../src/db";

const token = "a".repeat(64);
const now = 1_800_000_000_000;

describe("device registration cleanup", () => {
	it("preserves a replacement registered at the same timestamp", async () => {
		await upsertDevice(env.DB, token, "sandbox", now);
		const [snapshot] = await listDevices(env.DB);
		await deleteDevice(env.DB, token);
		await upsertDevice(env.DB, token, "sandbox", now);
		const [replacement] = await listDevices(env.DB);
		expect(replacement.updated_at).toBe(snapshot.updated_at);
		expect(replacement.registration_generation).not.toBe(snapshot.registration_generation);
		await deleteDeviceIfUnchanged(env.DB, snapshot);
		expect(await listDevices(env.DB)).toHaveLength(1);
		expect(await listDevices(env.DB)).toEqual([replacement]);
	});

	it("removes an unchanged registration", async () => {
		await upsertDevice(env.DB, token, "sandbox", now);
		const [snapshot] = await listDevices(env.DB);
		await deleteDeviceIfUnchanged(env.DB, snapshot);
		expect(await listDevices(env.DB)).toHaveLength(0);
	});
});
