-- Follow-up reminders on leads: the next call-back time and what it is for, and a log of every call or message
-- (what was said, when the next one is due). The cron reminds the assigned salesperson at the time; a reminder
-- left undone past its tolerance appears overdue in the work queue and is raised to the revenue desk.
ALTER TABLE leads ADD COLUMN follow_up_at TEXT;          -- ISO UTC; NULL = nothing scheduled
ALTER TABLE leads ADD COLUMN follow_up_note TEXT;
ALTER TABLE leads ADD COLUMN follow_up_notified_at TEXT; -- when the reminder for the current follow_up_at was sent
CREATE INDEX leads_follow_up ON leads(property_id, follow_up_at) WHERE follow_up_at IS NOT NULL;

CREATE TABLE lead_activity (
  id TEXT PRIMARY KEY,
  property_id TEXT NOT NULL REFERENCES properties(id),
  lead_id TEXT NOT NULL REFERENCES leads(id),
  user_id TEXT REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('follow_up_set','follow_up_done','note')),
  text TEXT,
  next_at TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX lead_activity_lead ON lead_activity(lead_id, at);
