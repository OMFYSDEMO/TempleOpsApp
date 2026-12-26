import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok, sql } from "./helpers";

// Booking.com's daily "arrivals today and tomorrow" email: every listed reservation must be a live booking in AVOS.
describe("Booking.com arrivals check", () => {
  beforeAll(seed);
  const mail = (rows: [string, string, string, string][]) => ({
    from: "noreply-email@booking.com",
    subject: "Reservations with today's or tomorrow's arrival date for The Meadows",
    html: `<html><body><table><tr><td>Booking.com</td><td>The Meadows</td></tr></table><p>Dear partner,</p>
      <p>Here is your daily summary of guest arrivals for The Meadows. It shows reservations with arrival dates of today and tomorrow.</p>
      <h2>Arriving today: 8 Dec 2027</h2><p>${rows.length} reservation</p>
      <table><tr><th>Reservation</th><th>Guest name</th><th>Arrival</th><th>Departure</th></tr>
      ${rows.map((r) => `<tr><td><a href="#">${r[0]}</a></td><td><b>${r[1]}</b></td><td>${r[2]}</td><td>${r[3]}</td></tr>`).join("")}
      </table><p>To view and manage all your reservations, go to your Booking.com extranet.</p></body></html>`,
  });

  it("reads the reservations and flags one that is not in AVOS; clears once it is booked", async () => {
    const ing = await ok("prachi", "POST", "/api/inbox/ingest", mail([["5327696770", "Lakshmi Tejas M A", "8 Dec 2027", "10 Dec 2027"]]));
    expect(ing.parsed).toMatchObject({ source: "bookingcom", kind: "arrivals_summary", confidence: "high" });
    expect(ing.parsed.data.arrivals).toEqual([{ ref: "5327696770", guest_name: "Lakshmi Tejas M A", check_in: "2027-12-08", check_out: "2027-12-10" }]);
    expect(ing.status).toBe("pending");
    expect(ing.auto.note).toMatch(/Lakshmi Tejas M A .*NOT in AVOS/);
    const work = JSON.stringify(await ok("prachi", "GET", "/api/work"));
    expect(work).toContain("Booking.com arrival not in AVOS");
    const [n] = await sql("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'ota_arrival_missing'");
    expect(n.n).toBeGreaterThan(0);

    // Added by hand: the next check (cron, or the same email again) finds it and files the card.
    await ok("shaji", "POST", "/api/bookings", { guest_name: "Lakshmi Tejas M A", guest_phone: "9800000099", channel_code: "booking_com", external_ref: "5327696770", check_in: "2027-12-08", check_out: "2027-12-10", rooms: [{ room_id: "loc_r3", nightly_rate_paise: 656250 }] });
    const { recheckWaiting } = await import("../src/routes/inbox");
    const { env } = await import("cloudflare:test");
    await recheckWaiting(env as any, "prop_meadows");
    const [row] = await sql("SELECT status, auto_note FROM inbox_items WHERE id = ?", ing.id);
    expect(row.status).toBe("approved");
    expect(row.auto_note).toMatch(/all 1 Booking.com arrival/);
  });

  it("files itself when every arrival is already in AVOS, and flags a booking cancelled in AVOS", async () => {
    const all = await ok("prachi", "POST", "/api/inbox/ingest", mail([["5327696770", "Lakshmi Tejas M A", "8 Dec 2027", "10 Dec 2027"]]));
    expect(all.status === "approved" || all.status === "duplicate").toBe(true);
    const b = await ok("shaji", "POST", "/api/bookings", { guest_name: "Gone Guest", guest_phone: "9800000098", channel_code: "booking_com", external_ref: "5300000001", check_in: "2027-12-09", check_out: "2027-12-10", rooms: [{ room_id: "loc_r1", nightly_rate_paise: 600000 }] });
    await ok("shaji", "POST", `/api/bookings/${b.booking.id}/cancel`, { reason: "test" });
    const ing = await ok("prachi", "POST", "/api/inbox/ingest", mail([["5300000001", "Gone Guest", "9 Dec 2027", "10 Dec 2027"]]));
    expect(ing.auto.note).toMatch(/cancelled in AVOS but Booking.com still expects the guest/);
  });

  it("reads the plain-text part, where the number is only in the reservation link and dates span lines", async () => {
    const { parseInboundEmail } = await import("../src/email/parsers");
    const text = "\n\n\nDear partner, \n \n Here is your daily summary of guest arrivals for The Meadows. It shows reservations with arrival dates of today and tomorrow.\n\n\n\nArriving today: 8 Dec 2026\n\n\n1 reservation\n\n\n\nReservation\n\nGuest name\n\nArrival\n\nDeparture\n\n\n\nhttps://admin.booking.com/hotel/hoteladmin/extranet_ng/manage/booking.html?res_id=5327696770&hotel_id=9685835&lang \n\nLakshmi Tejas M A\n\n8\nDec\n2026\n\n10\nDec\n2026\n\n\n\nTo view and manage all your reservations, https://admin.booking.com/hotel/hoteladmin/extranet_ng/manage/search_reservations.html?hotel_id=9685835&lang . \n \n Kind regards, \n The Booking.com team\n\nBooking.com\n\nOosterdokskade 163\n\n1011 DL Amsterdam\n\nThe Netherlands";
    const p = parseInboundEmail("bookings@meadowsvarkala.com", "Fwd: Reservations with today's or tomorrow's arrival date for The Meadows", undefined, text, new Date("2026-12-08T01:00:00Z"));
    expect(p).toMatchObject({ source: "bookingcom", kind: "arrivals_summary", confidence: "high" });
    expect(p.data.arrivals).toEqual([{ ref: "5327696770", guest_name: "Lakshmi Tejas M A", check_in: "2026-12-08", check_out: "2026-12-10" }]);
  });
});
