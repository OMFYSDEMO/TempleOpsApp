import { Hono } from "hono";
import type { Env } from "../env";
import { Batch, HttpError, one, id, all } from "../db";
import { normalisePhone } from "../domain/ids";
import { notifyRole } from "../services/notify";

/**
 * Unauthenticated inbound hooks (lead sources). They are gated by a shared secret in the URL
 * (?key=) that the owner sets as HOOK_SECRET; each hook only ever creates a lead card.
 */
const r = new Hono<{ Bindings: Env }>();

async function createLeadFromHook(env: Env, propertyId: string, lead: { source: string; name: string; phone?: string | null; email?: string | null; check_in?: string | null; check_out?: string | null; rooms?: number | null; adults?: number | null; notes?: string | null; external_ref?: string | null; campaign?: string | null; utm_source?: string | null; utm_medium?: string | null; ad_name?: string | null }) {
  if (lead.external_ref) {
    const dup = await one(env.DB, "SELECT id FROM leads WHERE property_id = ? AND external_ref = ? AND (source = ? OR external_ref LIKE 'web:%')", propertyId, lead.external_ref, lead.source);
    if (dup) return { id: (dup as any).id, duplicate: true };
  }
  const phone = normalisePhone(lead.phone);
  // The same guest sending the form again (double tap, chat retry, or the site posting to two hooks) within 7 days
  // is one enquiry: the open lead gets the new note, no second card.
  if (phone) {
    const open = await one<{ id: string; notes: string | null; external_ref: string | null }>(env.DB, "SELECT l.id, l.notes, l.external_ref FROM leads l JOIN guests g ON g.id = l.guest_id WHERE l.property_id = ? AND substr(g.phone, -10) = substr(?, -10) AND l.status NOT IN ('won','lost') AND l.created_at >= datetime('now', '-7 days') ORDER BY l.created_at DESC LIMIT 1", propertyId, phone);
    if (open) {
      const note = lead.notes && !(open.notes ?? "").includes(lead.notes) ? lead.notes : null;
      await env.DB.prepare("UPDATE leads SET notes = CASE WHEN ? IS NULL THEN notes WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || char(10) || ? END, external_ref = COALESCE(external_ref, ?), check_in = COALESCE(check_in, ?), check_out = COALESCE(check_out, ?), updated_at = datetime('now') WHERE id = ?")
        .bind(note, note, note, lead.external_ref ?? null, lead.check_in || null, lead.check_out || null, open.id).run();
      return { id: open.id, duplicate: true };
    }
  }
  const b = new Batch(env.DB, null);
  let guestId = phone ? ((await one<{ id: string }>(env.DB, "SELECT id FROM guests WHERE property_id = ? AND phone = ?", propertyId, phone))?.id ?? null) : null;
  if (!guestId) { guestId = id("gst"); b.add("INSERT INTO guests (id, property_id, name, phone, email) VALUES (?,?,?,?,?)", guestId, propertyId, lead.name, phone, lead.email ?? null); }
  const sales = await one<{ id: string }>(env.DB, "SELECT id FROM users WHERE property_id = ? AND role = 'sales' AND active = 1 ORDER BY created_at LIMIT 1", propertyId);
  const lid = id("led");
  const clip = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : null);
  b.add("INSERT INTO leads (id, property_id, guest_id, source, status, check_in, check_out, rooms_wanted, adults, notes, assigned_to, external_ref, campaign, utm_source, utm_medium, ad_name) VALUES (?,?,?,?,'new',?,?,?,?,?,?,?,?,?,?,?)",
    lid, propertyId, guestId, lead.source, lead.check_in ?? null, lead.check_out ?? null, lead.rooms ?? 1, lead.adults ?? 2, lead.notes ?? null, sales?.id ?? null, lead.external_ref ?? null, clip(lead.campaign), clip(lead.utm_source), clip(lead.utm_medium), clip(lead.ad_name));
  await notifyRole(b, propertyId, "sales", "lead_new", `New ${lead.source} lead: ${lead.name}`, { kind: "lead", id: lid });
  b.audit("lead.create", "lead", lid, null, { source: lead.source, via: "hook" });
  try { await b.run(); }
  catch (e) {
    // Two hooks delivering the same website enquiry at the same moment: the second insert hits the unique reference.
    if (lead.external_ref && /UNIQUE/i.test(String(e))) { const d = await one<{ id: string }>(env.DB, "SELECT id FROM leads WHERE property_id = ? AND external_ref = ?", propertyId, lead.external_ref); if (d) return { id: d.id, duplicate: true }; }
    throw e;
  }
  return { id: lid, duplicate: false };
}

function gate(c: any) {
  const secret = c.env.HOOK_SECRET;
  if (!secret || c.req.query("key") !== secret) throw new HttpError(401, "bad hook key");
  const propertyId = c.env.INBOX_PROPERTY_ID;
  if (!propertyId) throw new HttpError(500, "INBOX_PROPERTY_ID not configured");
  return propertyId;
}

/** Website enquiry form: POST JSON or form fields. */
r.post("/leads/website", async (c) => {
  const propertyId = gate(c);
  const ct = c.req.header("content-type") ?? "";
  const x: any = ct.includes("json") ? await c.req.json() : Object.fromEntries((await c.req.formData()).entries());
  if (!x.name) throw new HttpError(400, "name required");
  // A visitor who came from a Google ad (gclid, or utm_source=google) is a Google lead, not a plain website one.
  const fromGoogle = !!x.gclid || /google/i.test(String(x.utm_source ?? ""));
  // The site's own enquiry reference (MV-…) makes a resend or a replay of old enquiries a duplicate, not a new card.
  const xl: Record<string, unknown> = Object.fromEntries(Object.entries(x).map(([k, v]) => [k.toLowerCase(), v]));
  const siteRef = String(xl.ref ?? xl.reference ?? xl.enquiry_ref ?? xl.enquiry_id ?? "").trim() || (String(x.message ?? x.notes ?? "").match(/\bRef (MV-[A-Za-z0-9]+)/)?.[1] ?? "");
  const res = await createLeadFromHook(c.env, propertyId, { campaign: x.campaign ?? x.utm_campaign ?? null, utm_source: x.utm_source ?? null, utm_medium: x.utm_medium ?? null, ad_name: x.utm_content ?? x.ad ?? null, source: fromGoogle ? "google" : "website", name: String(x.name), phone: x.phone, email: x.email, check_in: x.check_in, check_out: x.check_out, rooms: x.rooms ? Number(x.rooms) : null, adults: x.adults ? Number(x.adults) : null, notes: x.message ?? x.notes ?? null, external_ref: siteRef ? `web:${siteRef.slice(0, 60)}` : null });
  return c.json(res, res.duplicate ? 200 : 201);
});

/**
 * CRM webhook (NeoDove and the like). The CRM is the front door for Instagram, Facebook, WhatsApp and the
 * website; when it marks an enquiry worth a quote it posts here and AVOS opens the lead card. The payload
 * shape is the CRM's own, so the mapper reads the usual names for each field and the delivery is kept
 * verbatim in hook_deliveries for tuning. Dedupe: the CRM's lead id, then an open lead on the same phone
 * within 30 days (that one is updated with the latest note instead of duplicated).
 */
const CRM_SOURCES: Record<string, string> = { instagram: "instagram", ig: "instagram", insta: "instagram", facebook: "facebook", fb: "facebook", meta: "facebook", whatsapp: "whatsapp", wa: "whatsapp", website: "website", web: "website", site: "website", "google ads": "google", google: "google", gbp: "google", "business profile": "google", "google business profile": "google", phone: "phone", call: "phone", ivr: "phone", walkin: "walkin", "walk-in": "walkin", referral: "other", justdial: "other", indiamart: "other" };

/** Flattens nested objects one level and lower-cases keys so "customer.mobile" or "Lead Name" can be looked up by a list of candidates. */
function flat(x: any, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (!x || typeof x !== "object") return out;
  for (const [k, v] of Object.entries(x)) {
    const key = (prefix ? `${prefix}.${k}` : k).toLowerCase().replace(/[\s-]+/g, "_");
    if (v && typeof v === "object" && !Array.isArray(v)) { flat(v, key, out); out[key] = v; }
    else if (Array.isArray(v)) { out[key] = v; v.forEach((it, i) => { if (it && typeof it === "object") flat(it, `${key}.${i}`, out); }); }
    else out[key] = v;
  }
  return out;
}
const pickKey = (f: Record<string, unknown>, ...names: string[]): string | null => {
  for (const n of names) { for (const [k, v] of Object.entries(f)) { if ((k === n || k.endsWith(`.${n}`)) && v !== null && v !== undefined && String(v).trim() !== "" && typeof v !== "object") return String(v).trim(); } }
  return null;
};

export function mapCrmLead(payload: any, fallbackSource: string | null) {
  const f = flat(payload);
  const first = pickKey(f, "first_name", "firstname"), last = pickKey(f, "last_name", "lastname");
  const name = pickKey(f, "name", "full_name", "fullname", "customer_name", "lead_name", "contact_name", "client_name") ?? [first, last].filter(Boolean).join(" ");
  const phone = pickKey(f, "phone", "mobile", "phone_number", "mobile_number", "contact_number", "contact", "whatsapp", "whatsapp_number", "customer_mobile", "phone_no", "mobile_no");
  const email = pickKey(f, "email", "email_id", "customer_email");
  const rawSource = (pickKey(f, "source", "lead_source", "channel", "platform", "origin", "medium") ?? fallbackSource ?? "other").toLowerCase();
  const source = rawSource.startsWith("/") || /^https?:|meadowsvarkala|contact|enquiry form/.test(rawSource) ? "website" : CRM_SOURCES[rawSource] ?? (Object.entries(CRM_SOURCES).find(([k]) => rawSource.includes(k))?.[1] ?? "other");
  const campaign = pickKey(f, "campaign", "campaign_name", "utm_campaign", "ad_campaign", "lead_campaign", "campaign_title");
  const adName = pickKey(f, "ad_name", "ad", "utm_content", "adset_name", "creative");
  const externalRef = pickKey(f, "lead_id", "id", "leadid", "external_id", "neodove_lead_id", "uid", "reference");
  const checkIn = pickKey(f, "check_in", "checkin", "check_in_date", "arrival", "arrival_date", "from_date");
  const checkOut = pickKey(f, "check_out", "checkout", "check_out_date", "departure", "departure_date", "to_date");
  const rooms = pickKey(f, "rooms", "no_of_rooms", "number_of_rooms", "room_count");
  const adults = pickKey(f, "adults", "guests", "no_of_guests", "pax", "number_of_guests");
  const disposition = pickKey(f, "disposition", "status", "stage", "lead_status", "lead_stage", "sub_disposition");
  const agent = pickKey(f, "agent", "agent_name", "assigned_to", "owner", "telecaller", "user_name");
  const message = pickKey(f, "message", "notes", "note", "remarks", "remark", "comment", "comments", "requirement", "requirements", "description", "query");
  const notes = [message, disposition ? `CRM stage: ${disposition}` : null, agent ? `CRM agent: ${agent}` : null, rawSource !== source ? `CRM source: ${rawSource}` : null].filter(Boolean).join(" · ") || null;
  const isoDate = (s: string | null) => { if (!s) return null; const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/) ?? null; if (m) return `${m[1]}-${m[2]}-${m[3]}`; const d = s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/); return d ? `${d[3]}-${d[2].padStart(2, "0")}-${d[1].padStart(2, "0")}` : null; };
  return { name: name || null, phone, email, source, campaign, ad_name: adName, utm_source: pickKey(f, "utm_source"), utm_medium: pickKey(f, "utm_medium"), external_ref: externalRef, check_in: isoDate(checkIn), check_out: isoDate(checkOut), rooms: rooms ? Number(rooms) || null : null, adults: adults ? Number(adults) || null : null, notes, disposition };
}

async function crmHook(c: any, hook: string) {
  const propertyId = gate(c);
  const ct = c.req.header("content-type") ?? "";
  let payload: any;
  try { payload = ct.includes("json") ? await c.req.json() : Object.fromEntries((await c.req.formData()).entries()); } catch { throw new HttpError(400, "body must be JSON or form fields"); }
  const m = mapCrmLead(payload, c.req.query("source") ?? null);
  const did = id("hkd");
  const record = async (outcome: string, leadId: string | null, note: string | null) => {
    await c.env.DB.prepare("INSERT INTO hook_deliveries (id, property_id, hook, payload_json, lead_id, outcome, note) VALUES (?,?,?,?,?,?,?)").bind(did, propertyId, hook, JSON.stringify(payload).slice(0, 20_000), leadId, outcome, note).run();
  };
  if (!m.name && !m.phone) { await record("skipped:no name or phone", null, null); return c.json({ ok: false, skipped: "no name or phone in the payload", delivery: did }, 202); }
  const phone = normalisePhone(m.phone);
  // Same CRM lead again (an update) → refresh the note on the open lead; never a second card.
  let existing: any = m.external_ref ? await one(c.env.DB, "SELECT id, status, notes FROM leads WHERE property_id = ? AND (external_ref = ? OR external_ref = ?)", propertyId, `${hook}:${m.external_ref}`, `web:${m.external_ref}`) : null;
  if (!existing && phone) existing = await one(c.env.DB, "SELECT id, status, notes FROM leads WHERE property_id = ? AND guest_id IN (SELECT id FROM guests WHERE property_id = ? AND substr(phone, -10) = substr(?, -10)) AND status NOT IN ('won','lost') AND created_at >= datetime('now', '-30 days') ORDER BY created_at DESC LIMIT 1", propertyId, propertyId, phone);
  if (existing) {
    const b = new Batch(c.env.DB, null);
    const addition = [m.disposition ? `CRM stage: ${m.disposition}` : null, m.notes && !(existing.notes ?? "").includes(m.notes) ? m.notes : null].filter(Boolean).join(" · ");
    if (addition) b.add("UPDATE leads SET notes = CASE WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || char(10) || ? END, campaign = COALESCE(campaign, ?), updated_at = datetime('now') WHERE id = ?", addition, addition, m.campaign, existing.id);
    else b.add("UPDATE leads SET campaign = COALESCE(campaign, ?), updated_at = datetime('now') WHERE id = ?", m.campaign, existing.id);
    b.audit("lead.crm_update", "lead", existing.id, null, { via: hook, disposition: m.disposition });
    await b.run();
    await record(addition ? "updated" : "duplicate", existing.id, null);
    return c.json({ id: existing.id, duplicate: true, delivery: did }, 200);
  }
  const res = await createLeadFromHook(c.env, propertyId, { source: m.source, name: m.name ?? `CRM lead ${m.phone ?? ""}`.trim(), phone: m.phone, email: m.email, check_in: m.check_in, check_out: m.check_out, rooms: m.rooms, adults: m.adults, notes: m.notes, external_ref: m.external_ref ? (/^MV-/i.test(m.external_ref) ? `web:${m.external_ref}` : `${hook}:${m.external_ref}`) : null, campaign: m.campaign, ad_name: m.ad_name, utm_source: m.utm_source, utm_medium: m.utm_medium });
  await record(res.duplicate ? "duplicate" : "created", res.id, null);
  return c.json({ ...res, delivery: did }, res.duplicate ? 200 : 201);
}
r.post("/leads/crm", (c) => crmHook(c, "crm"));

/**
 * Google Ads lead form webhook. Google posts { lead_id, user_column_data: [{ column_id, column_name, string_value }],
 * campaign_id, form_id, google_key, is_test, gcl_id }. The "Key" set in the Google Ads form is checked against
 * HOOK_SECRET (Google cannot add a query string of its own, so ?key= is accepted too). Google's "Send test data"
 * button is answered 200 and recorded, but makes no lead card.
 */
export function mapGoogleAdsLead(x: any) {
  const cols: Record<string, string> = {};
  for (const c of Array.isArray(x?.user_column_data) ? x.user_column_data : []) {
    const k = String(c?.column_id ?? c?.column_name ?? "").toUpperCase().replace(/[\s-]+/g, "_");
    const v = typeof c?.string_value === "string" ? c.string_value.trim() : "";
    if (k && v) cols[k] = v;
  }
  const name = cols.FULL_NAME ?? ([cols.FIRST_NAME, cols.LAST_NAME].filter(Boolean).join(" ") || null);
  const known = new Set(["FULL_NAME", "FIRST_NAME", "LAST_NAME", "PHONE_NUMBER", "EMAIL", "WORK_EMAIL", "WORK_PHONE"]);
  const answers = Object.entries(cols).filter(([k]) => !known.has(k)).map(([k, v]) => `${k.toLowerCase().replace(/_/g, " ")}: ${v}`);
  return {
    name, phone: cols.PHONE_NUMBER ?? cols.WORK_PHONE ?? null, email: cols.EMAIL ?? cols.WORK_EMAIL ?? null,
    external_ref: x?.lead_id ? `gads:${x.lead_id}` : null, campaign: x?.campaign_id ? `Google Ads campaign ${x.campaign_id}` : null,
    notes: ["Google Ads lead form", ...answers].join(" · "), is_test: x?.is_test === true || x?.is_test === "true",
  };
}
r.post("/leads/google", async (c) => {
  let x: any;
  try { x = await c.req.json(); } catch { throw new HttpError(400, "body must be JSON"); }
  const secret = c.env.HOOK_SECRET;
  if (!secret || (c.req.query("key") !== secret && x?.google_key !== secret)) throw new HttpError(401, "bad hook key");
  const propertyId = c.env.INBOX_PROPERTY_ID;
  if (!propertyId) throw new HttpError(500, "INBOX_PROPERTY_ID not configured");
  const m = mapGoogleAdsLead(x);
  const did = id("hkd");
  const { google_key: _k, ...kept } = x ?? {};
  const record = (outcome: string, leadId: string | null) => c.env.DB.prepare("INSERT INTO hook_deliveries (id, property_id, hook, payload_json, lead_id, outcome, note) VALUES (?,?,?,?,?,?,?)").bind(did, propertyId, "google", JSON.stringify(kept).slice(0, 20_000), leadId, outcome, null).run();
  if (m.is_test) { await record("test", null); return c.json({ ok: true, test: true }); }
  if (!m.name && !m.phone && !m.email) { await record("skipped:no contact", null); return c.json({ ok: true, skipped: "no name, phone or email" }); }
  const res = await createLeadFromHook(c.env, propertyId, { source: "google", name: m.name ?? m.phone ?? m.email ?? "Google lead", phone: m.phone, email: m.email, notes: m.notes, external_ref: m.external_ref, campaign: m.campaign, utm_source: "google", utm_medium: "lead_form" });
  await record(res.duplicate ? "duplicate" : "created", res.id);
  return c.json({ ok: true, ...res });
});
r.post("/leads/neodove", (c) => crmHook(c, "neodove"));
/** The last deliveries, for tuning the mapping: owner only, through the API key gate plus the owner's own session is not available here, so this stays key-gated and returns no guest data beyond what the CRM sent. */
r.get("/leads/crm/recent", async (c) => {
  const propertyId = gate(c);
  const rows = await all<any>(c.env.DB, "SELECT id, hook, received_at, outcome, lead_id, note, substr(payload_json, 1, 4000) AS payload_json FROM hook_deliveries WHERE property_id = ? ORDER BY received_at DESC LIMIT 20", propertyId);
  return c.json({ deliveries: rows.map((r) => ({ ...r, payload: (() => { try { return JSON.parse(r.payload_json); } catch { return r.payload_json; } })(), payload_json: undefined })) });
});

/** Meta signs each webhook delivery with HMAC-SHA256 of the raw body using the app secret. */
async function metaSignatureOk(secret: string, header: string | undefined, raw: ArrayBuffer): Promise<boolean> {
  if (!header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, raw));
  const want = header.slice(7).toLowerCase();
  const got = Array.from(sig).map((b) => b.toString(16).padStart(2, "0")).join("");
  if (want.length !== got.length) return false;
  let diff = 0; for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

/** Lead answers: Meta's standard question names plus the custom ones a form may carry; everything else goes into the notes. */
function leadFromFields(fieldData: { name: string; values?: string[] }[] | undefined, v: { leadgen_id?: string; platform?: string; form_id?: string; ad_name?: string; campaign_name?: string; adset_name?: string }) {
  const fields: Record<string, string> = {};
  for (const f of fieldData ?? []) fields[f.name.toLowerCase()] = Array.isArray(f.values) ? String(f.values[0] ?? "") : String((f as any).values ?? "");
  const pick = (...names: string[]) => { for (const n of names) if (fields[n]) return fields[n]; return null; };
  const known = new Set(["full_name", "first_name", "last_name", "name", "email", "phone_number", "phone", "check_in", "checkin", "check-in", "arrival", "check_out", "checkout", "check-out", "departure", "rooms", "number_of_rooms", "adults", "guests", "message", "notes", "requirements"]);
  const extras = Object.entries(fields).filter(([k, val]) => !known.has(k) && val).map(([k, val]) => `${k.replace(/_/g, " ")}: ${val}`);
  const first = pick("first_name"), last = pick("last_name");
  const name = pick("full_name", "name") ?? [first, last].filter(Boolean).join(" ") ?? "";
  const platform = /ig|instagram/i.test(v.platform ?? "") ? "instagram" : "facebook";
  const notes = [pick("message", "notes", "requirements"), ...extras, v.ad_name ? `ad: ${v.ad_name}` : null].filter(Boolean).join(" · ") || null;
  return { campaign: v.campaign_name ?? null, ad_name: v.ad_name ?? null, utm_source: platform, utm_medium: "lead_ad", source: platform, name: name || `Meta lead ${v.leadgen_id ?? ""}`.trim(), phone: pick("phone_number", "phone"), email: pick("email"), check_in: pick("check_in", "checkin", "check-in", "arrival"), check_out: pick("check_out", "checkout", "check-out", "departure"), rooms: Number(pick("rooms", "number_of_rooms") ?? "") || null, adults: Number(pick("adults", "guests") ?? "") || null, notes, external_ref: v.leadgen_id ? String(v.leadgen_id) : null };
}

/** The webhook only carries the lead id; the answers live in the Graph API behind a Page token with leads_retrieval. */
async function fetchMetaLead(env: Env, leadgenId: string): Promise<{ field_data?: { name: string; values?: string[] }[]; platform?: string; form_id?: string; ad_name?: string; campaign_name?: string; adset_name?: string } | null> {
  if (!env.META_PAGE_TOKEN) return null;
  const v = env.META_GRAPH_VERSION ?? "v21.0";
  const res = await fetch(`https://graph.facebook.com/${v}/${encodeURIComponent(leadgenId)}?fields=field_data,platform,form_id,ad_name,adset_name,campaign_name,created_time&access_token=${encodeURIComponent(env.META_PAGE_TOKEN)}`);
  if (!res.ok) { console.error("meta lead fetch failed", leadgenId, res.status, await res.text()); return null; }
  return await res.json();
}

/**
 * Meta Lead Ads webhook (Instagram and Facebook lead forms).
 * GET = the subscription handshake (verify token = HOOK_SECRET). POST = leadgen events: the signature is checked
 * against the app secret, the answers are fetched from the Graph API, and each lead becomes a card for sales.
 * A lead whose answers cannot be fetched still becomes a card, so nothing is lost; the id is on it.
 */
r.get("/leads/meta", (c) => {
  const secret = c.env.HOOK_SECRET;
  if (secret && c.req.query("hub.mode") === "subscribe" && c.req.query("hub.verify_token") === secret) return c.text(c.req.query("hub.challenge") ?? "");
  return c.text("forbidden", 403);
});
r.post("/leads/meta", async (c) => {
  const propertyId = gate(c);
  const raw = await c.req.arrayBuffer();
  if (c.env.META_APP_SECRET && !(await metaSignatureOk(c.env.META_APP_SECRET, c.req.header("x-hub-signature-256"), raw))) throw new HttpError(401, "bad signature");
  const payload: any = JSON.parse(new TextDecoder().decode(raw) || "{}");
  const out: unknown[] = [];
  for (const entry of payload.entry ?? []) for (const ch of entry.changes ?? []) {
    if (ch.field && ch.field !== "leadgen") continue;
    const v = ch.value ?? {};
    let detail: Awaited<ReturnType<typeof fetchMetaLead>> = Array.isArray(v.field_data) ? v : null;
    if (!detail && v.leadgen_id) detail = await fetchMetaLead(c.env, String(v.leadgen_id));
    const lead = leadFromFields(detail?.field_data, { leadgen_id: v.leadgen_id, platform: detail?.platform ?? v.platform, form_id: detail?.form_id ?? v.form_id, ad_name: detail?.ad_name, campaign_name: detail?.campaign_name, adset_name: detail?.adset_name });
    if (!detail) lead.notes = [lead.notes, `answers not fetched: open lead ${v.leadgen_id ?? "?"} in Meta Business Suite`].filter(Boolean).join(" · ");
    const res = await createLeadFromHook(c.env, propertyId, lead);
    out.push(res);
  }
  return c.json({ received: out.length, leads: out });
});

/**
 * WhatsApp enquiries (the sales number on the WhatsApp Business Platform, shared with the phone app via coexistence).
 * Accepts Meta's own webhook format (as Meta or a partner such as Interakt/AiSensy/WATI forwards it) and a plain
 * {phone, name, message, direction} body for partners with their own format.
 *  - A guest's message with no open lead becomes a new lead for sales. A chat that started from an Instagram or
 *    Facebook ad carries Meta's referral, so the lead is tagged with that platform and the ad's headline.
 *  - A guest with an open lead: the message is added to that lead's history; no second card.
 *  - A guest staying with us now or soon (a booking that has not ended): not a sales enquiry, nothing is created.
 *  - The salesperson's replies from the phone app (Meta "message echoes"): added to the lead, and the first one marks
 *    the lead contacted with its response time.
 * Every message is logged in hook_deliveries; Meta's message id makes a re-delivery a no-op.
 */
type WaMsg = { dir: "in" | "out"; wamid: string | null; phone: string | null; name: string | null; text: string; referral: { source_url?: string; source_id?: string; source_type?: string; headline?: string; body?: string; ctwa_clid?: string } | null; at: string | null };

function waText(m: any): string {
  if (!m || typeof m !== "object") return "";
  if (m.text?.body) return String(m.text.body);
  if (m.button?.text) return String(m.button.text);
  if (m.interactive) return String(m.interactive.button_reply?.title ?? m.interactive.list_reply?.title ?? "[reply]");
  const media = ["image", "video", "audio", "document", "sticker", "location", "contacts"].find((k) => m[k]);
  if (media) return `[${media}]${m[media]?.caption ? ` ${m[media].caption}` : m[media]?.filename ? ` ${m[media].filename}` : ""}`;
  return m.type ? `[${m.type}]` : "";
}

export function parseWhatsApp(payload: any): WaMsg[] {
  const out: WaMsg[] = [];
  const ts = (t: unknown) => (t && /^\d+$/.test(String(t)) ? new Date(Number(t) * 1000).toISOString() : null);
  if (Array.isArray(payload?.entry)) {
    for (const entry of payload.entry) for (const ch of entry.changes ?? []) {
      const v = ch.value ?? {};
      const names: Record<string, string> = {};
      for (const ct of v.contacts ?? []) if (ct?.wa_id) names[String(ct.wa_id)] = ct.profile?.name ?? null;
      for (const m of v.messages ?? []) out.push({ dir: "in", wamid: m.id ?? null, phone: m.from ?? null, name: names[String(m.from)] ?? null, text: waText(m), referral: m.referral ?? null, at: ts(m.timestamp) });
      for (const m of v.message_echoes ?? []) out.push({ dir: "out", wamid: m.id ?? null, phone: m.to ?? null, name: null, text: waText(m), referral: null, at: ts(m.timestamp) });
    }
    return out;
  }
  const f = flat(payload);
  const dirRaw = (pickKey(f, "direction", "eventtype", "event_type", "event", "type") ?? "").toLowerCase();
  // Delivery/read receipts and other status events carry no message: nothing to record.
  if (/delivered|read$|failed|replied|status/.test(dirRaw)) return out;
  const owner = pickKey(f, "owner", "from_me", "fromme", "is_outgoing");
  const dir: "in" | "out" = owner !== null ? (/^(true|1)$/i.test(owner) ? "out" : "in") : /out|sent|echo|agent/.test(dirRaw) && !/received|incoming/.test(dirRaw) ? "out" : "in";
  const cc = pickKey(f, "country_code");
  let phone = pickKey(f, "waid", "wa_id", "phone", "phone_number", "mobile", "from", "sender", "customer_phone", "whatsapp_number", "to");
  if (phone && cc && phone.replace(/\D/g, "").length === 10) phone = `${cc}${phone}`;
  const text = pickKey(f, "message", "text", "body", "content", "msg") ?? "";
  if (phone || text) out.push({ dir, wamid: pickKey(f, "message_id", "wamid", "id"), phone, name: pickKey(f, "sendername", "name", "sender_name", "profile_name", "customer_name", "full_name"), text, referral: null, at: null });
  return out;
}

function waSource(ref: WaMsg["referral"]): { source: string; ad_name: string | null; campaign: string | null; utm_source: string | null } {
  if (!ref) return { source: "whatsapp", ad_name: null, campaign: null, utm_source: null };
  const url = String(ref.source_url ?? "");
  const source = /instagram/i.test(url) ? "instagram" : /facebook|fb\.(me|com)/i.test(url) || ref.source_type === "ad" || ref.source_type === "post" ? "facebook" : "whatsapp";
  return { source, ad_name: ref.headline ?? ref.body ?? null, campaign: ref.source_id ? `Meta ${ref.source_type ?? "ad"} ${ref.source_id}` : null, utm_source: source };
}

r.get("/whatsapp", (c) => {
  const secret = c.env.HOOK_SECRET;
  if (secret && c.req.query("hub.mode") === "subscribe" && c.req.query("hub.verify_token") === secret) return c.text(c.req.query("hub.challenge") ?? "");
  return c.text("forbidden", 403);
});
r.post("/whatsapp", async (c) => {
  const propertyId = gate(c);
  const raw = await c.req.arrayBuffer();
  const sig = c.req.header("x-hub-signature-256");
  if (c.env.META_APP_SECRET && sig && !(await metaSignatureOk(c.env.META_APP_SECRET, sig, raw))) throw new HttpError(401, "bad signature");
  let payload: any;
  const body = new TextDecoder().decode(raw);
  try { payload = body.trim().startsWith("{") ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body)); } catch { throw new HttpError(400, "body must be JSON"); }
  const results: { outcome: string; lead_id: string | null }[] = [];
  const msgs = parseWhatsApp(payload);
  for (const m of msgs) {
    const did = id("hkd");
    const record = async (outcome: string, leadId: string | null) => {
      await c.env.DB.prepare("INSERT INTO hook_deliveries (id, property_id, hook, payload_json, lead_id, outcome, note) VALUES (?,?,?,?,?,?,?)").bind(did, propertyId, "whatsapp", JSON.stringify({ ...m, text: m.text.slice(0, 1000) }), leadId, outcome, m.wamid ? `wamid:${m.wamid}` : null).run();
      results.push({ outcome, lead_id: leadId });
    };
    if (m.wamid && await one(c.env.DB, "SELECT id FROM hook_deliveries WHERE property_id = ? AND hook = 'whatsapp' AND note = ?", propertyId, `wamid:${m.wamid}`)) { results.push({ outcome: "duplicate", lead_id: null }); continue; }
    const phone = normalisePhone(m.phone);
    if (!phone) { await record("skipped:no phone", null); continue; }
    if (await one(c.env.DB, "SELECT id FROM guests WHERE property_id = ? AND substr(phone, -10) = substr(?, -10) AND not_enquiry_at IS NOT NULL LIMIT 1", propertyId, phone)) { await record("skipped:not an enquiry", null); continue; }
    const text = m.text.trim().slice(0, 1000);
    const open = await one<{ id: string; status: string; first_response_at: string | null }>(c.env.DB,
      "SELECT l.id, l.status, l.first_response_at FROM leads l JOIN guests g ON g.id = l.guest_id WHERE l.property_id = ? AND substr(g.phone, -10) = substr(?, -10) AND l.status NOT IN ('won','lost') ORDER BY l.created_at DESC LIMIT 1", propertyId, phone);
    const now = new Date().toISOString();
    if (m.dir === "out") {
      if (!open) { await record("skipped:reply with no open lead", null); continue; }
      const b = new Batch(c.env.DB, null);
      b.add("INSERT INTO lead_activity (id, property_id, lead_id, user_id, kind, text) VALUES (?,?,?,?,?,?)", id("lac"), propertyId, open.id, null, "note", `WhatsApp reply: ${text}`);
      b.add("UPDATE leads SET status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END, first_response_at = COALESCE(first_response_at, ?), updated_at = ? WHERE id = ?", m.at ?? now, now, open.id);
      await b.run(); await record("reply", open.id); continue;
    }
    if (open) {
      await c.env.DB.batch([
        c.env.DB.prepare("INSERT INTO lead_activity (id, property_id, lead_id, user_id, kind, text) VALUES (?,?,?,?,?,?)").bind(id("lac"), propertyId, open.id, null, "note", `WhatsApp from guest: ${text}`),
        c.env.DB.prepare("UPDATE leads SET updated_at = ? WHERE id = ?").bind(now, open.id),
      ]);
      await record("message", open.id); continue;
    }
    const staying = await one(c.env.DB, "SELECT b.id FROM bookings b JOIN guests g ON g.id = b.guest_id WHERE b.property_id = ? AND substr(g.phone, -10) = substr(?, -10) AND b.status NOT IN ('cancelled','no_show') AND b.check_out >= date('now', '-1 day') LIMIT 1", propertyId, phone);
    if (staying) { await record("skipped:guest has a current booking", null); continue; }
    const src = waSource(m.referral);
    const res = await createLeadFromHook(c.env, propertyId, { source: src.source, name: (m.name ?? "").trim() || `WhatsApp +${phone}`, phone, notes: text ? `WhatsApp: ${text}` : "WhatsApp enquiry", campaign: src.campaign, ad_name: src.ad_name, utm_source: src.utm_source, utm_medium: m.referral ? "whatsapp_ad" : "whatsapp", external_ref: null });
    await c.env.DB.prepare("INSERT INTO lead_activity (id, property_id, lead_id, user_id, kind, text) VALUES (?,?,?,?,?,?)").bind(id("lac"), propertyId, res.id, null, "note", `WhatsApp from guest: ${text}`).run();
    await record(res.duplicate ? "message" : "created", res.id);
  }
  return c.json({ received: msgs.length, results });
});

export default r;
