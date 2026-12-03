import { HttpError } from "./http";
import { decideDelivery, formatClock, isValidTag, parseClock, type Prefs } from "./delivery";

export type DeviceRow = {
	token: string;
	environment: "sandbox" | "production";
	updated_at: number;
	registration_generation: string;
};

export type PrefsRow = {
	muted: number;
	timezone: string;
	quiet_start: string | null;
	quiet_end: string | null;
	muted_tags: string;
};

export type NotificationRow = {
	id: string;
	bot: string;
	title: string;
	body: string;
	tag: string | null;
	created_at: number;
	push: PushOutcome | "pending";
	skip_reason: string | null;
};

export async function loadPrefs(db: D1Database): Promise<Prefs> {
	const row = await db
		.prepare("SELECT muted, timezone, quiet_start, quiet_end, muted_tags FROM prefs WHERE id = 1")
		.first<PrefsRow>();
	if (!row) throw new HttpError(500, "misconfigured");
	return rowToPrefs(row);
}

export function rowToPrefs(row: PrefsRow): Prefs {
	let tags: unknown;
	try {
		tags = JSON.parse(row.muted_tags);
	} catch {
		tags = [];
	}
	const mutedTags = new Set<string>();
	if (Array.isArray(tags)) {
		for (const tag of tags) {
			if (typeof tag === "string" && isValidTag(tag)) mutedTags.add(tag);
		}
	}
	let quiet: Prefs["quiet"] = null;
	if (row.quiet_start && row.quiet_end) {
		const start = parseClock(row.quiet_start);
		const end = parseClock(row.quiet_end);
		if (start !== null && end !== null) {
			quiet = { startMinutes: start, endMinutes: end };
		}
	}
	return {
		muted: row.muted === 1,
		timezone: row.timezone,
		quiet,
		mutedTags,
	};
}

export function serializePrefs(prefs: Prefs) {
	return {
		muted: prefs.muted,
		timezone: prefs.timezone,
		quiet: prefs.quiet
			? {
					start: formatClock(prefs.quiet.startMinutes),
					end: formatClock(prefs.quiet.endMinutes),
				}
			: null,
		muted_tags: [...prefs.mutedTags],
	};
}

export async function upsertDevice(
	db: D1Database,
	token: string,
	environment: "sandbox" | "production",
	now: number,
): Promise<void> {
	// Give every refresh a distinct timestamp, even within the same millisecond.
	await db
		.prepare(
			`INSERT INTO devices (token, environment, updated_at, registration_generation) VALUES (?, ?, ?, ?)
			 ON CONFLICT(token) DO UPDATE SET environment = excluded.environment,
			 updated_at = MAX(excluded.updated_at, devices.updated_at + 1),
			 registration_generation = excluded.registration_generation`,
		)
		.bind(token, environment, now, crypto.randomUUID())
		.run();
}

export async function deleteDevice(db: D1Database, token: string): Promise<void> {
	await db.prepare("DELETE FROM devices WHERE token = ?").bind(token).run();
}

export async function deleteDeviceIfUnchanged(db: D1Database, device: DeviceRow): Promise<void> {
	await db
		.prepare("DELETE FROM devices WHERE token = ? AND environment = ? AND updated_at = ? AND registration_generation = ?")
		.bind(device.token, device.environment, device.updated_at, device.registration_generation)
		.run();
}

export async function listDevices(db: D1Database): Promise<DeviceRow[]> {
	const result = await db.prepare("SELECT token, environment, updated_at, registration_generation FROM devices").all<DeviceRow>();
	return result.results ?? [];
}

const NOTIFICATION_WINDOW_MS = 60_000;
const NOTIFICATION_LIMIT = 20;
const AT_CAPACITY_SQL = "bot = ? AND window_start > ? AND count >= ?";

export const PRUNE_NOTIFICATIONS_SQL = `DELETE FROM notifications WHERE id IN (
	SELECT id FROM notifications WHERE bot = ?1 ORDER BY created_at ASC, id ASC
	LIMIT MAX(0, COALESCE((SELECT count FROM bot_notification_counts WHERE bot = ?1), 0) - 500)
)`;

export const LIST_INBOX_SQL = `SELECT id, bot, title, body, tag, created_at, push, skip_reason
 FROM notifications
 ORDER BY created_at DESC, id DESC
 LIMIT ?`;

export async function isNotificationQuotaFull(db: D1Database, bot: string, now: number): Promise<boolean> {
	const row = await db.prepare(
		`SELECT 1 FROM bot_notification_rate_limits WHERE ${AT_CAPACITY_SQL}`,
	).bind(bot, now - NOTIFICATION_WINDOW_MS, NOTIFICATION_LIMIT).first();
	return row !== null;
}

export async function reserveAndInsertNotification(
	db: D1Database,
	row: NotificationRow,
): Promise<boolean> {
	const cutoff = row.created_at - NOTIFICATION_WINDOW_MS;
	// D1 batches are atomic. Charge quota only when the conditional inbox insert lands.
	const [insert, reservation, capacity] = await db.batch([
		db.prepare(
			`INSERT INTO notifications (id, bot, title, body, tag, created_at, push, skip_reason)
			 SELECT ?, ?, ?, ?, ?, ?, ?, ?
			 WHERE NOT EXISTS (SELECT 1 FROM bot_notification_rate_limits WHERE ${AT_CAPACITY_SQL})`,
		).bind(row.id, row.bot, row.title, row.body, row.tag, row.created_at, row.push, row.skip_reason,
			row.bot, cutoff, NOTIFICATION_LIMIT),
		db.prepare(
			`INSERT INTO bot_notification_rate_limits (bot, window_start, count)
			 SELECT ?, ?, 1 WHERE changes() = 1
			 ON CONFLICT(bot) DO UPDATE SET
				window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END,
				count = CASE WHEN window_start <= ? THEN 1 ELSE count + 1 END`,
		).bind(row.bot, row.created_at, cutoff, cutoff),
		db.prepare(
			// CASE short-circuits the quota read after a successful reservation.
			`SELECT 1 WHERE CASE WHEN changes() = 0
			 THEN EXISTS (SELECT 1 FROM bot_notification_rate_limits WHERE ${AT_CAPACITY_SQL}) ELSE 0 END`,
		).bind(row.bot, cutoff, NOTIFICATION_LIMIT),
	]);
	if (insert.meta.changes === 0) {
		if (capacity.results.length > 0) return false;
		throw new HttpError(500, "internal");
	}
	if (reservation.meta.changes !== 1) throw new HttpError(500, "internal");
	try {
		await db
			.prepare(PRUNE_NOTIFICATIONS_SQL)
			.bind(row.bot)
			.run();
	} catch {
		console.error(JSON.stringify({ msg: "inbox_prune_failed" }));
	}
	return true;
}

export async function updateNotificationOutcome(
	db: D1Database,
	id: string,
	push: PushOutcome,
	skipReason: string | null,
): Promise<void> {
	await db
		.prepare("UPDATE notifications SET push = ?, skip_reason = ? WHERE id = ?")
		.bind(push, skipReason, id)
		.run();
}

export async function listInbox(db: D1Database, limit: number): Promise<NotificationRow[]> {
	const result = await db
		.prepare(LIST_INBOX_SQL)
		.bind(limit)
		.all<NotificationRow>();
	return result.results ?? [];
}

export function groupInbox(rows: NotificationRow[]) {
	const groups: { bot: string; items: NotificationRow[] }[] = [];
	const index = new Map<string, number>();
	for (const row of rows) {
		const existing = index.get(row.bot);
		if (existing === undefined) {
			index.set(row.bot, groups.length);
			groups.push({ bot: row.bot, items: [row] });
		} else {
			groups[existing].items.push(row);
		}
	}
	return groups;
}

export function deliveryForNotify(prefs: Prefs, tag: string | null, now: Date) {
	return decideDelivery(prefs, tag, now);
}

export type PushOutcome = "sent" | "skipped" | "none" | "failed";
