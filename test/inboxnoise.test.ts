import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok, sql } from "./helpers";

/** Emails that are not work: a cancelled request the guest never paid for, a repeated email, STAAH's pending list. */
describe("Inbox noise files itself", () => {
  beforeAll(seed);
  const html = (id: string, guest: string, room: string, ci: string, co: string, total: string, paid = "0.00") => `<html><body><table><tr><td>Booking Confirmation &mdash; The Meadows Varkala</td></tr>
<tr><td>The Meadows Varkala</td></tr><tr><td>meadowsvarkala@gmail.com 133/B, Marakkadamukku, Varkala</td></tr>
<tr><td>Booking ID</td></tr><tr><td>${id}</td></tr><tr><td>Confirmed</td></tr>
<tr><td>Guest Information</td></tr><tr><td>${guest}</td></tr><tr><td>guest@example.com</td></tr><tr><td>+91 09920031314</td></tr>
<tr><td>Dear ${guest} , Greetings from The Meadows !</td></tr><tr><td>Thank you for booking with us.</td></tr>
<tr><td>${room} - </td></tr><tr><td>Check-in</td></tr><tr><td>${ci.split(" ").join("&zwnj; ")}</td></tr><tr><td>ETA 02&zwnj;:&zwnj;00&zwnj; PM</td></tr><tr><td>&rarr;</td></tr>
<tr><td>Check-out</td></tr><tr><td>${co.split(" ").join("&zwnj; ")}</td></tr><tr><td>12&zwnj;:&zwnj;00&zwnj; PM</td></tr>
<tr><td>${guest} &middot; 2 adults</td></tr><tr><td>${ci}</td></tr><tr><td>INR ${total}</td></tr><tr><td>Total</td></tr><tr><td>INR ${total}</td></tr>
<tr><td>Cancellation Policy Room 1 :- &bull; The guest shall be charged the total price if cancelled.</td></tr>
<tr><td>Rooms</td></tr><tr><td>${room}</td></tr><tr><td>INR ${total}</td></tr><tr><td>Sub Total</td></tr><tr><td>INR ${total}</td></tr><tr><td>Total</td></tr><tr><td>INR ${total}</td></tr>
<tr><td>Amount Paid</td></tr><tr><td>INR ${paid}</td></tr><tr><td>We are excited to host you !</td></tr></table></body></html>`;

  it("a cancellation for a payment link the guest never paid is filed: nothing was booked", async () => {
    const link = "The Meadows Varkala\nPAYMENT REQUEST\nReference: 10609000001132759994\n 29 Dec 2026\nDear Vignesh Sravani,\nTo confirm your upcoming stay, kindly complete your payment using the secure link below.\nBOOKING DETAILS\nBooking Reference:\t1060900000113275\nGuest Name:\tVignesh Sravani\nRoom Type/Rate Plan:\tPremium Lawn View / Morning Bliss\nGuest Info:\t3 Adults / 0 Children\nStay Info:\t23 Jan 2027 to 26 Jan 2027 (3 nights)\nAmount Due:\tINR 40950.00\nPAYMENT INSTRUCTIONS\nPROCEED TO PAYMENT\nhttps://www.swiftbook.io/inst/#securepayment\nWarm Regards,\nThe Meadows Varkala";
    await ok("prachi", "POST", "/api/inbox/ingest", { from: "noreply@mybookingsite.io", subject: "The Meadows Varkala - Payment link - reference 10609000001132759994", text: link });
    const cancel = { from: "noreply@mybookingsite.io", subject: "(Cancelled) Vignesh Sravani Reservation No:10609000001132759994-The Meadows Varkala", html: html("10609000001132759994", "Vignesh Sravani", "Premium Lawn View", "23 Jan 2027", "26 Jan 2027", "40,950.00").replace("<tr><td>Confirmed</td></tr>", "<tr><td>Cancelled</td></tr>") };
    const a = await ok("prachi", "POST", "/api/inbox/ingest", { ...cancel, message_id: "<vs-1@engine>" });
    expect(a.status).toBe("dismissed");
    expect((await sql("SELECT auto_note FROM inbox_items WHERE id = ?", a.id))[0].auto_note).toMatch(/never paid/);
    // The same email again is a duplicate, not a second card.
    const b = await ok("prachi", "POST", "/api/inbox/ingest", { ...cancel, message_id: "<vs-2@engine>" });
    expect(b.status).toBe("duplicate");
  });

  it("STAAH's unconfirmed/pending bookings list is not a reservation", async () => {
    const r = await ok("prachi", "POST", "/api/inbox/ingest", { from: "noreply@staah.net", subject: "The Meadows Varkala - Unconfirmed/Pending Bookings", text: "Contact name Email Phone Check in Check out\nSomeone someone@example.com 98000 00000 23 Jan 2027 26 Jan 2027" });
    expect(r.status).toBe("dismissed");
  });
});
