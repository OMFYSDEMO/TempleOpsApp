import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok, api, sql } from "./helpers";
import { commission, checkSlabs, type Slab } from "../src/domain/salary";

const L = 10_000_000; // Rs 1 lakh in paise
const SLABS: Slab[] = [{ upto_paise: 2 * L, bp: 800 }, { upto_paise: 3 * L, bp: 1000 }, { upto_paise: null, bp: 1200 }];

describe("Commission slabs (Rs 8,000 + 8% up to 2L, 10% 2-3L, 12% above 3L)", () => {
  it("whole: the slab reached sets the rate on all of the month's sales", () => {
    expect(commission(1.5 * L, SLABS, "whole").commission_paise).toBe(1_200_000);   // 8% of 1.5L = 12,000
    expect(commission(2 * L, SLABS, "whole").commission_paise).toBe(1_600_000);     // up to 2L inclusive: 8%
    expect(commission(2.5 * L, SLABS, "whole").commission_paise).toBe(2_500_000);   // 10% of 2.5L = 25,000
    expect(commission(3.5 * L, SLABS, "whole").commission_paise).toBe(4_200_000);   // 12% of 3.5L = 42,000
    expect(commission(0, SLABS, "whole").commission_paise).toBe(0);
  });
  it("tiered: each rate applies only to the band it covers", () => {
    // 8% of 2L + 10% of 1L + 12% of 0.5L = 16,000 + 10,000 + 6,000
    const c = commission(3.5 * L, SLABS, "tiered");
    expect(c.commission_paise).toBe(3_200_000);
    expect(c.lines.map((l) => l.on_paise)).toEqual([2 * L, 1 * L, 0.5 * L]);
    expect(commission(1.5 * L, SLABS, "tiered").commission_paise).toBe(1_200_000);
  });
  it("slabs must rise and end open-ended", () => {
    expect(checkSlabs(SLABS)).toBeNull();
    expect(checkSlabs([{ upto_paise: 3 * L, bp: 800 }, { upto_paise: 2 * L, bp: 1000 }, { upto_paise: null, bp: 1200 }])).toMatch(/above/);
    expect(checkSlabs([{ upto_paise: 2 * L, bp: 800 }])).toMatch(/no upper limit/);
  });
});

describe("Sales salary", () => {
  beforeAll(seed);
  const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() + 5.5 * 3_600_000 - 86_400_000).toISOString().slice(0, 10);
  const period = today.slice(0, 7);
  /** A direct stay from yesterday to today, checked in and out, with `paidShare` of the bill collected. */
  const stay = async (name: string, phone: string, room: string, paidShare: number) => {
    const b = await ok("shaji", "POST", "/api/bookings", { guest_name: name, guest_phone: phone, channel_code: "direct", check_in: yesterday, check_out: today, rooms: [{ room_id: room, nightly_rate_paise: 600000 }] });
    if (b.booking.status === "provisional") { const [a] = await sql("SELECT id FROM approvals WHERE ref_id = ? AND kind = 'booking'", b.booking.id); await ok("shaji", "POST", `/api/approvals/${a.id}/approve`, {}); }
    const [bk] = await sql("SELECT gross_paise, room_total_paise FROM bookings WHERE id = ?", b.booking.id);
    if (paidShare > 0) await ok("sindhu", "POST", "/api/payments", { booking_id: b.booking.id, method: "cash", amount_paise: Math.round(bk.gross_paise * paidShare) });
    await ok("sindhu", "POST", `/api/bookings/${b.booking.id}/check-in`, {});
    await ok("sindhu", "POST", `/api/bookings/${b.booking.id}/check-out`, {});
    return { id: b.booking.id as string, gross: bk.gross_paise as number, room: bk.room_total_paise as number };
  };

  it("commission is on direct stays completed in the month, only on the money collected; a booking not yet stayed earns nothing", async () => {
    const [prachi] = await sql("SELECT id FROM users WHERE email = 'bookings@meadowsvarkala.com'");
    const paid = await stay("Paid Guest", "9600000001", "loc_r1", 1);
    const half = await stay("Half Guest", "9600000002", "loc_r2", 0.5);
    await sql("UPDATE bookings SET salesperson_id = ? WHERE id = ?", prachi.id, paid.id);
    await sql("UPDATE bookings SET salesperson_id = NULL WHERE id = ?", half.id);
    // A reservation for a later stay, paid in full, is not a sale this month.
    const later = await ok("prachi", "POST", "/api/bookings", { guest_name: "Future Guest", guest_phone: "9600000003", channel_code: "direct", check_in: "2027-08-01", check_out: "2027-08-02", rooms: [{ room_id: "loc_r1", nightly_rate_paise: 600000 }] });
    await ok("prachi", "POST", "/api/payments", { booking_id: later.booking.id, method: "upi", amount_paise: 100000, reference: "UPI-SAL" });

    const s = await ok("shaji", "GET", `/api/salary?period=${period}`);
    const p = s.staff.find((x: any) => x.name === "Prachi");
    expect(p.stays.map((x: any) => x.id)).toEqual([paid.id]);
    expect(p.sales_paise).toBe(paid.room);
    expect(p.commission_paise).toBe(Math.round(paid.room * 0.08));
    expect(p.total_paise).toBe(800_000 + Math.round(paid.room * 0.08));
    const h = s.unassigned.find((x: any) => x.id === half.id);
    expect(h.collected_paise).toBe(Math.round(half.gross * 0.5));
    expect(h.due_paise).toBe(half.gross - Math.round(half.gross * 0.5));
    expect(h.commission_base_paise).toBe(Math.round((half.room * h.collected_paise) / half.gross));

    // A salesperson sees only their own pay and cannot credit stays; the front desk sees none.
    const own = await ok("prachi", "GET", `/api/salary?period=${period}`);
    expect(own.staff.map((x: any) => x.name)).toEqual(["Prachi"]);
    expect(own.unassigned).toEqual([]);
    expect((await api("prachi", "POST", "/api/salary/credit", { booking_id: half.id, salesperson_id: prachi.id })).status).toBe(403);
    expect((await api("sindhu", "GET", `/api/salary?period=${period}`)).status).toBe(403);
    // The owner leaves a stay out (paid in an earlier month): it counts for no one and is not on the uncredited list.
    await ok("shaji", "POST", "/api/salary/credit", { booking_id: half.id, leave_out: "paid in November's commission" });
    const lo = await ok("shaji", "GET", `/api/salary?period=${period}`);
    expect(lo.left_out.map((x: any) => x.id)).toContain(half.id);
    expect(lo.unassigned.map((x: any) => x.id)).not.toContain(half.id);
    expect(lo.staff.flatMap((st: any) => st.stays.map((x: any) => x.id))).not.toContain(half.id);
    expect((await api("trupti", "POST", "/api/salary/credit", { booking_id: half.id, leave_out: null })).status).toBe(403);
    await ok("shaji", "POST", "/api/salary/credit", { booking_id: half.id, leave_out: null });
    expect((await ok("shaji", "GET", `/api/salary?period=${period}`)).left_out).toEqual([]);
    // The branded statement: the owner and the revenue desk can print anyone's; a salesperson only their own.
    const st = await api("shaji", "GET", `/api/salary/statement?period=${period}&user_id=${prachi.id}`);
    expect(st.status).toBe(200); expect(st.json.raw).toMatch(/Sales Commission Statement/); expect(st.json.raw).toMatch(/Prachi/);
    expect((await api("trupti", "GET", `/api/salary/statement?period=${period}&user_id=${prachi.id}`)).status).toBe(200);
    expect((await api("prachi", "GET", `/api/salary/statement?period=${period}`)).status).toBe(200);
    expect((await api("prachi", "GET", `/api/salary/statement?period=${period}&user_id=usr_shaji`)).status).toBe(403);
    expect((await api("sindhu", "GET", `/api/salary/statement?period=${period}&user_id=${prachi.id}`)).status).toBe(403);
    // The revenue desk sees every salesperson's pay, and changes nothing.
    const rev = await ok("trupti", "GET", `/api/salary?period=${period}`);
    expect(rev.staff.map((x: any) => x.name)).toContain("Prachi");
    expect((await api("trupti", "POST", "/api/salary/credit", { booking_id: half.id, salesperson_id: prachi.id })).status).toBe(403);
    expect((await api("trupti", "PUT", "/api/salary/plan", { base_paise: 1, mode: "whole", slabs: [{ upto_paise: null, bp: 100 }] })).status).toBe(403);

    // Credited, the half-paid stay counts only for what was collected.
    await ok("shaji", "POST", "/api/salary/credit", { booking_id: half.id, salesperson_id: prachi.id });
    const after = (await ok("shaji", "GET", `/api/salary?period=${period}`)).staff.find((x: any) => x.name === "Prachi");
    expect(after.sales_paise).toBe(paid.room + h.commission_base_paise);
    expect(after.due_paise).toBe(h.due_paise);
  });

  it("the owner sets the plan and a salesperson's own base; the CA reads it", async () => {
    expect((await api("shaji", "PUT", "/api/salary/plan", { base_paise: 800000, mode: "whole", slabs: [{ upto_paise: 100, bp: 800 }, { upto_paise: 50, bp: 900 }, { upto_paise: null, bp: 1000 }] })).status).toBe(400);
    await ok("shaji", "PUT", "/api/salary/plan", { base_paise: 900000, mode: "tiered", slabs: [{ upto_paise: 2 * L, bp: 800 }, { upto_paise: 3 * L, bp: 1000 }, { upto_paise: null, bp: 1200 }] });
    const s = await ok("ca", "GET", `/api/salary?period=${period}`);
    expect(s.plan).toMatchObject({ base_paise: 900000, mode: "tiered" });
    const prachi = s.staff.find((x: any) => x.name === "Prachi");
    await ok("shaji", "PUT", `/api/salary/base/${prachi.user_id}`, { base_paise: 1000000 });
    expect((await ok("shaji", "GET", `/api/salary?period=${period}`)).staff.find((x: any) => x.name === "Prachi").base_paise).toBe(1000000);
    expect((await api("ca", "PUT", "/api/salary/plan", { base_paise: 1, mode: "whole", slabs: [{ upto_paise: null, bp: 100 }] })).status).toBe(403);
  });
});
