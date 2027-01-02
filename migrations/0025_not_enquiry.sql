-- Numbers that message the sales WhatsApp but are not guests (staff, suppliers, agencies): sales marks them once
-- and the WhatsApp hook ignores them from then on.
ALTER TABLE guests ADD COLUMN not_enquiry_at TEXT;
ALTER TABLE guests ADD COLUMN not_enquiry_by TEXT REFERENCES users(id);
