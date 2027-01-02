import { describe, it, expect, beforeAll } from "vitest";
import { parseInboundEmail } from "../src/email/parsers";
import { seed, ok, sql } from "./helpers";

// STAAH's Airbnb emails print the host payout as the room total and Airbnb's fee as the commission:
// the booking is made at what the guest paid (payout + fee, GST included), not at the payout.
const BODY = "\n Reservation Confirmation\n Channel Name: Airbnb Content\n Bookings Status: Confirmed\n Booking Id#: 1060900000009001 (HMTEST0001)\n Guest Details\n CONTACT NAME\n Anshita Agrawal \n CONTACT NUMBER\n ALTERNATIVE NUMBER\n EMAIL\n ADDRESS\n SUBURB\n CITY, COUNTRY\n , \n POSTAL CODE\n Booking Details\n HOTEL\n The Meadows Varkala\nBOOKING REFERENCE\n1060900000009001 (HMTEST0001)\nADDRESS\n133/B, Marakkadamukku, Palachira PO. \nPh: +91 96332 22353\n\n ROOM TYPE\n Executive - Executive \u00b7 Executive Room at The Meadows Villa\n NO OF ROOMS\n1\n CHECK-IN\n10 Mar 2027\n CHECK-OUT\n11 Mar 2027\n NO OF NIGHTS\n1\n DATE\n10 Mar 2027 \n GUEST NAME\nAnshita Agrawal\n ADULTS\n1\n CHILDREN\n0\n BEDDING\n -- \n AMOUNT\nINR5,698.00\nAdditional Information: \n Airbnb Cancellation Fee : 1302.00, Airbnb Service Fee : 1085.00, Airbnb Service Fee Vat : 217.00\nAirbnb Cancellation Fee\n1302.00\nAirbnb Service Fee\n1085.00\nAirbnb Service Fee Vat\n217.00\nPayment Type: Channel Collect\n Commission : INR 1,302.00\n Room Total : INR 5,698.00\nTotal (All Inclusive): INR 5,698.00\n";
const SUBJECT = "New Reservation Airbnb Content for  Agrawal Reservation No:HMTEST0001 (1060900000009001) - The Meadows Varkala";

describe("Airbnb reservations from STAAH", () => {
  beforeAll(async () => {
    await seed();
    await sql("INSERT INTO channels (id, property_id, code, name, collection_type, commission_bp, commission_base, commission_gst_bp) VALUES ('ch_airbnb', (SELECT id FROM properties LIMIT 1), 'airbnb', 'Airbnb', 'channel_collect', 1550, 'gross', 2000)");
  });

  it("reads the guest's price as payout plus Airbnb's fee", () => {
    const p = parseInboundEmail("noreply@staah.com", SUBJECT, BODY, undefined, new Date("2027-01-10T00:00:00Z"));
    expect(p.kind).toBe("new_reservation"); expect(p.confidence).toBe("high");
    expect(p.data.room_total_paise).toBeNull();
    expect(p.data.total_incl_gst_paise).toBe(700000);
    expect(p.data.payout_paise).toBe(569800);
    expect(p.data.commission_paise).toBe(130200);
  });

  it("books the stay on the Airbnb channel at ₹7,000 including GST", async () => {
    const ing = await ok("prachi", "POST", "/api/inbox/ingest", { from: "noreply@staah.com", subject: SUBJECT, html: BODY });
    expect(ing.auto.applied).toBe(true);
    const [b] = await sql("SELECT b.gross_paise, b.room_total_paise, b.gst_paise, b.external_ref, ch.code FROM bookings b JOIN channels ch ON ch.id = b.channel_id WHERE b.id = ?", ing.booking_id);
    expect(b.code).toBe("airbnb");
    expect(b.gross_paise).toBe(700000);
    expect(b.room_total_paise + b.gst_paise).toBe(700000); // ex-GST rate + GST at the property's slab
    expect(b.external_ref).toBe("1060900000009001 (HMTEST0001)");
  });
});
