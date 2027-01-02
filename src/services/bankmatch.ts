import { Batch, all, one, id, type PropertyRow } from "../db";
import { addDays, nowIso } from "../domain/dates";
import { proposeMatch } from "../domain/recon";
import { candidatesFor } from "../routes/recon";
import { notifyRole } from "./notify";
import type { Actor } from "../auth";

/**
 * Bank lines that match themselves (owner, Jan 2027: money moved in the bank app and AVOS never heard of it).
 *
 * Runs on every bank alert and again every few minutes for lines still open, because the entry often comes after the
 * alert (salaries recorded the same afternoon, a payment typed in the next day). Safe by construction:
 *  - it only closes a line when exactly one record fits: the bank reference, or the one entry of that exact amount
 *    within a week;
 *  - a credit equal to the balance due on exactly one stay is recorded as that guest's payment, once the line has
 *    waited 2 hours (the desk records most UPI itself; the line matches that entry instead);
 *  - a debit to a payee AVOS has paid before, for the same amount as an expense it matched before, is recorded as
 *    that expense again, but only after the line has waited 12 hours, so the person who paid can record it first;
 *  - anything less certain stays open, with what it could be written on the line;
 *  - whatever it records itself is marked auto; Unmatch on Smart Reconcile voids it again.
 */

const AUTO_EXPENSE_WAIT_HOURS = 12;
/** The desk usually records a guest's UPI itself within minutes; give it that long before AVOS records the payment. */
const AUTO_PAYMENT_WAIT_HOURS = 2;
const hoursSince = (ts: string, now: string) => (Date.parse(now) - Date.parse(ts.includes("T") ? ts : ts.replace(" ", "T") + "Z")) / 3_600_000;
const WINDOW_DAYS = 7;

/** "NEFT SINDHU RAJ K IDFB7001M9699670" → "SINDHU RAJ K": the payee, without the rail and the reference. */
export function payeeKey(description: string): string | null {
  const words = description.toUpperCase().replace(/[^A-Z0-9 .&]/g, " ").split(/\s+/).filter(Boolean);
  const rails = new Set(["NEFT", "IMPS", "RTGS", "UPI", "ACH", "NACH", "MMT", "INB", "TRF", "TO", "BY", "CR", "DR"]);
  const kept = words.filter((w) => !rails.has(w) && !/\d/.test(w));
  const key = kept.join(" ").trim();
  if (!key || /^(CREDIT|DEBIT) ALERT$/.test(key)) return null;
  return key.length >= 3 ? key : null;
}

const rupees = (p: number) => `₹${(Math.abs(p) / 100).toLocaleString("en-IN")}`;

type Line = { id: string; account_id: string; on_date: string; description: string; amount_paise: number; reference: string | null; status: string; match_kind: string | null; match_id: string | null; match_json: string | null; created_at: string; reason: string | null };
export type AutoOutcome = "matched" | "paid" | "expense" | "proposed" | "hint" | "none";

async function periodLocked(db: D1Database, propertyId: string, date: string) {
  return !!(await one(db, "SELECT 1 FROM period_locks WHERE property_id = ? AND period = ? AND status IN ('locked','filed')", propertyId, date.slice(0, 7)));
}

/** Try to close one open line. Writes nothing unless the answer is certain; returns what it did. */
export async function autoMatchLine(db: D1Database, p: PropertyRow, actor: Actor, line: Line, now = nowIso()): Promise<AutoOutcome> {
  if (line.status === "matched" || line.status === "carried") return "none";
  const prior = line.match_json ? JSON.parse(line.match_json) : null;
  if (prior?.manual) return "none"; // a person chose this pairing: leave it for them to accept
  if (await periodLocked(db, p.id, line.on_date)) return "none";
  const cands = await candidatesFor(db, p.id, line.account_id, addDays(line.on_date, -WINDOW_DAYS), addDays(line.on_date, WINDOW_DAYS));
  // Records another line is matched to, or that a person paired by hand, are not offered twice. A guessed proposal
  // on another line does not hold its record: two payouts once crossed (each line proposed the other's payout, so
  // neither could take its own, reference and all).
  const taken = new Set((await all<{ k: string }>(db, "SELECT match_kind || ':' || match_id AS k FROM bank_statement_lines WHERE property_id = ? AND id != ? AND match_id IS NOT NULL AND (status = 'matched' OR (status = 'proposed' AND json_extract(match_json, '$.manual') = 1))", p.id, line.id)).map((r) => r.k));
  const free = cands.filter((c) => !taken.has(`${c.kind}:${c.id}`));
  const proposal = proposeMatch({ on_date: line.on_date, description: line.description, amount_paise: line.amount_paise, reference: line.reference, line_hash: "" }, free, { feeBp: p.recon_fee_tolerance_bp, subsetBp: p.recon_subset_tolerance_bp });
  const b = new Batch(db, actor);
  if (proposal) {
    const exact = free.filter((c) => c.amount_paise === line.amount_paise && Math.sign(c.amount_paise) === Math.sign(line.amount_paise));
    const certain = proposal.tier === 1 || (proposal.tier === 2 && exact.length === 1);
    const json = JSON.stringify({ label: proposal.label, ...proposal.detail, via: certain ? "auto-matched" : "auto-proposed" });
    if (certain) {
      if (proposal.kind === "payment") b.add("UPDATE payments SET status = 'matched' WHERE id = ? AND status IN ('recorded','confirmed')", proposal.id);
      if (proposal.kind === "settlement") b.add("UPDATE settlements SET received_paise = ?, variance_paise = ? - expected_paise WHERE id = ? AND status = 'settled' AND received_paise IS NULL", line.amount_paise, line.amount_paise, proposal.id);
      b.add("UPDATE bank_statement_lines SET status = 'unmatched', tier = NULL, match_kind = NULL, match_id = NULL, match_json = NULL WHERE property_id = ? AND id != ? AND status = 'proposed' AND match_kind = ? AND match_id = ?", p.id, line.id, proposal.kind, proposal.id);
      b.add("UPDATE bank_statement_lines SET status = 'matched', tier = ?, match_kind = ?, match_id = ?, match_json = ?, reason = NULL, matched_by = ?, matched_at = ? WHERE id = ? AND status IN ('unmatched','proposed')",
        proposal.tier, proposal.kind, proposal.id, json, actor.id, now, line.id);
      b.audit("recon.auto_match", "bank_line", line.id, { status: line.status }, { status: "matched", tier: proposal.tier, kind: proposal.kind, id: proposal.id });
      await b.run();
      return "matched";
    }
    if (line.status === "proposed" && line.match_kind === proposal.kind && line.match_id === proposal.id) return "none";
    b.add("UPDATE bank_statement_lines SET status = 'proposed', tier = ?, match_kind = ?, match_id = ?, match_json = ?, reason = NULL WHERE id = ?", proposal.tier, proposal.kind, proposal.id, json, line.id);
    await b.run();
    return "proposed";
  }
  // A proposal that no longer fits (its record was voided or taken): back to open.
  if (line.status === "proposed") b.add("UPDATE bank_statement_lines SET status = 'unmatched', tier = NULL, match_kind = NULL, match_id = NULL, match_json = NULL WHERE id = ?", line.id);

  if (line.amount_paise > 0) {
    const r = await creditToBooking(db, p, actor, line, b, now);
    if (r !== "none") return r;
  } else {
    const r = await debitFromMemory(db, p, actor, line, b, now);
    if (r !== "none") return r;
  }
  if (b.size) await b.run();
  return "none";
}

/** A credit equal to what exactly one guest still owes us is that guest's payment. */
async function creditToBooking(db: D1Database, p: PropertyRow, actor: Actor, line: Line, b: Batch, now: string): Promise<AutoOutcome> {
  const rows = await all<{ id: string; guest_id: string; name: string; check_in: string; gross_paise: number; paid: number }>(db, `
    SELECT b.id, b.guest_id, g.name, b.check_in, b.gross_paise,
      COALESCE((SELECT SUM(CASE WHEN kind='refund' THEN -amount_paise ELSE amount_paise END) FROM payments WHERE booking_id = b.id AND status != 'void'), 0) AS paid
    FROM bookings b JOIN guests g ON g.id = b.guest_id JOIN channels ch ON ch.id = b.channel_id
    WHERE b.property_id = ? AND ch.collection_type != 'channel_collect' AND b.status IN ('provisional','approved','checked_in','checked_out')
      AND b.check_in BETWEEN ? AND ?`, p.id, addDays(line.on_date, -60), addDays(line.on_date, 365));
  const fits = rows.filter((r) => r.gross_paise - r.paid === line.amount_paise);
  if (fits.length === 0) return "none";
  if (fits.length > 1) {
    const hint = `could be the balance of ${fits.slice(0, 4).map((f) => `${f.name} (${f.check_in})`).join(" or ")}: record the payment on the right booking`;
    if (line.reason !== hint) { b.add("UPDATE bank_statement_lines SET reason = ? WHERE id = ?", hint, line.id); await b.run(); }
    return "hint";
  }
  const f = fits[0];
  if (hoursSince(line.created_at, now) < AUTO_PAYMENT_WAIT_HOURS) {
    const hint = `the balance due on ${f.name} (${f.check_in}) is exactly this: AVOS records it as their payment in ${AUTO_PAYMENT_WAIT_HOURS} h unless the desk records it first`;
    if (line.reason !== hint) { b.add("UPDATE bank_statement_lines SET reason = ? WHERE id = ?", hint, line.id); await b.run(); }
    return "hint";
  }
  const pid = id("pay");
  const kind = f.paid === 0 && line.on_date < f.check_in ? "advance" : "balance";
  b.add(`INSERT INTO payments (id, property_id, booking_id, guest_id, kind, method, amount_paise, account_id, reference, received_on, status, recorded_by, idempotency_key)
         VALUES (?,?,?,?,?,'bank',?,?,?,?,'matched',?,?)`, pid, p.id, f.id, f.guest_id, kind, line.amount_paise, line.account_id, line.reference ?? line.description, line.on_date, actor.id, `bankline:${line.id}`);
  b.add("UPDATE bank_statement_lines SET status = 'matched', tier = 2, match_kind = 'payment', match_id = ?, match_json = ?, reason = NULL, matched_by = ?, matched_at = ? WHERE id = ?",
    pid, JSON.stringify({ label: `${kind} · ${f.name}`, via: "auto-recorded: the credit equals the balance due on this stay", auto_created: "payment" }), actor.id, now, line.id);
  b.audit("payment.auto_from_bank", "payment", pid, null, { booking_id: f.id, guest: f.name, amount_paise: line.amount_paise, kind, bank_line: line.id });
  const msg = `${rupees(line.amount_paise)} received in the bank on ${line.on_date}: recorded as ${f.name}'s ${kind} (the exact balance due). Paid in full now.`;
  await notifyRole(b, p.id, "sales", "bank_auto_payment", msg, { kind: "booking", id: f.id });
  await notifyRole(b, p.id, "revenue", "bank_auto_payment", msg, { kind: "booking", id: f.id });
  await b.run();
  return "paid";
}

/** A debit to a payee paid before, of the same amount as an expense matched before, is that expense again. */
async function debitFromMemory(db: D1Database, p: PropertyRow, actor: Actor, line: Line, b: Batch, now: string): Promise<AutoOutcome> {
  const key = payeeKey(line.description);
  if (!key) return "none";
  const past = (await all<any>(db, `SELECT l.description, l.amount_paise, l.on_date, l.match_kind, e.category, e.description AS e_desc, e.vendor_name, e.kind AS e_kind, ta.name AS to_name, t.to_account_id
      FROM bank_statement_lines l
      LEFT JOIN expenses e ON l.match_kind = 'expense' AND e.id = l.match_id AND e.voided_at IS NULL
      LEFT JOIN transfers t ON l.match_kind = 'transfer' AND t.id = l.match_id AND t.voided_at IS NULL
      LEFT JOIN money_accounts ta ON ta.id = t.to_account_id
      WHERE l.property_id = ? AND l.account_id = ? AND l.status = 'matched' AND l.amount_paise < 0 AND l.id != ? AND l.on_date >= ?
      ORDER BY l.on_date DESC LIMIT 400`, p.id, line.account_id, line.id, addDays(line.on_date, -120)))
    .filter((r) => payeeKey(r.description) === key && (r.category || r.to_name));
  if (!past.length) return "none";
  const same = past.find((r) => r.category && r.e_kind === "normal" && r.amount_paise === line.amount_paise);
  const waited = hoursSince(line.created_at, now);
  if (same && waited >= AUTO_EXPENSE_WAIT_HOURS) {
    const eid = id("exp");
    const desc = same.e_desc ?? same.vendor_name ?? key;
    b.add(`INSERT INTO expenses (id, property_id, kind, category, description, vendor_name, amount_paise, gst_rate_bp, gst_paise, paid_from_account_id, on_date, reference, recorded_by, idempotency_key)
           VALUES (?,?,'normal',?,?,?,?,0,0,?,?,?,?,?)`, eid, p.id, same.category, desc, same.vendor_name ?? null, -line.amount_paise, line.account_id, line.on_date, line.reference ?? line.description, actor.id, `bankline:${line.id}`);
    b.add("UPDATE bank_statement_lines SET status = 'matched', tier = 2, match_kind = 'expense', match_id = ?, match_json = ?, reason = NULL, matched_by = ?, matched_at = ? WHERE id = ?",
      eid, JSON.stringify({ label: `${same.category} · ${desc}`, via: `auto-recorded: ${key} was paid the same amount on ${same.on_date} as ${same.category}`, auto_created: "expense" }), actor.id, now, line.id);
    b.audit("expense.auto_from_bank", "expense", eid, null, { category: same.category, description: desc, amount_paise: -line.amount_paise, payee: key, like: same.on_date, bank_line: line.id });
    await notifyRole(b, p.id, "owner", "bank_auto_expense", `Recorded from the bank: ${same.category} · ${desc} ${rupees(line.amount_paise)} on ${line.on_date} (${key}, same as ${same.on_date}). Wrong? Unmatch it on Smart Reconcile.`, { kind: "bank_line", id: line.id });
    await b.run();
    return "expense";
  }
  const seen = new Map<string, any>();
  for (const r of past) { const k = r.category ? `${r.category}|${r.e_desc ?? ""}` : `to|${r.to_name}`; if (!seen.has(k)) seen.set(k, r); }
  const hint = `${key} was paid before as ${[...seen.values()].slice(0, 3).map((r) => r.category ? `${r.category} (${r.e_desc ?? r.vendor_name ?? ""} ${rupees(r.amount_paise)}, ${r.on_date})` : `a transfer to ${r.to_name} (${rupees(r.amount_paise)}, ${r.on_date})`).join("; ")}: record it, and it matches itself`;
  if (line.reason !== hint) { b.add("UPDATE bank_statement_lines SET reason = ? WHERE id = ?", hint, line.id); await b.run(); }
  return "hint";
}

/** Every open line of a property (cron and the Match now button). */
export async function autoMatchOpenLines(db: D1Database, p: PropertyRow, actor: Actor, now = nowIso()) {
  const lines = await all<Line>(db, "SELECT id, account_id, on_date, description, amount_paise, reference, status, match_kind, match_id, match_json, created_at, reason FROM bank_statement_lines WHERE property_id = ? AND status IN ('unmatched','proposed') AND on_date >= ? ORDER BY on_date, created_at", p.id, addDays(now.slice(0, 10), -90));
  const tally: Record<AutoOutcome, number> = { matched: 0, paid: 0, expense: 0, proposed: 0, hint: 0, none: 0 };
  for (const l of lines) {
    try { tally[await autoMatchLine(db, p, actor, l, now)]++; } catch (e) { console.error("bank auto-match failed", l.id, e); }
  }
  return tally;
}
