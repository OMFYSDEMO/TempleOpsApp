-- B2B (travel agent) net rates alongside the public room rates. A lead marked as a travel agent is quoted at the
-- agent rate, and the booking it becomes is checked against the agent rate (so it approves itself) and tagged B2B.
ALTER TABLE rate_cards ADD COLUMN segment TEXT NOT NULL DEFAULT 'public' CHECK (segment IN ('public','b2b'));
ALTER TABLE leads ADD COLUMN is_b2b INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN segment TEXT NOT NULL DEFAULT 'public';
