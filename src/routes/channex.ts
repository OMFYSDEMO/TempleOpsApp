import { Hono } from "hono";
import type { Env } from "../env";
import { newRouter, requireCap, body, str, optStr, int } from "../app";
import { HttpError, all, one, loadProperty } from "../db";
import { nowIso } from "../domain/dates";
import { channexEnabled } from "../services/channex/client";
import { loadSettings, runChannexSync } from "../services/channex/sync";

/**
 * Owner settings for the Channex channel manager. Every route answers 404 while the CHANNEX_ENABLED flag is off
 * (or the CHANNEX_API_KEY secret is missing), so the feature is invisible until it is switched on.
 */
const r = newRouter();
r.use("*", async (c, next) => {
  if (!channexEnabled(c.env)) throw new HttpError(404, "Channex integration is off");
  await next();
});
r.use("*", requireCap("admin"));

r.get("/", async (c) => {
  const p = c.get("property");
  const [settings, rooms, review, recent] = await Promise.all([
    loadSettings(c.env.DB, p.id),
    all(c.env.DB, "SELECT m.room_id, l.name, m.room_type_id, m.rate_plan_id FROM channex_room_map m JOIN locations l ON l.id = m.room_id WHERE m.property_id = ? ORDER BY l.sort", p.id),
    all(c.env.DB, "SELECT id, status, ota_name, ota_reservation_code, arrival_date, departure_date, note, booking_id, received_at FROM channex_revisions WHERE property_id = ? AND result = 'needs_review' AND reviewed_at IS NULL ORDER BY received_at", p.id),
    all(c.env.DB, "SELECT id, status, ota_name, ota_reservation_code, arrival_date, departure_date, result, note, booking_id, received_at, acked_at FROM channex_revisions WHERE property_id = ? ORDER BY received_at DESC LIMIT 30", p.id),
  ]);
  return c.json({ settings, rooms, review, recent });
});

r.put("/settings", async (c) => {
  const p = c.get("property"); const x = await body(c);
  const channexPropertyId = str(x.channex_property_id, "channex_property_id", { max: 64 });
  const fallback = optStr(x.fallback_channel_code, "fallback_channel_code");
  if (fallback && !(await one(c.env.DB, "SELECT id FROM channels WHERE property_id = ? AND code = ? AND active = 1", p.id, fallback))) throw new HttpError(400, `unknown channel ${fallback}`);
  const enabled = x.enabled === true || x.enabled === 1 ? 1 : 0;
  const days = x.sync_days === undefined ? 365 : int(x.sync_days, "sync_days", { min: 1, max: 500 });
  const inclGst = x.amounts_include_gst === true || x.amounts_include_gst === 1 ? 1 : 0;
  await c.env.DB.prepare(
    `INSERT INTO channex_settings (property_id, channex_property_id, enabled, sync_days, fallback_channel_code, amounts_include_gst, updated_at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(property_id) DO UPDATE SET channex_property_id = excluded.channex_property_id, enabled = excluded.enabled, sync_days = excluded.sync_days,
       fallback_channel_code = excluded.fallback_channel_code, amounts_include_gst = excluded.amounts_include_gst, updated_at = excluded.updated_at,
       last_availability_hash = NULL, last_rates_hash = NULL`,
  ).bind(p.id, channexPropertyId, enabled, days, fallback, inclGst, nowIso()).run();
  return c.json({ settings: await loadSettings(c.env.DB, p.id) });
});

/** Replace the room mapping: [{ room_id, room_type_id, rate_plan_id? }]. */
r.put("/rooms", async (c) => {
  const p = c.get("property"); const x = await body<{ rooms?: unknown }>(c);
  if (!Array.isArray(x.rooms)) throw new HttpError(400, "rooms must be a list");
  const rows = x.rooms.map((m: any, i) => ({ room_id: str(m?.room_id, `rooms[${i}].room_id`), room_type_id: str(m?.room_type_id, `rooms[${i}].room_type_id`, { max: 64 }), rate_plan_id: optStr(m?.rate_plan_id, `rooms[${i}].rate_plan_id`) }));
  const ids = [...new Set(rows.map((m) => m.room_id))];
  if (ids.length !== rows.length) throw new HttpError(400, "a room appears twice");
  if (ids.length) {
    const known = await all<{ id: string }>(c.env.DB, `SELECT id FROM locations WHERE property_id = ? AND kind = 'room' AND id IN (${ids.map(() => "?").join(",")})`, p.id, ...ids);
    if (known.length !== ids.length) throw new HttpError(400, "unknown room");
  }
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM channex_room_map WHERE property_id = ?").bind(p.id),
    ...rows.map((m) => db.prepare("INSERT INTO channex_room_map (property_id, room_id, room_type_id, rate_plan_id) VALUES (?,?,?,?)").bind(p.id, m.room_id, m.room_type_id, m.rate_plan_id)),
    db.prepare("UPDATE channex_settings SET last_availability_hash = NULL, last_rates_hash = NULL WHERE property_id = ?").bind(p.id),
  ]);
  return c.json({ rooms: rows });
});

/** Sync now: pull bookings, push availability and rates (force = push even if unchanged). */
r.post("/sync", async (c) => {
  const x = await body(c).catch(() => ({} as Record<string, unknown>));
  return c.json(await runChannexSync(c.env, c.get("property"), { force: x.force === true }));
});

/** A review item handled by a person. */
r.post("/revisions/:id/reviewed", async (c) => {
  const p = c.get("property");
  const res = await c.env.DB.prepare("UPDATE channex_revisions SET reviewed_by = ?, reviewed_at = ? WHERE id = ? AND property_id = ? AND result = 'needs_review'").bind(c.get("actor").id, nowIso(), c.req.param("id"), p.id).run();
  if (!res.meta.changes) throw new HttpError(404, "no such review item");
  return c.json({ ok: true });
});

export default r;

/**
 * Channex booking webhook (event "booking"): a nudge to pull the feed now instead of at the next cron run.
 * The payload is not trusted for content; AVOS reads the booking from the Channex API. Gated by ?key=.
 */
export const channexHook = new Hono<{ Bindings: Env }>();
channexHook.post("/", async (c) => {
  if (!channexEnabled(c.env)) return c.json({ error: "not found" }, 404);
  const secret = c.env.CHANNEX_WEBHOOK_SECRET || c.env.HOOK_SECRET;
  if (!secret || c.req.query("key") !== secret) return c.json({ error: "bad hook key" }, 401);
  let payload: any = {};
  try { payload = await c.req.json(); } catch { /* an empty body is still a nudge */ }
  const channexPropertyId = String(payload?.property_id ?? payload?.payload?.property_id ?? "");
  const rows = channexPropertyId
    ? await all<{ property_id: string }>(c.env.DB, "SELECT property_id FROM channex_settings WHERE channex_property_id = ? AND enabled = 1", channexPropertyId)
    : await all<{ property_id: string }>(c.env.DB, "SELECT property_id FROM channex_settings WHERE enabled = 1");
  const results: unknown[] = [];
  for (const row of rows) {
    try { results.push(await runChannexSync(c.env, await loadProperty(c.env.DB, row.property_id), { bookingsOnly: true })); }
    catch (e) { console.error("channex webhook pull failed", row.property_id, e); results.push({ error: "pull failed; the cron will retry" }); }
  }
  return c.json({ ok: true, properties: rows.length, results });
});
