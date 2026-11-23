import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok, api, sql } from "./helpers";

/**
 * Audit, Nov 2026: a confirmed Goibibo booking was dismissed by one click; a Booking.com cancellation could not find a
 * migrated booking that had no reference; Expedia "modifications" were dismissed unread. AVOS now guards each of these.
 */
describe("Inbox: reservations and cancellations are never lost", () => {
  beforeAll(seed);
  const staah = (kind: "New Reservation" | "Cancelled Reservation" | "Modified Reservation", ref: string, ota: string, guest: string, room: string, ci: string, co: string, total: string, status = "Confirmed") => ({
    from: "noreply@staah.com", subject: `${kind} Booking.com for ${guest} Reservation No:${ota} (${ref}) - The Meadows Varkala`,
    text: `Reservation Confirmation\nChannel Name: Booking.com\nBookings Status: ${status}\nBooking Id#: ${ref} (${ota})\nGuest Details\nCONTACT NAME\n${guest}\nBooking Details\nROOM TYPE\n${room}\nNO OF ROOMS\n1\nCHECK-IN\n${ci}\nCHECK-OUT\n${co}\nNO OF NIGHTS\n2\nGUEST NAME\n${guest}\nADULTS\n2\nCHILDREN\n0\nAdditional Information:\nPayment Type: Channel Collect\nRoom Total : INR ${total}\nTotal Taxes : INR 650.00\nTotal (All Inclusive): INR 13,650.00` });

  it("a cancellation for a booking without a reference is matched by guest, dates and channel, and the reference is kept", async () => {
    const b = await ok("shaji", "POST", "/api/bookings", { guest_name: "Ankur Testcase", guest_phone: "9400001001", channel_code: "booking_com", check_in: "2027-12-13", check_out: "2027-12-15", rooms: [{ room_id: "loc_r4", nightly_rate_paise: 650000 }] });
    await sql("UPDATE bookings SET external_ref = NULL WHERE id = ?", b.booking.id);
    const ing = await ok("shaji", "POST", "/api/inbox/ingest", staah("Cancelled Reservation", "7000000000001359", "5374568999", "Ankur Testcase", "Executive", "13 Dec 2027", "15 Dec 2027", "13,000.00", "Cancelled"));
    expect(ing.status).toBe("approved");
    const bk = (await sql("SELECT status, external_ref FROM bookings WHERE id = ?", b.booking.id))[0];
    expect(bk.status).toBe("cancelled");
    expect(bk.external_ref).toBe("7000000000001359 (5374568999)");
  });

  it("sales cannot dismiss a confirmed reservation; anyone dismissing needs a reason; a clash alerts revenue and owner", async () => {
    await ok("shaji", "POST", "/api/bookings", { guest_name: "Holder Guest", guest_phone: "9400001002", channel_code: "direct", check_in: "2027-12-19", check_out: "2027-12-21", rooms: [{ room_id: "loc_r1", nightly_rate_paise: 650000 }] });
    const ing = await ok("shaji", "POST", "/api/inbox/ingest", staah("New Reservation", "7000000000001469", "0193488324", "Clash Guest", "Deluxe", "19 Dec 2027", "21 Dec 2027", "13,000.00"));
    expect(ing.status).toBe("pending");
    expect((await sql("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'overbooking_clash' AND ref_id = ?", ing.id))[0].n).toBeGreaterThan(0);
    expect((await api("prachi", "POST", `/api/inbox/${ing.id}/dismiss`, { reason: "no room" })).status).toBe(403);
    expect((await api("trupti", "POST", `/api/inbox/${ing.id}/dismiss`, { reason: "manual" })).status).toBe(400);
    expect((await api("trupti", "POST", `/api/inbox/${ing.id}/dismiss`, { reason: "duplicate of Holder Guest's booking" })).status).toBe(200);
  });

  it("a modification that changes nothing is filed by itself; one that does says what changed", async () => {
    const ing = await ok("shaji", "POST", "/api/inbox/ingest", staah("New Reservation", "7000000000001500", "5500000001", "Mod Guest", "Superior", "05 Jan 2028", "07 Jan 2028", "13,000.00"));
    expect(ing.status).toBe("approved");
    const same = await ok("shaji", "POST", "/api/inbox/ingest", staah("Modified Reservation", "7000000000001500", "5500000001", "Mod Guest", "Superior", "05 Jan 2028", "07 Jan 2028", "13,000.00", "Modified"));
    expect(same.status).toBe("dismissed");
    const moved = await ok("shaji", "POST", "/api/inbox/ingest", staah("Modified Reservation", "7000000000001500", "5500000001", "Mod Guest", "Superior", "06 Jan 2028", "08 Jan 2028", "13,000.00", "Modified"));
    expect(moved.status).toBe("pending");
    expect((await sql("SELECT auto_note FROM inbox_items WHERE id = ?", moved.id))[0].auto_note).toMatch(/check-in 2028-01-05 → 2028-01-06; check-out 2028-01-07 → 2028-01-08/);
  });
});
