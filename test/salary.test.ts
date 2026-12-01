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
  const period = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7);

  it("shows booked and completed direct revenue, pays commission on the booked figure, and lets the owner credit unassigned stays", async () => {
    // Prachi books a direct stay this month (credited to her); the owner books one with nobody credited.
    const mine = await ok("prachi", "POST", "/api/bookings", { guest_name: "Salary Guest", guest_phone: "9600000001", channel_code: "direct", check_in: "2027-06-01", check_out: "2027-06-03", rooms: [{ room_id: "loc_r1", nightly_rate_paise: 600000 }] });
    const theirs = await ok("shaji", "POST", "/api/bookings", { guest_name: "Website Guest", guest_phone: "9600000002", channel_code: "direct", check_in: "2027-06-05", check_out: "2027-06-06", rooms: [{ room_id: "loc_r1", nightly_rate_paise: 600000 }] });
    await sql("UPDATE bookings SET salesperson_id = NULL WHERE id = ?", theirs.booking.id);
    const [{ room_total_paise: room }] = await sql("SELECT room_total_paise FROM bookings WHERE id = ?", mine.booking.id);

    const s = await ok("shaji", "GET", `/api/salary?period=${period}`);
    const prachi = s.staff.find((x: any) => x.name === "Prachi");
    expect(prachi.booked_paise).toBe(room);
    expect(prachi.sales_paise).toBe(room);
    expect(prachi.commission_paise).toBe(Math.round(room * 0.08));
    expect(prachi.total_paise).toBe(800_000 + Math.round(room * 0.08));
    expect(s.unassigned.map((x: any) => x.id)).toContain(theirs.booking.id);

    // A salesperson sees only their own pay and cannot change the plan or credit stays.
    const own = await ok("prachi", "GET", `/api/salary?period=${period}`);
    expect(own.staff.map((x: any) => x.name)).toEqual(["Prachi"]);
    expect(own.unassigned).toEqual([]);
    expect((await api("prachi", "POST", "/api/salary/credit", { booking_id: theirs.booking.id, salesperson_id: prachi.user_id })).status).toBe(403);
    expect((await api("sindhu", "GET", `/api/salary?period=${period}`)).status).toBe(403);

    await ok("shaji", "POST", "/api/salary/credit", { booking_id: theirs.booking.id, salesperson_id: prachi.user_id });
    const after = (await ok("shaji", "GET", `/api/salary?period=${period}`)).staff.find((x: any) => x.name === "Prachi");
    expect(after.booked.length).toBe(2);

    // Cancelling a booking takes it out of the month's sales.
    await ok("shaji", "POST", `/api/bookings/${theirs.booking.id}/cancel`, { reason: "test" });
    expect((await ok("shaji", "GET", `/api/salary?period=${period}`)).staff.find((x: any) => x.name === "Prachi").booked.length).toBe(1);
  });

  it("the owner sets the plan, the basis and a salesperson's own base; the CA reads it", async () => {
    expect((await api("shaji", "PUT", "/api/salary/plan", { base_paise: 800000, mode: "whole", basis: "booked", slabs: [{ upto_paise: 100, bp: 800 }, { upto_paise: 50, bp: 900 }, { upto_paise: null, bp: 1000 }] })).status).toBe(400);
    await ok("shaji", "PUT", "/api/salary/plan", { base_paise: 900000, mode: "tiered", basis: "completed", slabs: [{ upto_paise: 2 * L, bp: 800 }, { upto_paise: 3 * L, bp: 1000 }, { upto_paise: null, bp: 1200 }] });
    const s = await ok("ca", "GET", `/api/salary?period=${period}`);
    expect(s.plan).toMatchObject({ base_paise: 900000, mode: "tiered", basis: "completed" });
    const prachi = s.staff.find((x: any) => x.name === "Prachi");
    expect(prachi.sales_paise).toBe(prachi.completed_paise);
    await ok("shaji", "PUT", `/api/salary/base/${prachi.user_id}`, { base_paise: 1000000 });
    expect((await ok("shaji", "GET", `/api/salary?period=${period}`)).staff.find((x: any) => x.name === "Prachi").base_paise).toBe(1000000);
    expect((await api("ca", "PUT", "/api/salary/plan", { base_paise: 1, mode: "whole", basis: "booked", slabs: [{ upto_paise: null, bp: 100 }] })).status).toBe(403);
  });
});
