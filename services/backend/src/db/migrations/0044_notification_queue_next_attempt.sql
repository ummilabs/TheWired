-- When a queued push may be tried again. NULL = now. Set when a send failed
-- (exponential backoff) and when a send window holds the row back, so a
-- waiting row no longer takes a place in the dispatcher's batch.

ALTER TABLE app.notification_queue
    ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;
