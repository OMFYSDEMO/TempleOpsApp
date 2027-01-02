-- Bills for the accountant: OTA commission invoices and credit notes, GST challans and returns, TDS/TCS certificates,
-- bank and other purchase bills. The revenue desk (and the owner) upload the PDF or photo; the CA downloads them by
-- month and ticks each one as checked. Files live in private R2 under bills/<property>/<period>/.
CREATE TABLE bills (
  id TEXT PRIMARY KEY,
  property_id TEXT NOT NULL REFERENCES properties(id),
  period TEXT NOT NULL,                   -- the month the bill belongs to (YYYY-MM), for the CA's filing
  kind TEXT NOT NULL CHECK (kind IN ('ota_invoice','ota_credit_note','gst_challan','gst_return','tds_tcs','bank','other')),
  party TEXT NOT NULL,                    -- who issued it: Booking.com, MakeMyTrip, GST portal, Yes Bank…
  channel_id TEXT REFERENCES channels(id),
  bill_no TEXT,
  bill_date TEXT,
  party_gstin TEXT,
  taxable_paise INTEGER,
  gst_paise INTEGER,
  total_paise INTEGER,
  note TEXT,
  r2_key TEXT NOT NULL,
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  uploaded_by TEXT NOT NULL REFERENCES users(id),
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
  checked_by TEXT REFERENCES users(id),
  checked_at TEXT,
  ca_note TEXT,
  deleted_at TEXT,
  deleted_by TEXT REFERENCES users(id)
);
CREATE INDEX bills_period ON bills(property_id, period, deleted_at);
