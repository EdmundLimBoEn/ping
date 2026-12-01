import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { deleteDevice, deleteDeviceIfUnchanged, insertNotification, listDevices, listInbox, upsertDevice } from "../src/db";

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

describe("inbox ordering", () => {
	it.each([["a", "z"], ["z", "a"]])("breaks timestamp ties by descending id (%s then %s)", async (first, second) => {
		await env.DB.prepare("DELETE FROM notifications WHERE id IN (?, ?)").bind("a", "z").run();
		for (const id of [first, second]) {
			await insertNotification(env.DB, {
				id,
				bot: "test-bot",
				title: "Test",
				body: "Test",
				tag: null,
				created_at: now,
				push: "none",
				skip_reason: null,
			});
		}
		expect(await listInbox(env.DB, 1)).toMatchObject([{ id: "z" }]);
	});
});
