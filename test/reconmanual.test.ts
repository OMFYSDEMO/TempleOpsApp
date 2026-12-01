import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok, api, sql } from "./helpers";

// "Match manually" must point at a real record: staff typed "payment" into the id box and lines looked matched to nothing.
describe("Manual bank match", () => {
  beforeAll(seed);
  it("refuses a word or a wrong amount, and finds the record by its reference", async () => {
    const day = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const d = day.split("-").reverse().join("/");
    const bk = await ok("prachi", "POST", "/api/bookings", { guest_name: "Recon Guest", guest_phone: "9800000001", channel_code: "direct", check_in: "2027-12-01", check_out: "2027-12-02", rooms: [{ room_id: "loc_r1", nightly_rate_paise: 600000 }] });
    const pay = await ok("prachi", "POST", "/api/payments", { booking_id: bk.booking.id, method: "upi", amount_paise: 577500, reference: "UPI 998877665544" });
    await ok("shaji", "POST", "/api/recon/paste", { account_id: "acc_bank", text: `${d}\tUPI CR SOMEONE ELSE\t\t5775.00` });
    const [line] = await sql("SELECT id FROM bank_statement_lines WHERE description = 'UPI CR SOMEONE ELSE'");
    if ((await sql("SELECT status FROM bank_statement_lines WHERE id = ?", line.id))[0].status !== "unmatched") await ok("shaji", "POST", `/api/recon/${line.id}/unmatch`);
    expect((await api("shaji", "POST", `/api/recon/${line.id}/match`, { kind: "payment", id: "payment" })).status).toBe(400);
    const other = await ok("prachi", "POST", "/api/payments", { booking_id: bk.booking.id, method: "upi", amount_paise: 100000, reference: "UPI 111122223333" });
    expect((await api("shaji", "POST", `/api/recon/${line.id}/match`, { kind: "payment", id: other.id })).status).toBe(400);
    const m = await ok("shaji", "POST", `/api/recon/${line.id}/match`, { kind: "payment", id: "998877665544" });
    expect(m.id).toBe(pay.id);
    expect((await sql("SELECT match_id FROM bank_statement_lines WHERE id = ?", line.id))[0].match_id).toBe(pay.id);
  });
});
