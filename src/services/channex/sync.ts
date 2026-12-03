/**
 * Channex sync. AVOS is the inventory master: it pushes availability (free rooms per Channex room type per night) and
 * rates (the tariff card) to Channex, and pulls OTA bookings from Channex's booking-revision feed into AVOS reservations
 * through the same createBooking / amendBooking / cancelBooking every other booking path uses.
 *
 * Everything here runs only when the CHANNEX_ENABLED flag is on, the CHANNEX_API_KEY secret is set, and the property has
 * a channex_settings row with enabled = 1.
 */
import type { Env } from "../../env";
import type { Actor } from "../../auth";
import { Batch, HttpError, all, one, type PropertyRow } from "../../db";
import { addDays, nightsBetween, nowIso, todayIn } from "../../domain/dates";
import { slabBpForRoomNight } from "../../domain/gst";
import { splitInclusive } from "../../domain/money";
import { tariffFor, type RateCardRow } from "../../domain/tariff";
import { createBooking, amendBooking, cancelBooking, conflicts, gstPolicy, loadBooking, type ChannelRow } from "../bookings";
import { automationActor, REF_MATCH, refArgs } from "../inboxAuto";
import { notifyRole } from "../notify";
import { ChannexClient, ChannexError, channexEnabled, type AvailabilityValue, type FetchLike, type RestrictionValue, type RevisionAttributes } from "./client";

export interface ChannexSettings {
  property_id: string; channex_property_id: string; enabled: number; sync_days: number;
  fallback_channel_code: string | null; amounts_include_gst: number;
  last_availability_hash: string | null; last_availability_at: string | null;
  last_rates_hash: string | null; last_rates_at: string | null;
  last_pull_at: string | null; last_error: string | null; last_error_at: string | null;
}
interface MapRow { room_id: string; room_type_id: string; rate_plan_id: string | null; name: string }

/** A full re-push at least this often, even when nothing changed on AVOS's side (Channex or an OTA may have drifted). */
const FULL_REFRESH_MS = 24 * 60 * 60 * 1000;
const FEED_PAGE = 100, FEED_MAX_PAGES = 5;

export function loadSettings(db: D1Database, propertyId: string) {
  return one<ChannexSettings>(db, "SELECT * FROM channex_settings WHERE property_id = ?", propertyId);
}

function loadMap(db: D1Database, propertyId: string) {
  return all<MapRow>(db,
    `SELECT m.room_id, m.room_type_id, m.rate_plan_id, l.name FROM channex_room_map m JOIN locations l ON l.id = m.room_id
      WHERE m.property_id = ? AND l.kind = 'room' AND l.active = 1 ORDER BY l.sort, l.code`, propertyId);
}

/** Consecutive dates with the same value become one date_from/date_to range. Null values are skipped. */
export function collapse<T>(dates: string[], valueOf: (d: string) => T | null): { date_from: string; date_to: string; value: T }[] {
  const out: { date_from: string; date_to: string; value: T }[] = [];
  for (const d of dates) {
    const v = valueOf(d);
    if (v === null) continue;
    const last = out[out.length - 1];
    if (last && last.value === v && addDays(last.date_to, 1) === d) last.date_to = d;
    else out.push({ date_from: d, date_to: d, value: v });
  }
  return out;
}

const windowDates = (from: string, days: number) => Array.from({ length: Math.max(1, days) }, (_, i) => addDays(from, i));

/** Free rooms per Channex room type per night. A booked night or an unexpired hold takes the room. */
export async function buildAvailability(db: D1Database, propertyId: string, s: ChannexSettings, from: string): Promise<AvailabilityValue[]> {
  const map = await loadMap(db, propertyId);
  if (!map.length) return [];
  const dates = windowDates(from, s.sync_days);
  const to = addDays(from, dates.length);
  const now = nowIso();
  const taken = (await all<{ room_id: string; night: string; kind: string; expires_at: string | null }>(db,
    "SELECT room_id, night, kind, expires_at FROM room_nights WHERE property_id = ? AND night >= ? AND night < ?", propertyId, from, to))
    .filter((r) => !(r.kind === "hold" && r.expires_at && r.expires_at < now));
  const busy = new Set(taken.map((r) => `${r.room_id}|${r.night}`));
  const byType = new Map<string, string[]>();
  for (const m of map) byType.set(m.room_type_id, [...(byType.get(m.room_type_id) ?? []), m.room_id]);
  const values: AvailabilityValue[] = [];
  for (const [typeId, rooms] of byType) {
    for (const r of collapse(dates, (d) => rooms.filter((id) => !busy.has(`${id}|${d}`)).length))
      values.push({ property_id: s.channex_property_id, room_type_id: typeId, date_from: r.date_from, date_to: r.date_to, availability: r.value });
  }
  return values;
}

/** Rupees with two decimals, the string form Channex accepts for `rate`. */
export const paiseToRate = (p: number) => (p / 100).toFixed(2);

/** The tariff card per Channex rate plan per night, from the plan's first mapped room. Nights without a tariff are not sent. */
export async function buildRates(db: D1Database, property: PropertyRow, s: ChannexSettings, from: string): Promise<RestrictionValue[]> {
  const map = await loadMap(db, property.id);
  const plans = new Map<string, string>();
  for (const m of map) if (m.rate_plan_id && !plans.has(m.rate_plan_id)) plans.set(m.rate_plan_id, m.room_id);
  if (!plans.size) return [];
  const cards = await all<RateCardRow>(db, "SELECT room_id, rate_paise, from_date, to_date, priority FROM rate_cards WHERE property_id = ?", property.id);
  const policy = gstPolicy(property);
  const dates = windowDates(from, s.sync_days);
  const values: RestrictionValue[] = [];
  for (const [planId, roomId] of plans) {
    const priced = (d: string) => {
      const t = tariffFor(cards, roomId, d);
      if (t === null || t <= 0) return null;
      return s.amounts_include_gst ? t + Math.round((t * slabBpForRoomNight(policy, t)) / 10_000) : t;
    };
    for (const r of collapse(dates, priced))
      values.push({ property_id: s.channex_property_id, rate_plan_id: planId, date_from: r.date_from, date_to: r.date_to, rate: paiseToRate(r.value) });
  }
  return values;
}

async function sha256(v: unknown): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(v)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const stale = (at: string | null) => !at || Date.now() - Date.parse(at) > FULL_REFRESH_MS;

/** Push availability and rates when they changed since the last push (or a day has passed, or force). */
export async function pushAri(db: D1Database, client: ChannexClient, property: PropertyRow, s: ChannexSettings, opts: { force?: boolean } = {}) {
  const from = todayIn(property.timezone);
  const out = { availability: 0, rates: 0, warnings: [] as unknown[] };
  const avail = await buildAvailability(db, property.id, s, from);
  const availHash = await sha256(avail);
  if (avail.length && (opts.force || availHash !== s.last_availability_hash || stale(s.last_availability_at))) {
    out.warnings.push(...(await client.updateAvailability(avail)));
    await db.prepare("UPDATE channex_settings SET last_availability_hash = ?, last_availability_at = ? WHERE property_id = ?").bind(availHash, nowIso(), property.id).run();
    out.availability = avail.length;
  }
  const rates = await buildRates(db, property, s, from);
  const ratesHash = await sha256(rates);
  if (rates.length && (opts.force || ratesHash !== s.last_rates_hash || stale(s.last_rates_at))) {
    out.warnings.push(...(await client.updateRestrictions(rates)));
    await db.prepare("UPDATE channex_settings SET last_rates_hash = ?, last_rates_at = ? WHERE property_id = ?").bind(ratesHash, nowIso(), property.id).run();
    out.rates = rates.length;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------------------------------------------------

type Outcome = { result: "booked" | "amended" | "cancelled" | "linked" | "no_change" | "needs_review"; note?: string; bookingId?: string | null };
const review = (note: string, bookingId: string | null = null): Outcome => ({ result: "needs_review", note, bookingId });

async function syncActor(db: D1Database, propertyId: string): Promise<Actor | null> {
  const a = await automationActor(db, propertyId);
  return a ? { ...a, email: "channex-sync", name: "Channex sync" } : null;
}

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const OTA_ALIASES: Record<string, string> = { "booking com": "booking_com", bookingcom: "booking_com", bdc: "booking_com", "make my trip": "makemytrip", mmt: "makemytrip", "expedia group": "expedia", "airbnb com": "airbnb" };

/** Channex's OTA name → an AVOS channel; a pay-at-property booking prefers the "_hotel_collect" twin. */
export async function resolveOtaChannel(db: D1Database, propertyId: string, otaName: string | null, payAtProperty: boolean, fallback: string | null): Promise<ChannelRow | null> {
  const rows = await all<ChannelRow>(db, "SELECT * FROM channels WHERE property_id = ? AND active = 1", propertyId);
  const raw = norm(otaName);
  const want = OTA_ALIASES[raw] ?? raw.replace(/ /g, "_");
  const base = rows.filter((r) => !/_hotel_collect$/.test(r.code)).filter((r) => r.code === want || norm(r.name) === raw || norm(r.name).replace(/ /g, "") === raw.replace(/ /g, ""));
  if (base.length === 1) {
    if (payAtProperty) { const twin = rows.find((r) => r.code === `${base[0].code}_hotel_collect`); if (twin) return twin; }
    return base[0];
  }
  return fallback ? rows.find((r) => r.code === fallback) ?? null : null;
}

/** Channex amounts are decimal strings in the property currency. */
const toPaise = (v: unknown): number | null => {
  const n = Number(String(v ?? "").replace(/[,\s]/g, ""));
  return Number.isFinite(n) && String(v ?? "").trim() !== "" ? Math.round(n * 100) : null;
};

/** The ex-GST nightly rate for one Channex room line: the average of its per-day prices (or its amount over the nights). */
export function nightlyRate(room: RevisionAttributes["rooms"][number], nights: number, property: PropertyRow, includeGst: boolean): number | null {
  const days = Object.values(room.days ?? {}).map(toPaise).filter((x): x is number => x !== null);
  const perNight = days.length ? Math.round(days.reduce((a, b) => a + b, 0) / days.length) : (() => { const a = toPaise(room.amount); return a === null ? null : Math.round(a / Math.max(1, nights)); })();
  if (perNight === null) return null;
  return includeGst ? splitInclusive(perNight, slabBpForRoomNight(gstPolicy(property), perNight)).ex : perNight;
}

/**
 * Pick one AVOS room per Channex room line, from the rooms mapped to its room type that are free for the stay.
 * Rooms in `prefer` (the booking's current rooms, on a modification) are taken first so a guest is not moved needlessly.
 */
async function pickRooms(db: D1Database, property: PropertyRow, s: ChannexSettings, rev: RevisionAttributes, prefer: string[], ignoreBookingId: string | null): Promise<{ rooms: { roomId: string; nightlyRatePaise: number }[] } | { error: string }> {
  if (!rev.rooms?.length) return { error: "the booking has no rooms" };
  if (rev.rooms.some((r) => (r.checkin_date && r.checkin_date !== rev.arrival_date) || (r.checkout_date && r.checkout_date !== rev.departure_date)))
    return { error: "rooms on different dates in one booking: split it by hand" };
  const map = await loadMap(db, property.id);
  const nights = nightsBetween(rev.arrival_date, rev.departure_date);
  const picked: { roomId: string; nightlyRatePaise: number }[] = [];
  for (const line of rev.rooms) {
    if (!line.room_type_id) return { error: "Channex sent a room that is not mapped to a room type" };
    const ofType = map.filter((m) => m.room_type_id === line.room_type_id).map((m) => m.room_id);
    if (!ofType.length) return { error: `Channex room type ${line.room_type_id} is not mapped to any AVOS room` };
    const taken = new Set((await conflicts(db, property.id, ofType, rev.arrival_date, rev.departure_date, { ignoreBookingId })).map((c) => c.room_id));
    const free = ofType.filter((id) => !taken.has(id) && !picked.some((p) => p.roomId === id)).sort((a, b) => Number(prefer.includes(b)) - Number(prefer.includes(a)));
    if (!free.length) {
      const name = map.find((m) => m.room_type_id === line.room_type_id)?.name ?? line.room_type_id;
      return { error: `no ${name} room free ${rev.arrival_date} → ${rev.departure_date}: possible overbooking` };
    }
    const rate = nightlyRate(line, nights, property, !!s.amounts_include_gst);
    if (rate === null) return { error: "Channex sent no price for a room" };
    picked.push({ roomId: free[0], nightlyRatePaise: rate });
  }
  return { rooms: picked };
}

const guestOf = (rev: RevisionAttributes) => ({
  name: [rev.customer?.name, rev.customer?.surname].map((x) => (x ?? "").trim()).filter(Boolean).join(" ") || "Channex guest",
  phone: rev.customer?.phone?.trim() || null,
  email: rev.customer?.mail?.trim() || null,
});
const adultsOf = (rev: RevisionAttributes) => {
  const sum = rev.rooms?.reduce((a, r) => a + Number(r.occupancy?.adults ?? 0), 0) ?? 0;
  return sum || Number(rev.occupancy?.adults ?? 0) || undefined;
};
const childrenOf = (rev: RevisionAttributes) => {
  const sum = rev.rooms?.reduce((a, r) => a + Number(r.occupancy?.children ?? 0), 0) ?? 0;
  return sum || Number(rev.occupancy?.children ?? 0) || 0;
};
const refOf = (rev: RevisionAttributes) => (rev.ota_reservation_code || rev.unique_id || "").trim() || null;

async function liveByRef(db: D1Database, propertyId: string, ref: string | null) {
  if (!ref) return null;
  return one<{ id: string; status: string }>(db, `SELECT id, status FROM bookings WHERE property_id = ? AND ${REF_MATCH} AND status NOT IN ('cancelled','no_show') ORDER BY created_at DESC LIMIT 1`, propertyId, ...refArgs(ref));
}

async function link(db: D1Database, propertyId: string, channexBookingId: string, bookingId: string) {
  await db.prepare("INSERT OR REPLACE INTO channex_bookings (channex_booking_id, property_id, booking_id) VALUES (?,?,?)").bind(channexBookingId, propertyId, bookingId).run();
}

/** Decide and apply one revision. A refusal from the booking rules (HttpError) becomes a review item, never a lost booking. */
export async function applyRevision(db: D1Database, property: PropertyRow, s: ChannexSettings, rev: RevisionAttributes): Promise<Outcome> {
  const actor = await syncActor(db, property.id);
  if (!actor) throw new Error("no active user to act for");
  const linked = (await one<{ booking_id: string }>(db, "SELECT booking_id FROM channex_bookings WHERE channex_booking_id = ?", rev.booking_id))?.booking_id ?? null;
  const ota = rev.ota_name || "Channex";
  const ref = refOf(rev);
  try {
    if (rev.status === "cancelled") {
      const target = linked ?? (await liveByRef(db, property.id, ref))?.id ?? null;
      if (!target) return { result: "no_change", note: "nothing in AVOS to cancel" };
      const bk = await loadBooking(db, property.id, target);
      if (bk.status === "cancelled" || bk.status === "no_show") return { result: "no_change", note: `already ${bk.status}`, bookingId: bk.id };
      if (bk.status === "checked_out") return review(`${ota} cancelled a stay that is already checked out`, bk.id);
      await cancelBooking(db, actor, property, bk.id, "cancelled", `${ota} cancellation via Channex`);
      if (!linked) await link(db, property.id, rev.booking_id, bk.id);
      return { result: "cancelled", bookingId: bk.id };
    }

    if (rev.currency && rev.currency.toUpperCase() !== "INR") return review(`amount is in ${rev.currency}; AVOS books in INR: enter it by hand`);
    if (!(rev.arrival_date < rev.departure_date)) return review("arrival is not before departure");

    if (rev.status === "modified" && linked) {
      const bk = await loadBooking(db, property.id, linked);
      if (!["provisional", "approved", "checked_in"].includes(bk.status)) return review(`${ota} changed a booking that is ${bk.status} in AVOS`, bk.id);
      const current = await all<{ room_id: string; nightly_rate_paise: number }>(db, "SELECT room_id, nightly_rate_paise FROM booking_rooms WHERE booking_id = ? GROUP BY room_id", bk.id);
      const pick = await pickRooms(db, property, s, rev, current.map((r) => r.room_id), bk.id);
      if ("error" in pick) return review(`${ota} change could not be applied: ${pick.error}`, bk.id);
      const same = bk.check_in === rev.arrival_date && bk.check_out === rev.departure_date && pick.rooms.length === current.length
        && pick.rooms.every((r) => current.some((c) => c.room_id === r.roomId && c.nightly_rate_paise === r.nightlyRatePaise));
      if (same) return { result: "no_change", bookingId: bk.id };
      await amendBooking(db, actor, property, bk.id, {
        checkIn: rev.arrival_date, checkOut: rev.departure_date, rooms: pick.rooms, adults: adultsOf(rev), children: childrenOf(rev),
        remark: `${ota} modification via Channex (${rev.unique_id ?? rev.booking_id})`,
      });
      return { result: "amended", bookingId: bk.id };
    }

    // new (or a modification of a booking AVOS never saw: treat it as new)
    if (linked) return { result: "no_change", note: "already booked", bookingId: linked };
    const existing = await liveByRef(db, property.id, ref);
    if (existing) { await link(db, property.id, rev.booking_id, existing.id); return { result: "linked", note: `reference ${ref} was already on a booking`, bookingId: existing.id }; }
    const channel = await resolveOtaChannel(db, property.id, rev.ota_name, /property|hotel/i.test(String((rev as any).payment_collect ?? "")), s.fallback_channel_code);
    if (!channel) return review(`channel "${rev.ota_name ?? "?"}" is not set up in AVOS: add it under Settings, or set a fallback channel`);
    const pick = await pickRooms(db, property, s, rev, [], null);
    if ("error" in pick) return review(pick.error);
    const made = await createBooking(db, actor, property, {
      guest: guestOf(rev), channelCode: channel.code, externalRef: ref, checkIn: rev.arrival_date, checkOut: rev.departure_date,
      rooms: pick.rooms, adults: adultsOf(rev), children: childrenOf(rev), inboxItemId: `channex:${rev.id}`,
      notes: `from ${ota} via Channex${rev.unique_id ? ` (${rev.unique_id})` : ""}${rev.notes ? `: ${String(rev.notes).slice(0, 500)}` : ""}`,
    });
    await link(db, property.id, rev.booking_id, made.id);
    return { result: "booked", bookingId: made.id };
  } catch (e) {
    if (e instanceof HttpError) return review(`${ota} booking refused by AVOS: ${e.message}`, linked);
    throw e;
  }
}

/** Record a revision, tell the desk when a person is needed. Returns false if it was already recorded. */
async function recordRevision(db: D1Database, property: PropertyRow, rev: RevisionAttributes, out: Outcome) {
  const b = new Batch(db, null);
  b.add(`INSERT OR IGNORE INTO channex_revisions (id, property_id, channex_booking_id, status, ota_name, ota_reservation_code, unique_id, arrival_date, departure_date, amount, currency, result, note, booking_id, payload_json)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    rev.id, property.id, rev.booking_id, rev.status, rev.ota_name ?? null, rev.ota_reservation_code ?? null, rev.unique_id ?? null, rev.arrival_date ?? null, rev.departure_date ?? null,
    rev.amount ?? null, rev.currency ?? null, out.result, out.note ?? null, out.bookingId ?? null, JSON.stringify(rev));
  const who = guestOf(rev).name;
  if (out.result === "needs_review") {
    const msg = `Channex ${rev.status} booking needs a person: ${who} · ${rev.ota_name ?? "?"} · ${rev.arrival_date} → ${rev.departure_date} · ${out.note}`;
    await notifyRole(b, property.id, "revenue", "channex_review", msg, out.bookingId ? { kind: "booking", id: out.bookingId } : undefined);
    await notifyRole(b, property.id, "sales", "channex_review", msg, out.bookingId ? { kind: "booking", id: out.bookingId } : undefined);
  } else if (out.result === "booked" || out.result === "amended" || out.result === "cancelled") {
    await notifyRole(b, property.id, "sales", `channex_${out.result}`, `${who} · ${rev.arrival_date} → ${rev.departure_date} ${out.result} from ${rev.ota_name ?? "Channex"}`, out.bookingId ? { kind: "booking", id: out.bookingId } : undefined);
  }
  await b.run();
}

/** Pull the feed, apply each revision, save it, then ack it. A revision that fails unexpectedly is left un-acked so Channex re-sends it. */
export async function pullBookings(db: D1Database, client: ChannexClient, property: PropertyRow, s: ChannexSettings) {
  const counts: Record<string, number> = {};
  const failed: { id: string; error: string }[] = [];
  for (let page = 1; page <= FEED_MAX_PAGES; page++) {
    const revs = await client.bookingFeed(s.channex_property_id, 1, FEED_PAGE);
    // Acked revisions leave the feed, so page 1 is always the next batch; stop if nothing new came back.
    const fresh = revs.filter((r) => !failed.some((f) => f.id === r.id));
    if (!fresh.length) break;
    for (const rev of fresh) {
      try {
        const seen = await one<{ result: string }>(db, "SELECT result FROM channex_revisions WHERE id = ?", rev.id);
        if (!seen) {
          const out = await applyRevision(db, property, s, rev);
          await recordRevision(db, property, rev, out);
          counts[out.result] = (counts[out.result] ?? 0) + 1;
        } else counts.already_recorded = (counts.already_recorded ?? 0) + 1;
        await client.ack(rev.id);
        await db.prepare("UPDATE channex_revisions SET acked_at = ? WHERE id = ?").bind(nowIso(), rev.id).run();
      } catch (e) {
        if (e instanceof ChannexError && e.status === 429) throw e;
        failed.push({ id: rev.id, error: String((e as Error)?.message ?? e) });
        console.error("channex revision failed", rev.id, e);
      }
    }
    if (revs.length < FEED_PAGE) break;
  }
  await db.prepare("UPDATE channex_settings SET last_pull_at = ? WHERE property_id = ?").bind(nowIso(), property.id).run();
  return { counts, failed };
}

/** One sync for one property: bookings in first (they change availability), then availability and rates out. */
export async function runChannexSync(env: Env, property: PropertyRow, opts: { fetchImpl?: FetchLike; force?: boolean; bookingsOnly?: boolean } = {}) {
  if (!channexEnabled(env)) return { skipped: "Channex integration is off" };
  const s = await loadSettings(env.DB, property.id);
  if (!s || !s.enabled) return { skipped: "Channex is not enabled for this property" };
  const client = ChannexClient.fromEnv(env, opts.fetchImpl);
  try {
    const bookings = await pullBookings(env.DB, client, property, s);
    const ari = opts.bookingsOnly ? null : await pushAri(env.DB, client, property, (await loadSettings(env.DB, property.id))!, { force: opts.force });
    await env.DB.prepare("UPDATE channex_settings SET last_error = NULL WHERE property_id = ?").bind(property.id).run();
    return { bookings, ari };
  } catch (e) {
    const msg = e instanceof ChannexError ? `${e.message} ${JSON.stringify(e.body ?? "").slice(0, 300)}` : String((e as Error)?.message ?? e);
    await env.DB.prepare("UPDATE channex_settings SET last_error = ?, last_error_at = ? WHERE property_id = ?").bind(msg, nowIso(), property.id).run();
    throw e;
  }
}

