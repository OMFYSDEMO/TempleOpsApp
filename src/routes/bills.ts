import { newRouter, requireCap, body, str, optStr, oneOf } from "../app";
import { Batch, HttpError, all, one, id } from "../db";
import { nowIso, todayIn } from "../domain/dates";

/**
 * Bills for the accountant: OTA commission invoices and credit notes, GST challans and returns, TDS/TCS certificates,
 * bank and other purchase bills. The revenue desk and the owner upload the PDF or photo with its month and a few
 * details; the CA lists a month, downloads each file and ticks it as checked (with an optional note). A checked bill
 * is frozen: to change it, the CA unticks it first. Files stay in private R2 under bills/<property>/<period>/.
 */
const r = newRouter();

export const BILL_KINDS = ["ota_invoice", "ota_credit_note", "gst_challan", "gst_return", "tds_tcs", "bank", "other"] as const;
const MAX_BYTES = 15 * 1024 * 1024;
/** What may be uploaded, by content type, with the extension the file is stored under. */
const TYPES: Record<string, string> = {
  "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx", "application/vnd.ms-excel": "xls", "text/csv": "csv",
};
const BY_EXT: Record<string, string> = Object.fromEntries(Object.entries(TYPES).map(([ct, ext]) => [ext, ct]));
BY_EXT.jpeg = "image/jpeg";
/**
 * The file's real type. Browsers label spreadsheets unevenly (a CSV often arrives as application/vnd.ms-excel,
 * text/plain or with no type at all), so a spreadsheet extension on the file name decides when it is one.
 */
function fileType(header: string, fileName: string | null): string | null {
  const ct = header.split(";")[0].trim().toLowerCase();
  const ext = (fileName ?? "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  if (["xlsx", "xls", "csv"].includes(ext) && (ct === "" || ct === "application/octet-stream" || ct === "text/plain" || ct === "application/csv" || ct in TYPES)) return BY_EXT[ext];
  return ct in TYPES ? ct : null;
}
const isSheet = (ct: string) => ["xlsx", "xls", "csv"].includes(TYPES[ct] ?? "");
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const cols = `b.id, b.period, b.kind, b.party, b.channel_id, b.bill_no, b.bill_date, b.party_gstin, b.taxable_paise, b.gst_paise, b.total_paise, b.note,
  b.file_name, b.content_type, b.bytes, b.uploaded_by, u.name AS uploaded_by_name, b.uploaded_at, b.checked_by, cu.name AS checked_by_name, b.checked_at, b.ca_note`;
const fromJoin = "FROM bills b JOIN users u ON u.id = b.uploaded_by LEFT JOIN users cu ON cu.id = b.checked_by";

const canCheck = (role: string) => role === "accountant" || role === "owner";

function period(v: unknown): string {
  const s = str(v, "period");
  if (!PERIOD.test(s)) throw new HttpError(400, "period must be YYYY-MM");
  return s;
}
function optDate(v: unknown, label: string): string | null {
  const s = optStr(v, label);
  if (s && !DATE.test(s)) throw new HttpError(400, `${label} must be YYYY-MM-DD`);
  return s;
}
function optGstin(v: unknown): string | null {
  const s = optStr(v, "party_gstin")?.toUpperCase().replace(/\s/g, "") ?? null;
  if (s && !GSTIN.test(s)) throw new HttpError(400, "party_gstin is not a valid GSTIN");
  return s;
}
/** Rupee amounts arrive as paise integers; credit notes may be negative. */
function optPaise(v: unknown, label: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || Math.abs(n) > 1e11) throw new HttpError(400, `${label} must be a whole number of paise`);
  return n;
}

/** The details a bill carries, from the upload's query string or an edit's JSON body. */
async function details(db: D1Database, x: Record<string, unknown>) {
  const kind = oneOf(x.kind, "kind", BILL_KINDS);
  const channelId = optStr(x.channel_id, "channel_id");
  let party = optStr(x.party, "party");
  if (channelId) {
    const ch = await one<{ name: string }>(db, "SELECT name FROM channels WHERE id = ?", channelId);
    if (!ch) throw new HttpError(400, "unknown channel");
    party = party ?? ch.name;
  }
  if (!party) throw new HttpError(400, "party is required (who issued the bill)");
  if (party.length > 120) throw new HttpError(400, "party too long");
  const d = {
    period: period(x.period), kind, party, channel_id: channelId,
    bill_no: optStr(x.bill_no, "bill_no"), bill_date: optDate(x.bill_date, "bill_date"), party_gstin: optGstin(x.party_gstin),
    taxable_paise: optPaise(x.taxable_paise, "taxable_paise"), gst_paise: optPaise(x.gst_paise, "gst_paise"), total_paise: optPaise(x.total_paise, "total_paise"),
    note: optStr(x.note, "note"),
  };
  if (d.bill_no && d.bill_no.length > 80) throw new HttpError(400, "bill_no too long");
  if (d.note && d.note.length > 500) throw new HttpError(400, "note too long");
  return d;
}

async function load(db: D1Database, propertyId: string, billId: string): Promise<any> {
  const row = await one<any>(db, "SELECT * FROM bills WHERE id = ? AND property_id = ? AND deleted_at IS NULL", billId, propertyId);
  if (!row) throw new HttpError(404, "bill not found");
  return row;
}

/** A month's bills with a count by kind and how many the CA has still to check. */
r.get("/", requireCap("bills_view"), async (c) => {
  const p = c.get("property");
  const per = c.req.query("period") ? period(c.req.query("period")) : todayIn(p.timezone).slice(0, 7);
  const bills = await all<any>(c.env.DB, `SELECT ${cols} ${fromJoin} WHERE b.property_id = ? AND b.period = ? AND b.deleted_at IS NULL ORDER BY b.kind, b.party, b.bill_date, b.uploaded_at`, p.id, per);
  const by_kind = BILL_KINDS.map((k) => ({ kind: k, n: bills.filter((b) => b.kind === k).length })).filter((k) => k.n > 0);
  const months = await all<any>(c.env.DB, "SELECT period, COUNT(*) AS n, SUM(checked_at IS NULL) AS unchecked FROM bills WHERE property_id = ? AND deleted_at IS NULL GROUP BY period ORDER BY period DESC LIMIT 18", p.id);
  return c.json({ period: per, bills, by_kind, unchecked: bills.filter((b) => !b.checked_at).length, months, kinds: BILL_KINDS });
});

/** Upload: the body is the file (PDF or photo); the details ride on the query string. */
r.post("/", requireCap("bills_upload"), async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  const q = c.req.query();
  const ct = fileType(c.req.header("content-type") ?? "", q.file_name ?? null);
  if (!ct) throw new HttpError(400, "upload a PDF, a photo (JPEG/PNG/WebP/HEIC), an Excel file (.xlsx/.xls) or a CSV");
  const d = await details(c.env.DB, q);
  const fileName = (optStr(q.file_name, "file_name") ?? `${d.party}-${d.bill_no ?? d.period}`).replace(/[^\w .()-]/g, "").slice(0, 120) || "bill";
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength < (isSheet(ct) ? 10 : 100)) throw new HttpError(400, "empty file");
  if (buf.byteLength > MAX_BYTES) throw new HttpError(413, "max 15 MB");
  if (d.bill_no) {
    const dup = await one<any>(c.env.DB, "SELECT id, period FROM bills WHERE property_id = ? AND deleted_at IS NULL AND kind = ? AND lower(party) = lower(?) AND bill_no = ?", p.id, d.kind, d.party, d.bill_no);
    if (dup) throw new HttpError(409, `${d.party} bill ${d.bill_no} is already uploaded (${dup.period})`);
  }
  const bid = id("bill");
  const ext = TYPES[ct];
  const key = `bills/${p.id}/${d.period}/${bid}.${ext}`;
  await c.env.FILES.put(key, buf, { httpMetadata: { contentType: ct }, customMetadata: { uploaded_by: actor.id, kind: d.kind } });
  const b = new Batch(c.env.DB, actor);
  b.add(`INSERT INTO bills (id, property_id, period, kind, party, channel_id, bill_no, bill_date, party_gstin, taxable_paise, gst_paise, total_paise, note, r2_key, file_name, content_type, bytes, uploaded_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    bid, p.id, d.period, d.kind, d.party, d.channel_id, d.bill_no, d.bill_date, d.party_gstin, d.taxable_paise, d.gst_paise, d.total_paise, d.note, key, fileName, ct, buf.byteLength, actor.id);
  b.audit("bill.upload", "bill", bid, null, { ...d, file_name: fileName, bytes: buf.byteLength });
  await b.run();
  return c.json({ bill: await one(c.env.DB, `SELECT ${cols} ${fromJoin} WHERE b.id = ?`, bid) }, 201);
});

/** The file, streamed from R2. Never cached by shared caches. */
r.get("/:id/file", requireCap("bills_view"), async (c) => {
  const p = c.get("property");
  const bill = await load(c.env.DB, p.id, c.req.param("id"));
  const obj = await c.env.FILES.get(bill.r2_key);
  if (!obj) throw new HttpError(404, "file missing");
  const ext = TYPES[bill.content_type] ? `.${TYPES[bill.content_type]}` : "";
  const name = !ext || bill.file_name.toLowerCase().endsWith(ext) ? bill.file_name : bill.file_name + ext;
  // Spreadsheets always download: a browser can't show them.
  const disposition = c.req.query("download") || isSheet(bill.content_type) ? "attachment" : "inline";
  return new Response(obj.body, { headers: { "content-type": bill.content_type, "cache-control": "private, no-store", "content-disposition": `${disposition}; filename="${name.replace(/"/g, "")}"` } });
});

/** Correct the details (wrong month, missing amount). Not once the CA has checked it. */
r.patch("/:id", requireCap("bills_upload"), async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  const bill = await load(c.env.DB, p.id, c.req.param("id"));
  if (bill.checked_at) throw new HttpError(409, "the accountant has checked this bill; ask them to untick it first");
  const x = await body<Record<string, unknown>>(c);
  const merged: Record<string, unknown> = { period: bill.period, kind: bill.kind, party: bill.party, channel_id: bill.channel_id, bill_no: bill.bill_no, bill_date: bill.bill_date, party_gstin: bill.party_gstin, taxable_paise: bill.taxable_paise, gst_paise: bill.gst_paise, total_paise: bill.total_paise, note: bill.note, ...x };
  const d = await details(c.env.DB, merged);
  const b = new Batch(c.env.DB, actor);
  b.add(`UPDATE bills SET period = ?, kind = ?, party = ?, channel_id = ?, bill_no = ?, bill_date = ?, party_gstin = ?, taxable_paise = ?, gst_paise = ?, total_paise = ?, note = ? WHERE id = ?`,
    d.period, d.kind, d.party, d.channel_id, d.bill_no, d.bill_date, d.party_gstin, d.taxable_paise, d.gst_paise, d.total_paise, d.note, bill.id);
  b.audit("bill.edit", "bill", bill.id,
    { period: bill.period, kind: bill.kind, party: bill.party, bill_no: bill.bill_no, bill_date: bill.bill_date, taxable_paise: bill.taxable_paise, gst_paise: bill.gst_paise, total_paise: bill.total_paise }, d);
  await b.run();
  return c.json({ bill: await one(c.env.DB, `SELECT ${cols} ${fromJoin} WHERE b.id = ?`, bill.id) });
});

/** Remove a wrong upload. Not once the CA has checked it. The file stays in R2 for the record. */
r.delete("/:id", requireCap("bills_upload"), async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  const bill = await load(c.env.DB, p.id, c.req.param("id"));
  if (bill.checked_at) throw new HttpError(409, "the accountant has checked this bill; ask them to untick it first");
  const b = new Batch(c.env.DB, actor);
  b.add("UPDATE bills SET deleted_at = ?, deleted_by = ? WHERE id = ?", nowIso(), actor.id, bill.id);
  b.audit("bill.delete", "bill", bill.id, { period: bill.period, kind: bill.kind, party: bill.party, bill_no: bill.bill_no, file_name: bill.file_name }, null);
  await b.run();
  return c.json({ ok: true });
});

/** The CA (or the owner) ticks a bill as checked, with an optional note; or unticks it so it can be corrected. */
r.post("/:id/check", requireCap("bills_view"), async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  if (!canCheck(actor.role)) throw new HttpError(403, "only the accountant or the owner checks bills");
  const bill = await load(c.env.DB, p.id, c.req.param("id"));
  const x = await body<{ checked?: boolean; note?: string }>(c);
  const checked = x.checked !== false;
  const note = optStr(x.note, "note");
  if (note && note.length > 500) throw new HttpError(400, "note too long");
  const b = new Batch(c.env.DB, actor);
  if (checked) b.add("UPDATE bills SET checked_by = ?, checked_at = ?, ca_note = ? WHERE id = ?", actor.id, nowIso(), note, bill.id);
  else b.add("UPDATE bills SET checked_by = NULL, checked_at = NULL, ca_note = COALESCE(?, ca_note) WHERE id = ?", note, bill.id);
  b.audit(checked ? "bill.check" : "bill.uncheck", "bill", bill.id, { checked_at: bill.checked_at, ca_note: bill.ca_note }, { checked, note });
  await b.run();
  return c.json({ bill: await one(c.env.DB, `SELECT ${cols} ${fromJoin} WHERE b.id = ?`, bill.id) });
});

export default r;
