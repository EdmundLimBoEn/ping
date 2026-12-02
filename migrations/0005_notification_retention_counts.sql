CREATE TABLE bot_notification_counts (
	bot TEXT PRIMARY KEY,
	count INTEGER NOT NULL
);

INSERT INTO bot_notification_counts (bot, count)
SELECT bot, COUNT(*) FROM notifications GROUP BY bot;

CREATE TRIGGER notifications_count_insert AFTER INSERT ON notifications
BEGIN
	INSERT INTO bot_notification_counts (bot, count) VALUES (NEW.bot, 1)
	ON CONFLICT(bot) DO UPDATE SET count = count + 1;
END;

CREATE TRIGGER notifications_count_delete AFTER DELETE ON notifications
BEGIN
	UPDATE bot_notification_counts SET count = count - 1 WHERE bot = OLD.bot;
END;
