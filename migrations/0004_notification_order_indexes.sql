DROP INDEX idx_notifications_created;
DROP INDEX idx_notifications_bot;

CREATE INDEX idx_notifications_created ON notifications (created_at DESC, id DESC);
CREATE INDEX idx_notifications_bot ON notifications (bot, created_at DESC, id DESC);
