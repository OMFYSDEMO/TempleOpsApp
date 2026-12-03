-- Channex channel manager (behind the CHANNEX_ENABLED flag). AVOS stays the inventory master for the property:
-- it pushes availability and rates to Channex, and pulls OTA bookings from Channex's booking-revision feed.

-- One row per property that is connected. Nothing syncs until enabled = 1 AND the Worker flag is on.
CREATE TABLE channex_settings (
  property_id TEXT PRIMARY KEY REFERENCES properties(id),
  channex_property_id TEXT NOT NULL,          -- Channex property UUID
  enabled INTEGER NOT NULL DEFAULT 0,
  sync_days INTEGER NOT NULL DEFAULT 365,     -- how far ahead availability and rates are pushed
  fallback_channel_code TEXT,                 -- AVOS channel for an OTA name AVOS does not recognise; NULL = send to review
  amounts_include_gst INTEGER NOT NULL DEFAULT 0, -- 1 = Channex room prices include GST, so AVOS takes GST out to get the ex-GST rate
  last_availability_hash TEXT, last_availability_at TEXT,
  last_rates_hash TEXT, last_rates_at TEXT,
  last_pull_at TEXT,
  last_error TEXT, last_error_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- AVOS rooms are single units; a Channex room type is one or more of them. Availability of a room type on a night
-- = its mapped rooms that are free that night. The rate pushed for a rate plan is the tariff card of its first mapped room.
CREATE TABLE channex_room_map (
  property_id TEXT NOT NULL REFERENCES properties(id),
  room_id TEXT NOT NULL REFERENCES locations(id),
  room_type_id TEXT NOT NULL,                 -- Channex room type UUID
  rate_plan_id TEXT,                          -- Channex rate plan UUID that sells this room type (optional)
  PRIMARY KEY (property_id, room_id)
);
CREATE INDEX channex_room_map_type ON channex_room_map(property_id, room_type_id);

-- Every booking revision pulled from Channex, and what AVOS did with it. A revision is acked only after its row is saved,
-- so guest contact details (which Channex removes after ack) are already in AVOS.
CREATE TABLE channex_revisions (
  id TEXT PRIMARY KEY,                        -- Channex booking revision UUID
  property_id TEXT NOT NULL REFERENCES properties(id),
  channex_booking_id TEXT NOT NULL,
  status TEXT NOT NULL,                       -- new | modified | cancelled (as Channex sent it)
  ota_name TEXT, ota_reservation_code TEXT, unique_id TEXT,
  arrival_date TEXT, departure_date TEXT,
  amount TEXT, currency TEXT,
  result TEXT NOT NULL CHECK (result IN ('booked','amended','cancelled','linked','no_change','needs_review')),
  note TEXT,
  booking_id TEXT REFERENCES bookings(id),
  payload_json TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  acked_at TEXT,
  reviewed_by TEXT REFERENCES users(id), reviewed_at TEXT
);
CREATE INDEX channex_revisions_booking ON channex_revisions(property_id, channex_booking_id, received_at);
CREATE INDEX channex_revisions_review ON channex_revisions(property_id, result, received_at);

-- A Channex booking and the AVOS booking it became.
CREATE TABLE channex_bookings (
  channex_booking_id TEXT PRIMARY KEY,
  property_id TEXT NOT NULL REFERENCES properties(id),
  booking_id TEXT NOT NULL REFERENCES bookings(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX channex_bookings_booking ON channex_bookings(booking_id);
