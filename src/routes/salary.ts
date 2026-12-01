import { newRouter, requireCap, body, str, int, oneOf } from "../app";
import { Batch, HttpError, all, one, assertPeriodOpen } from "../db";
import { todayIn, periodRange } from "../domain/dates";
import { commission, checkSlabs, type Slab, type SlabMode } from "../domain/salary";
import type { Actor } from "../auth";

/**
 * Sales salary: base + commission on direct sales in slabs. Direct sales are the room charge before GST of stays the
 * guest pays us directly (direct, referral) credited to that salesperson; complimentary stays, cancellations and
 * no-shows earn nothing. Two figures each month: booked (reservations made in the month) and completed (stays checked
 * out in the month); the plan says which one commission is paid on. The owner and the CA see everyone; a salesperson
 * sees their own.
 */
const r = newRouter();
r.use("*", requireCap("salary"));

export type Basis = "booked" | "completed";
const DEFAULT_PLAN = { base_paise: 800_000, mode: "whole" as SlabMode, basis: "booked" as Basis, slabs: [{ upto_paise: 20_000_000, bp: 800 }, { upto_paise: 30_000_000, bp: 1000 }, { upto_paise: null, bp: 1200 }] as Slab[] };
const seesAll = (a: Actor) => a.role === "owner" || a.role === "accountant";

async function plan(db: D1Database, propertyId: string) {
  const row = await one<any>(db, "SELECT base_paise, mode, basis, slabs_json, updated_at FROM salary_plans WHERE property_id = ?", propertyId);
  return row ? { base_paise: row.base_paise as number, mode: row.mode as SlabMode, basis: row.basis as Basis, slabs: JSON.parse(row.slabs_json) as Slab[], updated_at: row.updated_at as string } : { ...DEFAULT_PLAN, updated_at: null };
}

const DIRECT = `SELECT b.id, g.name AS guest_name, b.check_in, b.check_out, b.status, b.created_at, b.room_total_paise, ch.name AS channel_name, b.salesperson_id
   FROM bookings b JOIN guests g ON g.id = b.guest_id JOIN channels ch ON ch.id = b.channel_id
  WHERE b.property_id = ? AND b.complimentary = 0 AND ch.collection_type = 'direct'`;
// Booked: made in the month (property time, India), still live. Completed: checked out with the stay counted in the month.
const BOOKED = `${DIRECT} AND b.status NOT IN ('cancelled','no_show') AND substr(datetime(b.created_at, '+330 minutes'), 1, 7) = ?`;
const COMPLETED = `${DIRECT} AND b.status = 'checked_out' AND b.books_date BETWEEN ? AND ?`;

r.get("/", async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  const period = c.req.query("period") ?? todayIn(p.timezone).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(period)) throw new HttpError(400, "period must be YYYY-MM");
  const { from, to } = periodRange(period);
  const pl = await plan(c.env.DB, p.id);
  const booked = await all<any>(c.env.DB, `${BOOKED} ORDER BY b.created_at`, p.id, period);
  const completed = await all<any>(c.env.DB, `${COMPLETED} ORDER BY b.books_date`, p.id, from, to);
  const people = await all<any>(c.env.DB, `SELECT id, name, base_salary_paise FROM users WHERE property_id = ? AND role = 'sales'
     AND (active = 1 OR id IN (${[...booked, ...completed].map(() => "?").join(",") || "NULL"})) ORDER BY name`, p.id, ...[...booked, ...completed].map((s) => s.salesperson_id ?? ""));
  const sum = (xs: any[]) => xs.reduce((a, s) => a + s.room_total_paise, 0);
  const staff = people.filter((u) => seesAll(actor) || u.id === actor.id).map((u) => {
    const b = booked.filter((s) => s.salesperson_id === u.id), d = completed.filter((s) => s.salesperson_id === u.id);
    const bookedPaise = sum(b), completedPaise = sum(d);
    const sales = pl.basis === "booked" ? bookedPaise : completedPaise;
    const base = u.base_salary_paise ?? pl.base_paise;
    const com = commission(sales, pl.slabs, pl.mode);
    return { user_id: u.id, name: u.name, base_paise: base, own_base: u.base_salary_paise != null, booked_paise: bookedPaise, completed_paise: completedPaise, sales_paise: sales, booked: b, completed: d, ...com, total_paise: base + com.commission_paise };
  });
  // Direct stays nobody is credited with (website bookings, older entries): the owner assigns them or leaves them out.
  const basisRows = pl.basis === "booked" ? booked : completed;
  const unassigned = seesAll(actor) ? basisRows.filter((s) => !s.salesperson_id) : [];
  const others = seesAll(actor) ? basisRows.filter((s) => s.salesperson_id && !people.some((u) => u.id === s.salesperson_id)) : [];
  const salespeople = seesAll(actor) ? people.map((u) => ({ id: u.id, name: u.name })) : [];
  return c.json({ period, plan: pl, staff, unassigned, credited_to_others_paise: sum(others),
    totals: seesAll(actor) ? { booked_paise: sum(booked), completed_paise: sum(completed) } : null, salespeople });
});

/** The owner sets the base and the slabs. */
r.put("/plan", async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  if (actor.role !== "owner") throw new HttpError(403, "the owner sets salaries");
  const x = await body<any>(c);
  const base = int(x.base_paise, "base_paise", { min: 0 });
  const mode = oneOf(x.mode, "mode", ["whole", "tiered"] as const);
  const basis = oneOf(x.basis, "basis", ["booked", "completed"] as const);
  const slabs: Slab[] = Array.isArray(x.slabs) ? x.slabs.map((s: any) => ({ upto_paise: s.upto_paise === null || s.upto_paise === undefined || s.upto_paise === "" ? null : Number(s.upto_paise), bp: Number(s.bp) })) : [];
  const bad = checkSlabs(slabs); if (bad) throw new HttpError(400, bad);
  const before = await plan(c.env.DB, p.id);
  const b = new Batch(c.env.DB, actor);
  b.add(`INSERT INTO salary_plans (property_id, base_paise, mode, basis, slabs_json, updated_by, updated_at) VALUES (?,?,?,?,?,?,datetime('now'))
         ON CONFLICT(property_id) DO UPDATE SET base_paise = excluded.base_paise, mode = excluded.mode, basis = excluded.basis, slabs_json = excluded.slabs_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    p.id, base, mode, basis, JSON.stringify(slabs), actor.id);
  b.audit("salary.plan", "salary_plan", p.id, { base_paise: before.base_paise, mode: before.mode, basis: before.basis, slabs: before.slabs }, { base_paise: base, mode, basis, slabs });
  await b.run();
  return c.json({ ok: true });
});

/** A salesperson's own base, or null to go back to the plan's. */
r.put("/base/:userId", async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  if (actor.role !== "owner") throw new HttpError(403, "the owner sets salaries");
  const u = await one<any>(c.env.DB, "SELECT id, base_salary_paise FROM users WHERE id = ? AND property_id = ? AND role = 'sales'", c.req.param("userId"), p.id);
  if (!u) throw new HttpError(404, "salesperson not found");
  const x = await body<any>(c);
  const base = x.base_paise === null ? null : int(x.base_paise, "base_paise", { min: 0 });
  const b = new Batch(c.env.DB, actor);
  b.add("UPDATE users SET base_salary_paise = ? WHERE id = ?", base, u.id);
  b.audit("salary.base", "user", u.id, { base_salary_paise: u.base_salary_paise }, { base_salary_paise: base });
  await b.run();
  return c.json({ ok: true });
});

/** Credit a direct stay to a salesperson (or to nobody), so it counts toward their commission. */
r.post("/credit", async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  if (actor.role !== "owner") throw new HttpError(403, "the owner decides who is credited");
  const x = await body<any>(c);
  const bk = await one<any>(c.env.DB, "SELECT id, salesperson_id, books_date FROM bookings WHERE id = ? AND property_id = ?", str(x.booking_id, "booking_id"), p.id);
  if (!bk) throw new HttpError(404, "booking not found");
  await assertPeriodOpen(c.env.DB, p.id, bk.books_date); // a stay in a locked month keeps its credit
  const to = x.salesperson_id === null ? null : str(x.salesperson_id, "salesperson_id");
  if (to && !(await one(c.env.DB, "SELECT id FROM users WHERE id = ? AND property_id = ? AND role = 'sales'", to, p.id))) throw new HttpError(400, "not a salesperson");
  const b = new Batch(c.env.DB, actor);
  b.add("UPDATE bookings SET salesperson_id = ?, updated_at = datetime('now') WHERE id = ?", to, bk.id);
  b.audit("booking.credit_salesperson", "booking", bk.id, { salesperson_id: bk.salesperson_id }, { salesperson_id: to });
  await b.run();
  return c.json({ ok: true });
});

export default r;
