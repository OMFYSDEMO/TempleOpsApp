import { newRouter, requireCap, body, str, int, oneOf } from "../app";
import { Batch, HttpError, all, one, assertPeriodOpen } from "../db";
import { todayIn, periodRange } from "../domain/dates";
import { commission, checkSlabs, type Slab, type SlabMode } from "../domain/salary";
import type { Actor } from "../auth";
import type { PropertyRow } from "../db";
import { statementHtml } from "../services/commissionStatement";

/**
 * Sales salary: base + commission in slabs on the month's direct sales. A sale counts when the stay is completed and
 * the money is collected: direct stays (direct, referral) checked out in the month, credited to the salesperson, and
 * only as far as the guest has paid. The commission base is the room charge before GST on the part collected; a stay
 * paid in part counts in proportion, and the rest counts in no month until it is collected and the month recalculated.
 * Complimentary stays, OTA bookings, cancellations and no-shows earn nothing. The owner and the CA see everyone;
 * a salesperson sees their own.
 */
const r = newRouter();
r.use("*", requireCap("salary"));

const DEFAULT_PLAN = { base_paise: 800_000, mode: "whole" as SlabMode, slabs: [{ upto_paise: 20_000_000, bp: 800 }, { upto_paise: 30_000_000, bp: 1000 }, { upto_paise: null, bp: 1200 }] as Slab[] };
const seesAll = (a: Actor) => a.role === "owner" || a.role === "accountant" || a.role === "revenue";

async function plan(db: D1Database, propertyId: string) {
  const row = await one<any>(db, "SELECT base_paise, mode, slabs_json, updated_at FROM salary_plans WHERE property_id = ?", propertyId);
  return row ? { base_paise: row.base_paise as number, mode: row.mode as SlabMode, slabs: JSON.parse(row.slabs_json) as Slab[], updated_at: row.updated_at as string } : { ...DEFAULT_PLAN, updated_at: null };
}

const COMPLETED = `SELECT b.id, g.name AS guest_name, b.check_in, b.check_out, b.room_total_paise, b.gross_paise, ch.name AS channel_name, b.salesperson_id, b.commission_left_out,
     (SELECT COALESCE(SUM(CASE WHEN kind = 'refund' THEN -amount_paise ELSE amount_paise END), 0) FROM payments WHERE booking_id = b.id AND status != 'void') AS paid_paise
   FROM bookings b JOIN guests g ON g.id = b.guest_id JOIN channels ch ON ch.id = b.channel_id
  WHERE b.property_id = ? AND b.complimentary = 0 AND ch.collection_type = 'direct' AND b.status = 'checked_out' AND b.books_date BETWEEN ? AND ?
  ORDER BY b.check_out`;

/** One completed stay: what was collected, what is still due, and the room charge before GST that earns commission. */
function stayLine(x: any) {
  const collected = Math.min(Math.max(x.paid_paise, 0), x.gross_paise);
  const earns = x.gross_paise > 0 ? Math.round((x.room_total_paise * collected) / x.gross_paise) : 0;
  return { id: x.id, guest_name: x.guest_name, channel_name: x.channel_name, check_in: x.check_in, check_out: x.check_out, salesperson_id: x.salesperson_id, left_out: x.commission_left_out ?? null,
    bill_paise: x.gross_paise, room_paise: x.room_total_paise, collected_paise: collected, due_paise: x.gross_paise - collected, commission_base_paise: earns };
}

async function month(db: D1Database, p: PropertyRow, actor: Actor, period: string) {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new HttpError(400, "period must be YYYY-MM");
  const { from, to } = periodRange(period);
  const pl = await plan(db, p.id);
  const all_ = (await all<any>(db, COMPLETED, p.id, from, to)).map(stayLine);
  // Left out by the owner (paid in an earlier month's commission, a website booking): listed, never counted.
  const leftOut = seesAll(actor) ? all_.filter((s) => s.left_out) : [];
  const stays = all_.filter((s) => !s.left_out);
  const ids = [...new Set(stays.map((s) => s.salesperson_id).filter(Boolean))];
  const people = await all<any>(db, `SELECT id, name, base_salary_paise FROM users WHERE property_id = ? AND role = 'sales' AND (active = 1 OR id IN (${ids.map(() => "?").join(",") || "NULL"})) ORDER BY name`, p.id, ...ids);
  const sum = (xs: any[], k: string) => xs.reduce((a, s) => a + s[k], 0);
  const staff = people.filter((u) => seesAll(actor) || u.id === actor.id).map((u) => {
    const mine = stays.filter((s) => s.salesperson_id === u.id);
    const sales = sum(mine, "commission_base_paise");
    const base = u.base_salary_paise ?? pl.base_paise;
    const com = commission(sales, pl.slabs, pl.mode);
    return { user_id: u.id, name: u.name, base_paise: base, own_base: u.base_salary_paise != null, stays: mine,
      bill_paise: sum(mine, "bill_paise"), collected_paise: sum(mine, "collected_paise"), due_paise: sum(mine, "due_paise"), sales_paise: sales,
      ...com, total_paise: base + com.commission_paise };
  });
  // Completed direct stays nobody is credited with (website bookings, older entries): the owner credits them or leaves them out.
  // A stay credited to someone who is not in sales (the owner, the revenue desk) earns no one commission: it is
  // listed with the uncredited ones, so the owner can give it to the salesperson who made the sale. Bookings AVOS made
  // itself from emails were credited to the owner this way until Jan 2027.
  const isSales = (id: string | null) => !!id && people.some((u) => u.id === id);
  const unassigned = seesAll(actor) ? stays.filter((s) => !isSales(s.salesperson_id)).map((s) => ({ ...s, credited_to: s.salesperson_id ? "not in sales" : null })) : [];
  const others: any[] = [];
  return ({ period, plan: pl, staff, unassigned, left_out: leftOut, credited_to_others_paise: sum(others, "commission_base_paise"),
    totals: seesAll(actor) ? { bill_paise: sum(stays, "bill_paise"), collected_paise: sum(stays, "collected_paise"), due_paise: sum(stays, "due_paise"), salaries_paise: sum(staff, "total_paise") } : null,
    salespeople: seesAll(actor) ? people.map((u) => ({ id: u.id, name: u.name })) : [] });
}

r.get("/", async (c) => {
  const p = c.get("property");
  return c.json(await month(c.env.DB, p, c.get("actor"), c.req.query("period") ?? todayIn(p.timezone).slice(0, 7)));
});

/** The branded commission statement for one salesperson and month: printable, or saved as a PDF from the browser. */
r.get("/statement", async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  const period = c.req.query("period") ?? todayIn(p.timezone).slice(0, 7);
  const userId = c.req.query("user_id") ?? actor.id;
  if (!seesAll(actor) && userId !== actor.id) throw new HttpError(403, "your own statement only");
  const d = await month(c.env.DB, p, actor, period);
  const s = d.staff.find((x: any) => x.user_id === userId);
  if (!s) throw new HttpError(404, "no salary for that person in that month");
  const prop = await one<any>(c.env.DB, "SELECT name, legal_name, address, gstin FROM properties WHERE id = ?", p.id);
  return c.html(statementHtml({ property: prop, period, plan: d.plan, s, today: todayIn(p.timezone) }));
});

/** The owner sets the base and the slabs. */
r.put("/plan", async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  if (actor.role !== "owner") throw new HttpError(403, "the owner sets salaries");
  const x = await body<any>(c);
  const base = int(x.base_paise, "base_paise", { min: 0 });
  const mode = oneOf(x.mode, "mode", ["whole", "tiered"] as const);
  const slabs: Slab[] = Array.isArray(x.slabs) ? x.slabs.map((s: any) => ({ upto_paise: s.upto_paise === null || s.upto_paise === undefined || s.upto_paise === "" ? null : Number(s.upto_paise), bp: Number(s.bp) })) : [];
  const bad = checkSlabs(slabs); if (bad) throw new HttpError(400, bad);
  const before = await plan(c.env.DB, p.id);
  const b = new Batch(c.env.DB, actor);
  b.add(`INSERT INTO salary_plans (property_id, base_paise, mode, slabs_json, updated_by, updated_at) VALUES (?,?,?,?,?,datetime('now'))
         ON CONFLICT(property_id) DO UPDATE SET base_paise = excluded.base_paise, mode = excluded.mode, slabs_json = excluded.slabs_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    p.id, base, mode, JSON.stringify(slabs), actor.id);
  b.audit("salary.plan", "salary_plan", p.id, { base_paise: before.base_paise, mode: before.mode, slabs: before.slabs }, { base_paise: base, mode, slabs });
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
  // Leave out of commission: nobody is credited, and the reason keeps it off the uncredited list.
  if (x.leave_out !== undefined) {
    const why = x.leave_out === null ? null : str(x.leave_out, "leave_out").trim().slice(0, 200) || null;
    const b = new Batch(c.env.DB, actor);
    b.add("UPDATE bookings SET commission_left_out = ?, salesperson_id = CASE WHEN ? IS NULL THEN salesperson_id ELSE NULL END, updated_at = datetime('now') WHERE id = ?", why, why, bk.id);
    b.audit("booking.commission_left_out", "booking", bk.id, { salesperson_id: bk.salesperson_id }, { left_out: why, salesperson_id: why ? null : bk.salesperson_id });
    await b.run();
    return c.json({ ok: true });
  }
  const to = x.salesperson_id === null ? null : str(x.salesperson_id, "salesperson_id");
  if (to && !(await one(c.env.DB, "SELECT id FROM users WHERE id = ? AND property_id = ? AND role = 'sales'", to, p.id))) throw new HttpError(400, "not a salesperson");
  const b = new Batch(c.env.DB, actor);
  b.add("UPDATE bookings SET salesperson_id = ?, commission_left_out = NULL, updated_at = datetime('now') WHERE id = ?", to, bk.id);
  b.audit("booking.credit_salesperson", "booking", bk.id, { salesperson_id: bk.salesperson_id }, { salesperson_id: to });
  await b.run();
  return c.json({ ok: true });
});

export default r;
