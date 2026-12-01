-- Sales salary: a monthly base plus commission on direct sales in slabs (owner, Dec 2026).
-- One plan per property; a salesperson may have their own base. Slabs are [{ "upto_paise": n | null, "bp": rate }],
-- in order, the last one open-ended. mode 'whole': the slab the month's sales reach sets the rate on all of it;
-- 'tiered': each slab's rate applies only to the part of sales inside it.
CREATE TABLE salary_plans (
  property_id TEXT PRIMARY KEY REFERENCES properties(id),
  base_paise INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'whole' CHECK (mode IN ('whole','tiered')),
  -- What commission is paid on: 'booked' = direct reservations made in the month (cancelled ones drop out),
  -- 'completed' = direct stays checked out in the month.
  basis TEXT NOT NULL DEFAULT 'booked' CHECK (basis IN ('booked','completed')),
  slabs_json TEXT NOT NULL,
  updated_by TEXT REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
ALTER TABLE users ADD COLUMN base_salary_paise INTEGER;   -- NULL: the plan's base

-- Meadows: Rs 8,000 base; up to Rs 2 lakh 8%, Rs 2-3 lakh 10%, above Rs 3 lakh 12%.
INSERT INTO salary_plans (property_id, base_paise, mode, slabs_json)
SELECT id, 800000, 'whole', '[{"upto_paise":20000000,"bp":800},{"upto_paise":30000000,"bp":1000},{"upto_paise":null,"bp":1200}]'
FROM properties WHERE id = 'prop_meadows';
