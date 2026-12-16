-- SQLite cannot extend the original inbox CHECK in place. Keep the parent
-- table intact so replacing the constraint never cascades to attachments.
ALTER TABLE emails ADD COLUMN new_inbox TEXT NOT NULL DEFAULT 'email-save'
  CHECK (new_inbox IN ('email-save', 'spam', 'chat'));
UPDATE emails SET new_inbox = inbox WHERE inbox != 'email-save';

DROP INDEX emails_inbox_received_at_idx;
DROP INDEX emails_inbox_thread_idx;
ALTER TABLE emails DROP COLUMN inbox;
ALTER TABLE emails RENAME COLUMN new_inbox TO inbox;
CREATE INDEX emails_inbox_received_at_idx ON emails(inbox, received_at DESC);
CREATE INDEX emails_inbox_thread_idx ON emails(inbox, thread_key, received_at DESC);
