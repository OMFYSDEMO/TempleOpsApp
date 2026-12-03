# Channex channel manager

AVOS can run its OTA distribution through [Channex](https://channex.io). AVOS stays the inventory master:

- **Out (every cron run, every 5 minutes):** free rooms per Channex room type per night (`POST /availability`) and the tariff card per rate plan (`POST /restrictions`), for the next `sync_days` days. A push is sent only when the numbers changed, and in full at least once a day.
- **In:** OTA bookings from the booking-revision feed (`GET /booking_revisions/feed`). A new booking becomes an AVOS reservation, a modification amends it, a cancellation cancels it. All of these go through the same `createBooking` / `amendBooking` / `cancelBooking` as every other booking path, so GST, approval, inventory and audit rules all apply. Each revision is saved in `channex_revisions` and then acked. Channex removes guest contact details once a revision is acked, so AVOS saves them first.
- **Needs a person:** an unknown OTA, an unmapped room type, no free room (possible overbooking), a non-INR booking, or a change to a stay that is already checked out. Each of these is saved as `needs_review`, notifies revenue and sales, and is still acked. It shows under `GET /api/channex` → `review`.
- An OTA reference already on a live AVOS booking (for example one booked earlier from a STAAH email) is **linked**, not booked a second time.

## Switching it on

1. **API key (secret, never in code or `wrangler.jsonc`):**
   ```sh
   npx wrangler secret put CHANNEX_API_KEY --env production
   ```
   Locally, put `CHANNEX_API_KEY=...` in `.dev.vars` (already git-ignored).
2. **Flag and API host** in `wrangler.jsonc` → `env.production.vars`:
   - `CHANNEX_ENABLED: "1"`
   - `CHANNEX_BASE_URL`: defaults to staging, `https://staging.channex.io/api/v1`. Test there first, then switch it to production: `https://app.channex.io/api/v1`.
3. **Deploy.** Migration `0021_channex.sql` creates the tables.
4. **Connect the property** (owner only; every `/api/channex` route answers 404 while the flag is off):
   ```http
   PUT /api/channex/settings
   { "channex_property_id": "<Channex property UUID>", "enabled": true, "sync_days": 365,
     "fallback_channel_code": null, "amounts_include_gst": false }
   ```
   - `fallback_channel_code`: the AVOS channel used for an OTA name AVOS does not recognise. With `null`, such bookings go to review instead.
   - `amounts_include_gst`: set to `true` if the Channex prices include GST. AVOS then takes GST out of incoming prices and adds it to the rates it pushes.
5. **Map rooms** to Channex room types and rate plans:
   ```http
   PUT /api/channex/rooms
   { "rooms": [ { "room_id": "loc_r1", "room_type_id": "<uuid>", "rate_plan_id": "<uuid>" }, ... ] }
   ```
   Several AVOS rooms can share one room type. The availability pushed is the number of those rooms that are free. The rate for a rate plan comes from the tariff card of its first mapped room.
6. **First sync:** `POST /api/channex/sync { "force": true }`. After that, the cron runs it.
7. **Optional webhook**, so bookings arrive within seconds instead of at the next cron run. In Channex, create a webhook with event `booking` and callback URL `https://<your AVOS host>/hooks/channex?key=<CHANNEX_WEBHOOK_SECRET>`. `CHANNEX_WEBHOOK_SECRET` is a Worker secret; if it is not set, `HOOK_SECRET` is used. AVOS does not trust the webhook payload: it only triggers a pull from the API.

## Other routes

- `GET /api/channex`: settings, room map, open review items, the last 30 revisions, and `last_error`.
- `POST /api/channex/revisions/:id/reviewed`: marks a review item as handled.

## Code

`src/services/channex/client.ts` (HTTP client and the flag check), `src/services/channex/sync.ts` (availability and rates out, bookings in), `src/routes/channex.ts` (owner API and webhook), and `test/channex.test.ts`. The tests use a mocked Channex and never call the network.
