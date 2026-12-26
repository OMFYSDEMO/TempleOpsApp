import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok, api, sql } from "./helpers";

// A website reservation with rooms on different dates (Deluxe 1 night, then Premium 2 nights), nothing paid online.
const text = `The Meadows Varkala\nmeadowsvarkala@gmail.com\nBOOKING ID\n10609000001888880001\nConfirmed\nGUEST INFORMATION\nLinked Guest\nlinked@example.com\n+91 9811100002\nDear Linked Guest ,\nGreetings from The Meadows !\n\nThank you for booking with us.\n\n` +
  `Deluxe Private SitOut - MORNING BLISS\nCHECK-IN\n05\u200c Apr\u200c 2027\nETA 02\u200c:\u200c00\u200c PM\n→\t\nCHECK-OUT\n06\u200c Apr\u200c 2027\n12\u200c:\u200c00\u200c PM\nLinked Guest · 2 adults\n05 Apr, 2027\tINR 5,000.00\nTotal\tINR 5,000.00\n` +
  `Premium Lawn View - MORNING BLISS\nCHECK-IN\n06\u200c Apr\u200c 2027\nETA 02\u200c:\u200c00\u200c PM\n→\t\nCHECK-OUT\n08\u200c Apr\u200c 2027\n12\u200c:\u200c00\u200c PM\nLinked Guest · 2 adults\n06 Apr, 2027\tINR 5,000.00\n07 Apr, 2027\tINR 5,000.00\nTotal\tINR 10,000.00\n` +
  `ROOMS\nDeluxe Private SitOut\tINR 5,000.00\nPremium Lawn View\tINR 10,000.00\nSub Total\tINR 15,000.00\nTotal\tINR 15,000.00\nAmount Paid\tINR 0.00\nWe are excited to host you !`;

describe("One reservation booked as linked bookings", () => {
  let first = "", second = "";
  beforeAll(async () => {
    await seed();
    const ing = await ok("prachi", "POST", "/api/inbox/ingest", { from: "noreply@mybookingsite.io", subject: "(Confirmed) Linked Guest Reservation No:10609000001888880001-The Meadows Varkala", text });
    expect(ing.auto.what).toBe("booked");
    const parts = await sql("SELECT id FROM bookings WHERE external_ref LIKE '10609000001888880001%' ORDER BY length(external_ref), external_ref");
    expect(parts).toHaveLength(2);
    [first, second] = parts.map((x: any) => x.id);
  });

  it("each part shows the whole reservation: every room, its dates and what each owes", async () => {
    const d = await ok("prachi", "GET", `/api/bookings/${second}`);
    expect(d.linked).toHaveLength(2);
    expect(d.linked.map((x: any) => x.id)).toEqual([first, second]);
    expect(d.linked.reduce((s: number, x: any) => s + x.balance_paise, 0)).toBe(1500000);
    // A booking on its own carries no linked list.
    const solo = await ok("prachi", "POST", "/api/bookings", { guest_name: "Solo", guest_phone: "9411000301", channel_code: "direct", check_in: "2027-04-20", check_out: "2027-04-21", rooms: [{ room_id: "loc_r3", nightly_rate_paise: 600000 }] });
    expect((await ok("prachi", "GET", `/api/bookings/${solo.booking.id}`)).linked).toEqual([]);
  });

  it("one transfer recorded once is spread: this room's balance first, then the next room", async () => {
    // ₹8,000 recorded on the Premium part (owes ₹10,000): fits, stays there.
    const a = await ok("prachi", "POST", "/api/payments", { booking_id: second, method: "upi", amount_paise: 800000, reference: "UPI111111" });
    expect(a.split).toBeUndefined();
    // ₹7,000 more on the Premium part (owes ₹2,000): ₹2,000 there, ₹5,000 to the Deluxe part.
    const b = await ok("prachi", "POST", "/api/payments", { booking_id: second, method: "upi", amount_paise: 700000, reference: "UPI222222" });
    expect(b.split).toEqual([expect.objectContaining({ booking_id: second, amount_paise: 200000 }), expect.objectContaining({ booking_id: first, amount_paise: 500000 })]);
    expect(b.balance_paise).toBe(0);
    const pays = await sql("SELECT booking_id, amount_paise, reference FROM payments WHERE reference = 'UPI222222' AND status != 'void'");
    expect(pays).toHaveLength(2);
  });

  it("the same UPI or bank reference cannot be recorded twice, on this booking or any other", async () => {
    const again = await api("prachi", "POST", "/api/payments", { booking_id: first, method: "upi", amount_paise: 100, reference: " UPI111111 " });
    expect(again.status).toBe(409);
    expect(again.json.error).toMatch(/already recorded.*Linked Guest/);
    const other = await ok("prachi", "POST", "/api/bookings", { guest_name: "Other", guest_phone: "9411000302", channel_code: "direct", check_in: "2027-04-22", check_out: "2027-04-23", rooms: [{ room_id: "loc_r3", nightly_rate_paise: 600000 }] });
    expect((await api("prachi", "POST", "/api/payments", { booking_id: other.booking.id, method: "bank", amount_paise: 100, reference: "UPI222222" })).status).toBe(409);
    // Once voided, the reference is free again (the correction path).
    const [p1] = await sql("SELECT id FROM payments WHERE reference = 'UPI111111'");
    await ok("trupti", "POST", `/api/payments/${p1.id}/void`, { reason: "entered on the wrong stay" });
    await ok("prachi", "POST", "/api/payments", { booking_id: other.booking.id, method: "upi", amount_paise: 800000, reference: "UPI111111" });
  });
});
