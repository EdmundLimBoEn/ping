CREATE TABLE bot_notification_rate_limits (
	bot TEXT PRIMARY KEY,
	window_start INTEGER NOT NULL,
	count INTEGER NOT NULL
);
