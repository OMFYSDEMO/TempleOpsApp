import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok, sql } from "./helpers";
import { payeeKey } from "../src/services/bankmatch";

/** Bank lines that match themselves: the guest's exact balance, the one entry of that amount, a payee paid before. */
describe("Bank auto-match", () => {
  beforeAll(async () => { await seed(); await ok("shaji", "PATCH", "/api/admin/accounts/acc_bank", { name: "IDFC First", account_no: "3390" }); });
  const today = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const dmy = () => today().split("-").reverse().join("/");
  const plain = (amount: string, dir = "credited", mid = Math.random().toString(36).slice(2)) => ok("shaji", "POST", "/api/inbox/ingest", {
    from: "transaction.alerts@idfcfirstbank.com", subject: "Transaction alert from IDFC FIRST Bank", message_id: `<${mid}@idfc>`,
    text: `Dear MIDHURST HOSPITALITY PRIVATE LIMITED,\nGreetings from IDFC FIRST Bank.\nYour A/C XXXXXXX3390 has been ${dir} with INR ${amount} on ${dmy()} 11:58. New balance is INR 9,00,000.00CR.\nAlways You First,\nTeam IDFC FIRST Bank` });
  const neft = (amount: string, to: string, ref: string) => ok("shaji", "POST", "/api/inbox/ingest", {
    from: "transaction.alerts@idfcfirstbank.com", subject: "Transaction alert from IDFC FIRST Bank", message_id: `<${ref}@idfc>`,
    html: `<table><tr><td>Dear Midhurst Hospitality Pvt Ltd,<br>Your A/C XXXXXXX3390 has been debited with INR ${amount} on ${dmy().replace(/\//g, "-")} 10:00:01 vide NEFT payment reference ${ref} towards ${to} .<br>New balance is INR 800,000.00.</td></tr></table>` });
  const lineFor = async (amount: number) => (await sql("SELECT * FROM bank_statement_lines WHERE amount_paise = ? ORDER BY created_at DESC LIMIT 1", amount))[0];
  const age = (lineId: string, hours: number) => sql("UPDATE bank_statement_lines SET created_at = datetime('now', ?) WHERE id = ?", `-${hours} hours`, lineId);

  it("reads the payee from the bank's description", () => {
    expect(payeeKey("NEFT SINDHU RAJ K IDFB7001M9699670")).toBe("SINDHU RAJ K");
    expect(payeeKey("NEFT TRUVIIC IDFB6335M1863611")).toBe("TRUVIIC");
    expect(payeeKey("Credit alert 11:58")).toBeNull();
  });

  it("a credit equal to one guest's balance due becomes that guest's payment; Unmatch takes it back out", async () => {
    const bk = await ok("prachi", "POST", "/api/bookings", { guest_name: "Balance Guest", guest_phone: "9811100001", channel_code: "direct", check_in: "2027-11-10", check_out: "2027-11-11", rooms: [{ room_id: "loc_r1", nightly_rate_paise: 641000 }] });
    const gross = (await sql("SELECT gross_paise FROM bookings WHERE id = ?", bk.booking.id))[0].gross_paise;
    await ok("prachi", "POST", "/api/payments", { booking_id: bk.booking.id, method: "upi", amount_paise: 100000, reference: "UPI 700000000001" });
    const due = gross - 100000;
    await plain((due / 100).toFixed(2));
    let line = await lineFor(due);
    // First, a grace period: the desk may record the UPI itself, and the line says what it will become.
    expect(line.status).toBe("unmatched");
    expect(line.reason).toMatch(/Balance Guest/);
    await age(line.id, 3);
    const r = await ok("trupti", "POST", "/api/recon/auto");
    expect(r.paid).toBe(1);
    line = await lineFor(due);
    expect(line).toMatchObject({ status: "matched", match_kind: "payment" });
    const pay = (await sql("SELECT * FROM payments WHERE id = ?", line.match_id))[0];
    expect(pay).toMatchObject({ booking_id: bk.booking.id, amount_paise: due, method: "bank", kind: "balance", account_id: "acc_bank", status: "matched" });
    expect((await sql("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'bank_auto_payment'"))[0].n).toBeGreaterThan(0);
    await ok("shaji", "POST", `/api/recon/${line.id}/unmatch`);
    expect((await sql("SELECT status FROM payments WHERE id = ?", pay.id))[0].status).toBe("void");
  });

  it("when two stays owe the same amount, nothing is recorded: the line names both", async () => {
    for (const [n, ph, room] of [["Twin One", "9811100002", "loc_r3"], ["Twin Two", "9811100003", "loc_r4"]]) await ok("prachi", "POST", "/api/bookings", { guest_name: n, guest_phone: ph, channel_code: "direct", check_in: "2027-10-05", check_out: "2027-10-06", rooms: [{ room_id: room, nightly_rate_paise: 612300 }] });
    const gross = (await sql("SELECT b.gross_paise FROM bookings b JOIN guests g ON g.id = b.guest_id WHERE g.name = 'Twin One'"))[0].gross_paise;
    await plain((gross / 100).toFixed(2));
    const line = await lineFor(gross);
    await age(line.id, 5);
    await ok("shaji", "POST", "/api/recon/auto");
    const after = await lineFor(gross);
    expect(after.status).toBe("unmatched");
    expect(after.reason).toMatch(/Twin One/); expect(after.reason).toMatch(/Twin Two/);
  });

  it("an alert for an entry already in the books, the only one of that amount, matches at once", async () => {
    await ok("shaji", "POST", "/api/expenses", { category: "utilities", amount_paise: 2332377, account_id: "acc_bank", description: "KSEB", on_date: today() });
    await plain("23,323.77", "debited");
    expect(await lineFor(-2332377)).toMatchObject({ status: "matched", match_kind: "expense" });
  });

  it("a payee paid the same amount before is recorded as that expense again after 12 hours; a new amount only gets a hint", async () => {
    // Last month: Valsala's salary, recorded and matched.
    const e = await ok("shaji", "POST", "/api/expenses", { category: "salaries", amount_paise: 1300000, account_id: "acc_bank", description: "Valsala Salary", on_date: today() });
    await neft("13,000.00", "VALSALA S", "IDFB6335M1862195");
    const first = await lineFor(-1300000);
    expect(first).toMatchObject({ status: "matched", match_id: e.id ?? first.match_id });
    await sql("UPDATE bank_statement_lines SET on_date = date(on_date, '-30 days') WHERE id = ?", first.id);
    // This month: the same payee and amount, nobody recorded it.
    await neft("13,000.00", "VALSALA S", "IDFB7001M9699999");
    let line = (await sql("SELECT * FROM bank_statement_lines WHERE reference = 'IDFB7001M9699999'"))[0];
    expect(line.status).toBe("unmatched");
    expect(line.reason).toMatch(/VALSALA S was paid before as salaries/);
    await age(line.id, 13);
    expect((await ok("shaji", "POST", "/api/recon/auto")).expense).toBe(1);
    line = (await sql("SELECT * FROM bank_statement_lines WHERE reference = 'IDFB7001M9699999'"))[0];
    expect(line).toMatchObject({ status: "matched", match_kind: "expense" });
    expect((await sql("SELECT category, description, amount_paise FROM expenses WHERE id = ?", line.match_id))[0]).toMatchObject({ category: "salaries", description: "Valsala Salary", amount_paise: 1300000 });
    // A raise: a different amount is never guessed.
    await neft("15,000.00", "VALSALA S", "IDFB7001M9690000");
    const raise = (await sql("SELECT * FROM bank_statement_lines WHERE reference = 'IDFB7001M9690000'"))[0];
    await age(raise.id, 13);
    await ok("shaji", "POST", "/api/recon/auto");
    expect((await sql("SELECT status, reason FROM bank_statement_lines WHERE id = ?", raise.id))[0]).toMatchObject({ status: "unmatched" });
  });

  it("the daily list: a debit waits on the owner, a credit on the revenue desk, and /me carries the count", async () => {
    const owner = await ok("shaji", "GET", "/api/work");
    expect(owner.items.some((i: any) => i.kind === "bank" && i.title.includes("15,000"))).toBe(true);
    expect(owner.desks.revenue.open).toBeGreaterThan(0);
    const rev = await ok("trupti", "GET", "/api/work");
    expect(rev.items.some((i: any) => i.kind === "bank" && i.title.includes(" out "))).toBe(false);
    const me = await ok("trupti", "GET", "/api/me");
    expect(me.to_clear).toBe(rev.to_clear);
    expect(me.to_clear).toBeGreaterThan(0);
  });

  it("a wrong guess on one line does not stop another line taking its record by reference", async () => {
    await sql("UPDATE money_accounts SET account_no = '3390' WHERE id = 'acc_bank'");
    const e1 = await ok("shaji", "POST", "/api/expenses", { category: "repairs", amount_paise: 4440000, account_id: "acc_bank", description: "Payee A", reference: "REFAAA111", on_date: today() });
    const e2 = await ok("shaji", "POST", "/api/expenses", { category: "repairs", amount_paise: 4440100, account_id: "acc_bank", description: "Payee B", reference: "REFBBB222", on_date: today() });
    const [x1, x2] = [e1.id ?? (await sql("SELECT id FROM expenses WHERE reference='REFAAA111'"))[0].id, e2.id ?? (await sql("SELECT id FROM expenses WHERE reference='REFBBB222'"))[0].id];
    await ok("shaji", "POST", "/api/recon/paste", { account_id: "acc_bank", text: `${dmy()}\tNEFT PAYEE A REFAAA111\t44400.00\t\n${dmy()}\tNEFT PAYEE B REFBBB222\t44401.00\t` });
    const [a] = await sql("SELECT id FROM bank_statement_lines WHERE description LIKE '%REFAAA111%'");
    const [bl] = await sql("SELECT id FROM bank_statement_lines WHERE description LIKE '%REFBBB222%'");
    // Cross them, as an old guess would.
    await sql("UPDATE bank_statement_lines SET status='proposed', tier=4, match_kind='expense', match_id=?, match_json='{}' WHERE id=?", x2, a.id);
    await sql("UPDATE bank_statement_lines SET status='proposed', tier=4, match_kind='expense', match_id=?, match_json='{}' WHERE id=?", x1, bl.id);
    await ok("shaji", "POST", "/api/recon/auto");
    expect((await sql("SELECT status, match_id FROM bank_statement_lines WHERE id = ?", a.id))[0]).toMatchObject({ status: "matched", match_id: x1 });
    expect((await sql("SELECT status, match_id FROM bank_statement_lines WHERE id = ?", bl.id))[0]).toMatchObject({ status: "matched", match_id: x2 });
  });
});
