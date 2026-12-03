import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LIST_INBOX_SQL, PRUNE_NOTIFICATIONS_SQL, deleteDevice, deleteDeviceIfUnchanged, reserveAndInsertNotification, listDevices, listInbox, upsertDevice } from "../src/db";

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
		// Use the opposite tie order so the index cannot mask a missing SQL tie-breaker.
		await env.DB.prepare("DROP INDEX idx_notifications_created").run();
		await env.DB.prepare("CREATE INDEX idx_notifications_created ON notifications (created_at DESC, id ASC)").run();
		try {
			await env.DB.prepare("DELETE FROM notifications WHERE id IN (?, ?)").bind("a", "z").run();
			for (const id of [first, second]) {
				await reserveAndInsertNotification(env.DB, {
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
			expect(await listInbox(env.DB, 2)).toMatchObject([{ id: "z" }, { id: "a" }]);
		} finally {
			await env.DB.prepare("DROP INDEX idx_notifications_created").run();
			await env.DB.prepare("CREATE INDEX idx_notifications_created ON notifications (created_at DESC, id DESC)").run();
		}
	});
});

describe("notification quota lookup", () => {
	it("reads capacity only when the reservation is rejected", async () => {
		const reads: number[] = [];
		const db: D1Database = {
			prepare: env.DB.prepare.bind(env.DB),
			exec: env.DB.exec.bind(env.DB),
			withSession: env.DB.withSession.bind(env.DB),
			dump: env.DB.dump.bind(env.DB),
			async batch<T>(statements: D1PreparedStatement[]) {
				const results = await env.DB.batch<T>(statements);
				reads.push(results[2].meta.rows_read);
				return results;
			},
		};
		const row = {
			id: "quota-first", bot: "quota-read-bot", title: "", body: "", tag: null,
			created_at: now, push: "none" as const, skip_reason: null,
		};
		expect(await reserveAndInsertNotification(db, row)).toBe(true);
		await env.DB.prepare("UPDATE bot_notification_rate_limits SET count = 19 WHERE bot = ?").bind(row.bot).run();
		expect(await reserveAndInsertNotification(db, { ...row, id: "quota-last" })).toBe(true);
		expect(await reserveAndInsertNotification(db, { ...row, id: "quota-rejected" })).toBe(false);
		expect(reads).toEqual([0, 0, 1]);
	});
});

describe("notification query plans", () => {
	it("reads the inbox without a temporary sort", async () => {
		const { results } = await env.DB.prepare(
			`EXPLAIN QUERY PLAN ${LIST_INBOX_SQL}`,
		).bind(100).all<{ detail: string }>();
		const plan = results.map((row) => row.detail).join("\n");
		expect(plan).toContain("idx_notifications_created");
		expect(plan).not.toMatch(/TEMP B-TREE/i);
	});

	it("prunes per bot without a temporary sort", async () => {
		const { results } = await env.DB.prepare(
			`EXPLAIN QUERY PLAN ${PRUNE_NOTIFICATIONS_SQL}`,
		).bind("test-bot").all<{ detail: string }>();
		const plan = results.map((row) => row.detail).join("\n");
		expect(plan).toContain("idx_notifications_bot");
		expect(plan).not.toMatch(/TEMP B-TREE/i);
	});
});

describe("notification retention", () => {
	it("retains the 500 highest ids when timestamps tie, without pruning another bot", async () => {
		// Make missing tie-breakers observable in both the prune and inbox queries.
		await env.DB.prepare("DROP INDEX idx_notifications_bot").run();
		await env.DB.prepare("DROP INDEX idx_notifications_created").run();
		await env.DB.prepare("CREATE INDEX idx_notifications_bot ON notifications (bot, created_at DESC, id ASC)").run();
		await env.DB.prepare("CREATE INDEX idx_notifications_created ON notifications (created_at DESC, id ASC)").run();
		try {
			const ids = Array.from({ length: 503 }, (_, i) => String(i).padStart(3, "0"));
			const seedIds = ids.slice(0, 502).reverse();
			for (let offset = 0; offset < seedIds.length; offset += 50) {
				await env.DB.batch(seedIds.slice(offset, offset + 50).map((id) =>
					env.DB.prepare(
						"INSERT INTO notifications (id, bot, title, body, created_at, push) VALUES (?, ?, '', '', ?, 'none')",
					).bind(id, "retention-bot", now),
				));
			}
			await env.DB.prepare(
				"INSERT INTO notifications (id, bot, title, body, created_at, push) VALUES ('other', 'other-bot', '', '', ?, 'none')",
			).bind(now).run();
			await reserveAndInsertNotification(env.DB, {
				id: ids[502], bot: "retention-bot", title: "", body: "", tag: null,
				created_at: now, push: "none", skip_reason: null,
			});
			expect((await env.DB.prepare(PRUNE_NOTIFICATIONS_SQL).bind("retention-bot").run()).meta.changes).toBe(0);
			const inbox = await listInbox(env.DB, 1000);
			expect(inbox.filter(({ bot }) => bot === "retention-bot").map(({ id }) => id)).toEqual(ids.slice(3).reverse());
			expect(inbox).toContainEqual(expect.objectContaining({ id: "other", bot: "other-bot" }));
		} finally {
			await env.DB.prepare("DROP INDEX idx_notifications_bot").run();
			await env.DB.prepare("DROP INDEX idx_notifications_created").run();
			await env.DB.prepare("CREATE INDEX idx_notifications_bot ON notifications (bot, created_at DESC, id DESC)").run();
			await env.DB.prepare("CREATE INDEX idx_notifications_created ON notifications (created_at DESC, id DESC)").run();
		}
	});
});
