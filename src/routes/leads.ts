import { newRouter, requireCap, body, str, optStr, int, date, oneOf, paise } from "../app";
import { Batch, HttpError, all, one, id } from "../db";
import { addHours, nightsOf, nowIso } from "../domain/dates";
import { FREE_CANCEL_DAYS } from "../services/refunds";
import { rateCardsFor } from "../services/bookings";
import { computeRoomLine } from "../domain/gst";
import { normalisePhone } from "../domain/ids";
import { conflicts, createBooking, gstPolicy } from "../services/bookings";
import { notifyRole } from "../services/notify";

const r = newRouter();
r.use("*", requireCap("leads"));

const SOURCES = ["instagram", "facebook", "google", "website", "whatsapp", "phone", "walkin", "other"] as const;
const LOST = ["dates", "price", "no_reply", "expired", "other"] as const;

r.get("/", async (c) => {
  const p = c.get("property");
  const status = c.req.query("status");
  const term = (c.req.query("q") ?? "").trim();
  if (term) {
    // Search every lead, open or closed: name, phone (any format), email, notes, campaign or the website reference.
    const digits = term.replace(/\D/g, "");
    const like = `%${term.toLowerCase()}%`;
    const rows = await all(c.env.DB,
      `SELECT l.*, g.name AS guest_name, g.phone AS guest_phone, u.name AS assigned_name,
              (SELECT COUNT(*) FROM bookings b WHERE b.guest_id = l.guest_id AND b.status IN ('checked_out')) AS past_stays
       FROM leads l LEFT JOIN guests g ON g.id = l.guest_id LEFT JOIN users u ON u.id = l.assigned_to
       WHERE l.property_id = ? AND (lower(g.name) LIKE ? OR lower(COALESCE(g.email,'')) LIKE ? OR lower(COALESCE(l.notes,'')) LIKE ?
             OR lower(COALESCE(l.campaign,'')) LIKE ? OR lower(COALESCE(l.external_ref,'')) LIKE ? OR (? <> '' AND COALESCE(g.phone,'') LIKE ?))
       ORDER BY CASE WHEN l.status IN ('won','lost') THEN 1 ELSE 0 END, l.created_at DESC LIMIT 100`,
      p.id, like, like, like, like, like, digits.length >= 4 ? digits : "", `%${digits.slice(-10)}%`);
    return c.json({ leads: rows, now: nowIso() });
  }
  if (status === "followup") {
    // Follow-ups: every open lead with a call-back scheduled, the most urgent first.
    const rows = await all(c.env.DB,
      `SELECT l.*, g.name AS guest_name, g.phone AS guest_phone, u.name AS assigned_name,
              (SELECT COUNT(*) FROM bookings b WHERE b.guest_id = l.guest_id AND b.status IN ('checked_out')) AS past_stays
       FROM leads l LEFT JOIN guests g ON g.id = l.guest_id LEFT JOIN users u ON u.id = l.assigned_to
       WHERE l.property_id = ? AND l.follow_up_at IS NOT NULL AND l.status NOT IN ('won','lost')
       ORDER BY l.follow_up_at LIMIT 200`, p.id);
    return c.json({ leads: rows, now: nowIso() });
  }
  const rows = await all(c.env.DB,
    `SELECT l.*, g.name AS guest_name, g.phone AS guest_phone, u.name AS assigned_name,
            (SELECT COUNT(*) FROM bookings b WHERE b.guest_id = l.guest_id AND b.status IN ('checked_out')) AS past_stays
     FROM leads l LEFT JOIN guests g ON g.id = l.guest_id LEFT JOIN users u ON u.id = l.assigned_to
     WHERE l.property_id = ? ${status ? "AND l.status = ?" : "AND l.status NOT IN ('won','lost')"}
     ORDER BY l.created_at DESC LIMIT 200`,
    ...(status ? [p.id, status] : [p.id]));
  return c.json({ leads: rows, now: nowIso() });
});

/** Funnel measured from the books: leads → won → revenue (gross of the bookings they became). */
r.get("/funnel", async (c) => {
  const p = c.get("property");
  const from = c.req.query("from") ?? "0000-00-00";
  const to = c.req.query("to") ?? "9999-99-99";
  const rows = await all(c.env.DB,
    `SELECT l.source,
            COUNT(*) AS leads,
            SUM(CASE WHEN l.status = 'won' THEN 1 ELSE 0 END) AS won,
            SUM(CASE WHEN l.status = 'lost' THEN 1 ELSE 0 END) AS lost,
            SUM(CASE WHEN l.status IN ('new','contacted','quoted','hold') THEN 1 ELSE 0 END) AS open,
            COALESCE(SUM(CASE WHEN b.status NOT IN ('cancelled','no_show') THEN b.gross_paise ELSE 0 END), 0) AS revenue_paise
     FROM leads l LEFT JOIN bookings b ON b.id = l.booking_id
     WHERE l.property_id = ? AND substr(l.created_at,1,10) BETWEEN ? AND ?
     GROUP BY l.source ORDER BY revenue_paise DESC`, p.id, from, to);
  return c.json({ funnel: rows });
});

r.post("/", async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  const x = await body(c);
  const source = oneOf(x.source, "source", SOURCES);
  const name = str(x.name, "name");
  const phone = normalisePhone(optStr(x.phone, "phone"));
  const b = new Batch(c.env.DB, actor);
  let guestId: string | null = null;
  if (phone) guestId = (await one<{ id: string }>(c.env.DB, "SELECT id FROM guests WHERE property_id = ? AND phone = ?", p.id, phone))?.id ?? null;
  if (!guestId) { guestId = id("gst"); b.add("INSERT INTO guests (id, property_id, name, phone, email) VALUES (?,?,?,?,?)", guestId, p.id, name, phone, optStr(x.email, "email")); }
  const lid = id("led");
  const assigned = optStr(x.assigned_to, "assigned_to") ?? (actor.role === "sales" ? actor.id : null);
  b.add(`INSERT INTO leads (id, property_id, guest_id, source, status, check_in, check_out, rooms_wanted, adults, children, notes, assigned_to, external_ref, campaign, is_b2b)
         VALUES (?,?,?,?,'new',?,?,?,?,?,?,?,?,?,?)`,
    lid, p.id, guestId, source, optStr(x.check_in, "check_in"), optStr(x.check_out, "check_out"), int(x.rooms_wanted ?? 1, "rooms_wanted", { min: 1 }),
    int(x.adults ?? 2, "adults", { min: 1 }), int(x.children ?? 0, "children", { min: 0, optional: true }), optStr(x.notes, "notes"), assigned, optStr(x.external_ref, "external_ref"), optStr(x.campaign, "campaign"), x.is_b2b ? 1 : 0);
  b.audit("lead.create", "lead", lid, null, { source, name, phone });
  await b.run();
  return c.json({ id: lid, guest_id: guestId }, 201);
});

/** "2026-12-28T16:00" is read in the property's time (India); a value with Z or an offset is taken as it is. */
export function parseFollowUpAt(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  let ms = NaN;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s)) ms = Date.parse(`${s.length === 16 ? `${s}:00` : s}+05:30`);
  else if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/.test(s)) ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new HttpError(400, "at: give a date and time, e.g. 2026-12-28T16:00");
  if (ms < Date.now() - 5 * 60_000) throw new HttpError(400, "the follow-up time has already passed");
  if (ms > Date.now() + 180 * 86_400_000) throw new HttpError(400, "a follow-up can be at most 6 months ahead");
  return new Date(ms).toISOString();
}

async function loadLead(db: D1Database, propertyId: string, leadId: string) {
  const l = await one<any>(db, "SELECT l.*, g.name AS guest_name, g.phone AS guest_phone FROM leads l LEFT JOIN guests g ON g.id = l.guest_id WHERE l.id = ? AND l.property_id = ?", leadId, propertyId);
  if (!l) throw new HttpError(404, "lead not found");
  return l;
}

r.post("/:id/contacted", async (c) => {
  const p = c.get("property"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  if (l.status !== "new") throw new HttpError(409, `lead is ${l.status}`);
  const now = nowIso();
  const b = new Batch(c.env.DB, c.get("actor"));
  b.add("UPDATE leads SET status = 'contacted', first_response_at = COALESCE(first_response_at, ?), updated_at = ? WHERE id = ?", now, now, l.id);
  b.audit("lead.contacted", "lead", l.id, { status: l.status }, { status: "contacted" });
  await b.run();
  return c.json({ ok: true });
});

/** Schedule (or move) the next follow-up: when to call or message the guest again, and what about. */
r.post("/:id/follow-up", async (c) => {
  const p = c.get("property"); const actor = c.get("actor"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  if (["won", "lost"].includes(l.status)) throw new HttpError(409, `lead is ${l.status}`);
  const x = await body(c);
  const at = parseFollowUpAt(x.at);
  const note = optStr(x.note, "note");
  const b = new Batch(c.env.DB, actor);
  b.add("UPDATE leads SET follow_up_at = ?, follow_up_note = ?, follow_up_notified_at = NULL, assigned_to = COALESCE(assigned_to, ?), updated_at = ? WHERE id = ?", at, note, actor.role === "sales" ? actor.id : null, nowIso(), l.id);
  b.add("INSERT INTO lead_activity (id, property_id, lead_id, user_id, kind, text, next_at) VALUES (?,?,?,?,'follow_up_set',?,?)", id("lac"), p.id, l.id, actor.id, note, at);
  b.audit("lead.follow_up", "lead", l.id, { follow_up_at: l.follow_up_at }, { follow_up_at: at, note });
  await b.run();
  return c.json({ follow_up_at: at });
});

/** Done: what happened on the call or message, and optionally when to follow up next. A new lead counts as contacted. */
r.post("/:id/follow-up/done", async (c) => {
  const p = c.get("property"); const actor = c.get("actor"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  if (["won", "lost"].includes(l.status)) throw new HttpError(409, `lead is ${l.status}`);
  const x = await body(c);
  const outcome = str(x.outcome, "outcome");
  const next = x.next_at ? parseFollowUpAt(x.next_at) : null;
  const nextNote = next ? optStr(x.next_note, "next_note") : null;
  const now = nowIso();
  const b = new Batch(c.env.DB, actor);
  b.add(`UPDATE leads SET follow_up_at = ?, follow_up_note = ?, follow_up_notified_at = NULL,
         status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END, first_response_at = COALESCE(first_response_at, ?), updated_at = ? WHERE id = ?`, next, nextNote, now, now, l.id);
  b.add("INSERT INTO lead_activity (id, property_id, lead_id, user_id, kind, text, next_at) VALUES (?,?,?,?,'follow_up_done',?,?)", id("lac"), p.id, l.id, actor.id, outcome, next);
  b.audit("lead.follow_up_done", "lead", l.id, { follow_up_at: l.follow_up_at, status: l.status }, { outcome, next_at: next });
  await b.run();
  return c.json({ ok: true, follow_up_at: next });
});

/** The call and message log of one lead, newest first. */
r.get("/:id/activity", async (c) => {
  const p = c.get("property"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  const rows = await all(c.env.DB, "SELECT a.kind, a.text, a.next_at, a.at, u.name AS user_name FROM lead_activity a LEFT JOIN users u ON u.id = a.user_id WHERE a.lead_id = ? ORDER BY a.at DESC, a.rowid DESC LIMIT 50", l.id);
  return c.json({ activity: rows });
});

/** Compose a quote from the rate card: rooms × nights at tariff, GST per night. Nothing is held yet. */
r.post("/:id/quote", async (c) => {
  const p = c.get("property"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  if (!["new", "contacted", "quoted"].includes(l.status)) throw new HttpError(409, `lead is ${l.status}`);
  const x = await body(c);
  const checkIn = date(x.check_in ?? l.check_in, "check_in"); const checkOut = date(x.check_out ?? l.check_out, "check_out");
  const roomIds: string[] = Array.isArray(x.room_ids) ? x.room_ids.map(String) : [];
  if (!roomIds.length) throw new HttpError(400, "room_ids required");
  // Sales may quote their own price per room (a festival offer, a repeat guest, a long stay). Below the room rate needs a reason;
  // the revenue desk is told at once, and the booking it becomes still goes to them for approval.
  const overrides: Record<string, number> = {};
  for (const [k, v] of Object.entries((x.rates ?? {}) as Record<string, unknown>)) {
    if (v === null || v === undefined || v === "") continue;
    overrides[k] = int(v, `rates[${k}]`, { min: 100 });
  }
  const b2b = l.is_b2b === 1;
  const rateOf = await rateCardsFor(c.env.DB, p.id, b2b ? "b2b" : "public");
  const rooms = await all<{ id: string; name: string }>(c.env.DB, `SELECT id, name FROM locations WHERE property_id = ? AND kind = 'room' AND id IN (${roomIds.map(() => "?").join(",")})`, p.id, ...roomIds);
  if (rooms.length !== roomIds.length) throw new HttpError(400, "unknown room");
  const taken = await conflicts(c.env.DB, p.id, roomIds, checkIn, checkOut, { ignoreLeadId: l.id });
  const policy = gstPolicy(p);
  const lines = rooms.map((room) => {
    let roomTotal = 0, gst = 0, onTariff = true, below = false; const nights = nightsOf(checkIn, checkOut);
    let rate: number | null = null; let card: number | null = null;
    for (const n of nights) {
      const tariff = rateOf(room.id, n);
      const sold = overrides[room.id] ?? tariff;
      if (sold === null || sold === undefined) throw new HttpError(400, `no tariff for ${room.name} on ${n}; pass rates[${room.id}]`);
      if (tariff !== null && Math.abs(sold - tariff) > 100) onTariff = false;
      if (tariff !== null && sold < tariff - 100) below = true;
      if (card === null) card = tariff;
      const line = computeRoomLine(policy, { roomId: room.id, nights: 1, nightlyRatePaise: sold, declaredTariffPaise: tariff ?? sold });
      roomTotal += line.roomTotalPaise; gst += line.gstPaise; rate = sold;
    }
    return { room_id: room.id, room_name: room.name, nights: nights.length, nightly_rate_paise: rate, rate_card_paise: card, room_total_paise: roomTotal, gst_paise: gst, on_tariff: onTariff, below_rate: below };
  });
  const belowRate = lines.some((q) => q.below_rate);
  const reason = belowRate ? str(x.reason, "reason (why this price is below the room rate)", { max: 200 }).trim() : (optStr(x.reason, "reason") ?? null);
  if (belowRate && !reason) throw new HttpError(400, "reason (why this price is below the room rate) is required");
  const total = lines.reduce((a, q) => a + q.room_total_paise + q.gst_paise, 0);
  const expires = addHours(nowIso(), p.quote_valid_hours);
  const quote = { check_in: checkIn, check_out: checkOut, lines, room_total_paise: lines.reduce((a, q) => a + q.room_total_paise, 0), gst_paise: lines.reduce((a, q) => a + q.gst_paise, 0), total_paise: total, segment: b2b ? "b2b" : "public", gst_applicable: !!p.gstin, on_tariff: lines.every((q) => q.on_tariff), below_rate: belowRate, reason, quoted_by: c.get("actor").name, availability_conflicts: taken };
  const b = new Batch(c.env.DB, c.get("actor"));
  b.add("UPDATE leads SET status = 'quoted', check_in = ?, check_out = ?, rooms_wanted = ?, quote_json = ?, quote_total_paise = ?, quote_expires_at = ?, first_response_at = COALESCE(first_response_at, ?), updated_at = ? WHERE id = ?",
    checkIn, checkOut, roomIds.length, JSON.stringify(quote), total, expires, nowIso(), nowIso(), l.id);
  b.audit("lead.quote", "lead", l.id, { status: l.status }, { status: "quoted", total_paise: total, expires_at: expires, below_rate: belowRate, reason, rates: lines.map((q) => ({ room: q.room_name, quoted: q.nightly_rate_paise, rate_card: q.rate_card_paise })) });
  if (belowRate) {
    const detail = lines.filter((q) => q.below_rate).map((q) => `${q.room_name} ₹${(q.nightly_rate_paise! / 100).toLocaleString("en-IN")} (rate ₹${((q.rate_card_paise ?? 0) / 100).toLocaleString("en-IN")})`).join(", ");
    await notifyRole(b, p.id, "revenue", "quote_below_rate", `${c.get("actor").name} quoted ${l.guest_name} below rate: ${detail} · ${checkIn} · reason: ${reason}`, { kind: "lead", id: l.id });
  }
  await b.run();
  const guestFirst = (l.guest_name as string).split(" ")[0];
  const fmtD = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const rs = (n: number) => `₹${(n / 100).toLocaleString("en-IN")}`;
  const nightsN = lines[0]?.nights ?? 0;
  const waText = [
    `Hi ${guestFirst},`,
    `Greetings from ${p.name}!`,
    b2b ? `Please find below our B2B net rates for your requested dates.` : `Please find below the room rates for your requested dates.`,
    ``,
    `📅 Check-in: ${fmtD(checkIn)}`,
    `📅 Check-out: ${fmtD(checkOut)} (${nightsN} night${nightsN === 1 ? "" : "s"})`,
    ``,
    ...lines.map((q) => `🛏 ${q.room_name} – ${rs(q.nightly_rate_paise!)} per night × ${q.nights} = ${rs(q.room_total_paise)}`),
    ...(p.gstin ? [``, `Room total: ${rs(quote.room_total_paise)}`, `GST: ${rs(quote.gst_paise)}`, `*Total: ${rs(total)}* (incl. GST)`] : [``, `*Total: ${rs(total)}*`]),
    ``,
    `✔ Kerala breakfast included`,
    `✔ Free cancellation up to ${FREE_CANCEL_DAYS} days before arrival`,
    ...(b2b ? [`✔ Net rates for travel partners; please do not share with guests`] : []),
    ``,
    `This quote is valid for ${p.quote_valid_hours} hours. Reply "Confirm" and we will hold the rooms for you.`,
    ``,
    `Warm regards,`,
    `${(c.get("actor").name as string).split(" ")[0]}`,
    `${p.name}`,
  ].join("\n");
  const wa = l.guest_phone ? `https://wa.me/${l.guest_phone}?text=${encodeURIComponent(waText)}` : null;
  return c.json({ quote, expires_at: expires, whatsapp_url: wa, whatsapp_text: waText });
});

/** Hold: the quoted rooms occupy inventory until the hold expires (F1/F8). */
r.post("/:id/hold", async (c) => {
  const p = c.get("property"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  if (l.status !== "quoted") throw new HttpError(409, "quote first, then hold");
  const q = JSON.parse(l.quote_json);
  const roomIds = q.lines.map((x: any) => x.room_id);
  const taken = await conflicts(c.env.DB, p.id, roomIds, q.check_in, q.check_out, { ignoreLeadId: l.id });
  if (taken.length) throw new HttpError(409, "room not available", { nights: taken });
  const expires = addHours(nowIso(), p.hold_hours);
  const b = new Batch(c.env.DB, c.get("actor"));
  b.add("DELETE FROM room_nights WHERE property_id = ? AND lead_id = ?", p.id, l.id);
  b.add("DELETE FROM room_nights WHERE property_id = ? AND kind = 'hold' AND expires_at < ?", p.id, nowIso());
  for (const rid of roomIds) for (const n of nightsOf(q.check_in, q.check_out))
    b.add("INSERT INTO room_nights (property_id, room_id, night, kind, lead_id, expires_at) VALUES (?,?,?,'hold',?,?)", p.id, rid, n, l.id, expires);
  b.add("UPDATE leads SET status = 'hold', hold_expires_at = ?, updated_at = ? WHERE id = ?", expires, nowIso(), l.id);
  b.audit("lead.hold", "lead", l.id, { status: "quoted" }, { status: "hold", expires_at: expires, rooms: roomIds });
  await b.run();
  return c.json({ hold_expires_at: expires });
});

/** Won: the quote becomes a booking through the same path as every other booking. */
r.post("/:id/won", async (c) => {
  const p = c.get("property"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  if (!["quoted", "hold"].includes(l.status)) throw new HttpError(409, "quote first");
  const q = JSON.parse(l.quote_json);
  const x = await body(c).catch(() => ({} as Record<string, unknown>));
  const result = await createBooking(c.env.DB, c.get("actor"), p, {
    guest: { id: l.guest_id, name: l.guest_name },
    channelCode: "direct",
    checkIn: q.check_in, checkOut: q.check_out, adults: l.adults, children: l.children,
    rooms: q.lines.map((ln: any) => ({ roomId: ln.room_id, nightlyRatePaise: ln.nightly_rate_paise })),
    leadId: l.id, salespersonId: l.assigned_to, segment: (q.segment ?? (l.is_b2b ? "b2b" : "public")) === "b2b" ? "b2b" : "public", notes: optStr(x.notes, "notes") ?? (q.reason ? `Quoted ${q.below_rate ? "below rate" : "special price"} by ${q.quoted_by ?? "sales"}: ${q.reason}` : null), isOta: false,
  });
  return c.json({ booking: result }, 201);
});

/**
 * Not an enquiry: a staff member, supplier or agency messaged the sales WhatsApp. The card is removed (it was never
 * a guest enquiry, so it must not count in the funnel) and the number is ignored by the WhatsApp hook from now on.
 * Undo from the ignored list brings the number back; it does not restore the removed card.
 */
r.post("/:id/not-enquiry", async (c) => {
  const p = c.get("property"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  if (l.status === "won" || await one(c.env.DB, "SELECT id FROM bookings WHERE lead_id = ? LIMIT 1", l.id)) throw new HttpError(409, "this lead became a booking: it is a real enquiry");
  const actor = c.get("actor");
  const b = new Batch(c.env.DB, actor);
  b.add("DELETE FROM room_nights WHERE property_id = ? AND lead_id = ?", p.id, l.id);
  b.add("DELETE FROM lead_activity WHERE lead_id = ?", l.id);
  b.add("DELETE FROM notifications WHERE property_id = ? AND ref_id = ?", p.id, l.id);
  b.add("DELETE FROM leads WHERE id = ?", l.id);
  if (l.guest_phone) b.add("UPDATE guests SET not_enquiry_at = ?, not_enquiry_by = ? WHERE property_id = ? AND substr(phone, -10) = substr(?, -10)", nowIso(), actor.id, p.id, l.guest_phone);
  b.audit("lead.not_enquiry", "lead", l.id, { status: l.status, source: l.source, name: l.guest_name, phone: l.guest_phone, notes: l.notes }, { removed: true, number_ignored: !!l.guest_phone });
  await b.run();
  return c.json({ ok: true, number_ignored: !!l.guest_phone });
});

/** Numbers marked "not an enquiry"; undo lets the number create leads again. */
r.get("/ignored", async (c) => {
  const p = c.get("property");
  const rows = await all(c.env.DB, "SELECT g.id, g.name, g.phone, g.not_enquiry_at, u.name AS by_name FROM guests g LEFT JOIN users u ON u.id = g.not_enquiry_by WHERE g.property_id = ? AND g.not_enquiry_at IS NOT NULL ORDER BY g.not_enquiry_at DESC LIMIT 200", p.id);
  return c.json({ ignored: rows });
});
r.post("/ignored/:guestId/undo", async (c) => {
  const p = c.get("property");
  const g = await one<{ id: string; phone: string | null; name: string }>(c.env.DB, "SELECT id, phone, name FROM guests WHERE id = ? AND property_id = ? AND not_enquiry_at IS NOT NULL", c.req.param("guestId"), p.id);
  if (!g) throw new HttpError(404, "not on the ignored list");
  const b = new Batch(c.env.DB, c.get("actor"));
  b.add("UPDATE guests SET not_enquiry_at = NULL, not_enquiry_by = NULL WHERE property_id = ? AND (id = ? OR (? IS NOT NULL AND substr(phone, -10) = substr(?, -10)))", p.id, g.id, g.phone, g.phone);
  b.audit("guest.not_enquiry_undo", "guest", g.id, { not_enquiry: true }, { not_enquiry: false, name: g.name });
  await b.run();
  return c.json({ ok: true });
});

r.post("/:id/lost", async (c) => {
  const p = c.get("property"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  if (["won", "lost"].includes(l.status)) throw new HttpError(409, `lead is ${l.status}`);
  const x = await body(c);
  const reason = oneOf(x.reason, "reason", LOST);
  const b = new Batch(c.env.DB, c.get("actor"));
  b.add("DELETE FROM room_nights WHERE property_id = ? AND lead_id = ?", p.id, l.id);
  b.add("UPDATE leads SET status = 'lost', lost_reason = ?, hold_expires_at = NULL, follow_up_at = NULL, updated_at = ? WHERE id = ?", reason, nowIso(), l.id);
  b.audit("lead.lost", "lead", l.id, { status: l.status }, { status: "lost", reason });
  await b.run();
  return c.json({ ok: true });
});

r.patch("/:id", async (c) => {
  const p = c.get("property"); const l = await loadLead(c.env.DB, p.id, c.req.param("id"));
  const x = await body(c);
  const b = new Batch(c.env.DB, c.get("actor"));
  const after: Record<string, unknown> = {};
  if (x.assigned_to !== undefined) { after.assigned_to = optStr(x.assigned_to, "assigned_to"); }
  if (x.notes !== undefined) after.notes = optStr(x.notes, "notes");
  if (x.check_in !== undefined) after.check_in = optStr(x.check_in, "check_in");
  if (x.check_out !== undefined) after.check_out = optStr(x.check_out, "check_out");
  if (x.rooms_wanted !== undefined) after.rooms_wanted = int(x.rooms_wanted, "rooms_wanted", { min: 1 });
  if (x.is_b2b !== undefined) after.is_b2b = x.is_b2b ? 1 : 0; // travel agent: quoted at B2B net rates (re-quote after changing)
  if (!Object.keys(after).length) throw new HttpError(400, "nothing to update");
  const sets = Object.keys(after).map((k) => `${k} = ?`).join(", ");
  b.add(`UPDATE leads SET ${sets}, updated_at = ? WHERE id = ?`, ...Object.values(after), nowIso(), l.id);
  b.audit("lead.update", "lead", l.id, Object.fromEntries(Object.keys(after).map((k) => [k, l[k]])), after);
  await b.run();
  return c.json({ ok: true });
});

export default r;
export { paise as _unused };
