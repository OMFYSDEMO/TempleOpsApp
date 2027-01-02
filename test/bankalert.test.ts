import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok, sql } from "./helpers";
import { parseInboundEmail } from "../src/email/parsers";

/** IDFC FIRST transaction alerts: Airpay credits settle the gateway float into the bank; everything else lands on Smart Reconcile. */
describe("Bank transaction alerts", () => {
  beforeAll(seed);
  const alert = (amount: string, from: string, ref: string, balance: string, when = "21-10-2026 17:02:09", dir = "credited") =>
    `<table><tr><td><strong>Dear Midhurst Hospitality Pvt Ltd,</strong><br><br>Greetings from IDFC FIRST Bank.<br><br>Your A/C XXXXXXX3390 has been ${dir} with INR ${amount} on ${when} vide NEFT payment reference ${ref} ${dir === "credited" ? "received from" : "towards"} ${from} .<br><br>New balance is INR ${balance}.</td></tr></table>`;

  it("reads the alert: account digits, direction, amount, date, reference, counterparty, balance", () => {
    const r = parseInboundEmail("transaction.alerts@idfcfirstbank.com", "Transaction alert from IDFC FIRST Bank", alert("32,729.33", "AIRPAY PAYMENT SERVICES PRIVATE", "CMS2942643026507", "503,881.33"));
    expect(r.source).toBe("bank"); expect(r.kind).toBe("bank_alert"); expect(r.confidence).toBe("high");
    expect(r.data).toMatchObject({ bank: "IDFC FIRST", account_last: "3390", direction: "credited", amount_paise: 3272933, on_date: "2026-10-21", at_time: "17:02:09", method: "NEFT", reference: "CMS2942643026507", counterparty: "AIRPAY PAYMENT SERVICES PRIVATE", balance_paise: 50388133 });
    // Forwarded from Gmail keeps working.
    const f = parseInboundEmail("bookings@meadowsvarkala.com", "Fwd: Transaction alert from IDFC FIRST Bank", undefined, "---------- Forwarded message ---------\nFrom: IDFC FIRST Bank <transaction.alerts@idfcfirstbank.com>\nSubject: Transaction alert\n\nYour A/C XXXXXXX3390 has been debited with INR 4,765.00 on 22-10-2026 10:00:01 vide NEFT payment reference N296260012 towards KSEB LTD .\n\nNew balance is INR 499,116.33.");
    expect(f.kind).toBe("bank_alert"); expect(f.data).toMatchObject({ direction: "debited", amount_paise: 476500, counterparty: "KSEB LTD", reference: "N296260012" });
  });

  it("a plain credit alert (no payer, no reference) is read from the alert only, never from the disclaimer", () => {
    // IDFC's short credit alert, as forwarded from Zoho, followed by the bank's standard disclaimer.
    const body = "Kind Regards,\nThe Meadows | Varkala\n============ Forwarded message ============\nFrom: IDFC FIRST Bank <transaction.alerts@idfcfirstbank.com>\nSubject: Transaction alert from IDFC FIRST Bank\n============ Forwarded message ============\nDear MIDHURST HOSPITALITY PRIVATE LIMITED,\nGreetings from IDFC FIRST Bank.\nYour A/C XXXXXXX3390 has been credited with INR 9,500.00 on 24/10/2026 13:36. New balance is INR 5,32,532.73CR.\nAlways You First,\nTeam IDFC FIRST Bank\nThis is an auto generated e-mail. Please do not reply.\nDisclaimer\nBeware of the fraudulent emails that contain links of look-alike websites to mislead into entering sensitive information. Kindly visit IDFC FIRST Bank's website.";
    const r = parseInboundEmail("bookings@meadowsvarkala.com", "Fwd: Transaction alert from IDFC FIRST Bank", undefined, body);
    expect(r.kind).toBe("bank_alert"); expect(r.confidence).toBe("high");
    expect(r.data).toMatchObject({ account_last: "3390", direction: "credited", amount_paise: 950000, on_date: "2026-10-24", at_time: "13:36", method: null, reference: null, counterparty: null, balance_paise: 53253273 });
  });

  it("an Airpay credit moves the money from Airpay clearing into the bank and is matched on the statement; the bank's balance is kept", async () => {
    await ok("shaji", "PATCH", "/api/admin/accounts/acc_bank", { name: "IDFC First", account_no: "3390" });
    const before = (await ok("shaji", "GET", "/api/payments/accounts")).accounts;
    const gwBefore = before.find((a: any) => a.id === "acc_gw").balance_paise, bankBefore = before.find((a: any) => a.id === "acc_bank").balance_paise;
    const ing = await ok("prachi", "POST", "/api/inbox/ingest", { from: "transaction.alerts@idfcfirstbank.com", subject: "Transaction alert from IDFC FIRST Bank", html: alert("32,729.33", "AIRPAY PAYMENT SERVICES PRIVATE", "CMS2942643026507", "503,881.33") });
    expect(ing.status).toBe("approved"); expect(ing.auto.what).toBe("settled");
    const after = (await ok("shaji", "GET", "/api/payments/accounts")).accounts;
    const bank = after.find((a: any) => a.id === "acc_bank");
    expect(after.find((a: any) => a.id === "acc_gw").balance_paise).toBe(gwBefore - 3272933);
    expect(bank.balance_paise).toBe(bankBefore + 3272933);
    expect(bank.reported_balance_paise).toBe(50388133); expect(bank.reported_at).toMatch(/^2026-10-21T17:02:09/);
    const trf = (await sql("SELECT from_account_id, to_account_id, amount_paise, reference FROM transfers WHERE reference = 'CMS2942643026507'"))[0];
    expect(trf).toMatchObject({ from_account_id: "acc_gw", to_account_id: "acc_bank", amount_paise: 3272933 });
    const line = (await sql("SELECT status, match_kind, amount_paise FROM bank_statement_lines WHERE reference = 'CMS2942643026507'"))[0];
    expect(line).toMatchObject({ status: "matched", match_kind: "transfer", amount_paise: 3272933 });
    // The same alert again (the bank often sends twice, or it is forwarded twice) changes nothing.
    const again = await ok("prachi", "POST", "/api/inbox/ingest", { from: "transaction.alerts@idfcfirstbank.com", subject: "Transaction alert from IDFC FIRST Bank", html: alert("32,729.33", "AIRPAY PAYMENT SERVICES PRIVATE", "CMS2942643026507", "503,881.33") });
    expect(again.status).toBe("duplicate");
    expect((await sql("SELECT COUNT(*) AS n FROM transfers WHERE reference = 'CMS2942643026507'"))[0].n).toBe(1);
    // Revenue was told.
    expect((await sql("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'bank_alert'"))[0].n).toBeGreaterThan(0);
  });

  it("any other credit or debit becomes a statement line with the usual proposal for Smart Reconcile", async () => {
    await ok("shaji", "POST", "/api/expenses", { category: "utilities", amount_paise: 476500, account_id: "acc_bank", description: "KSEB", reference: "N296260012", on_date: "2026-10-22" });
    const ing = await ok("prachi", "POST", "/api/inbox/ingest", { from: "transaction.alerts@idfcfirstbank.com", subject: "Transaction alert from IDFC FIRST Bank", html: alert("4,765.00", "KSEB LTD", "N296260012", "499,116.33", "22-10-2026 10:00:01", "debited") });
    expect(ing.status).toBe("approved"); expect(ing.auto.what).toBe("statement line");
    const line = (await sql("SELECT status, tier, match_kind, amount_paise FROM bank_statement_lines WHERE reference = 'N296260012'"))[0];
    // The bank reference is on the expense: certain, so it matches itself (no one has to press Accept).
    expect(line).toMatchObject({ status: "matched", tier: 1, match_kind: "expense", amount_paise: -476500 });
    expect((await ok("shaji", "GET", "/api/recon?period=2026-10")).lines.find((l: any) => l.reference === "N296260012").match.via).toBe("auto-matched");
  });

  it("an older alert forwarded later does not replace the newer balance the bank reported", async () => {
    const send = (amount: string, when: string, balance: string, ref: string) => ok("shaji", "POST", "/api/inbox/ingest", { from: "transaction.alerts@idfcfirstbank.com", subject: "Transaction alert from IDFC FIRST Bank", html: alert(amount, "SOMEONE", ref, balance, when), message_id: `<${ref}@idfc>` });
    await send("100.00", "26-10-2026 10:00:00", "900,000.00", "N0000000NEW1");
    await send("50.00", "25-10-2026 09:00:00", "800,000.00", "N0000000OLD1");
    const [acct] = await sql("SELECT reported_balance_paise, reported_at FROM money_accounts WHERE account_no IS NOT NULL AND reported_balance_paise IS NOT NULL ORDER BY reported_at DESC LIMIT 1");
    expect(acct.reported_balance_paise).toBe(90000000);
    expect(acct.reported_at).toBe("2026-10-26T10:00:00+05:30");
  });

  // IDFC's short alert for the same movement: no payer, no reference, time to the minute, balance with "CR".
  const plain = (amount: string, when: string, balance: string, dir = "credited") =>
    `Dear MIDHURST HOSPITALITY PRIVATE LIMITED,\nGreetings from IDFC FIRST Bank.\nYour A/C XXXXXXX3390 has been ${dir} with INR ${amount} on ${when}. New balance is INR ${balance}CR.\nAlways You First,\nTeam IDFC FIRST Bank`;
  const ingest = (body: { html?: string; text?: string }, mid: string) => ok("shaji", "POST", "/api/inbox/ingest", { from: "transaction.alerts@idfcfirstbank.com", subject: "Transaction alert from IDFC FIRST Bank", ...body, message_id: `<${mid}@idfc>` });
  const linesOn = (date: string, amount: number) => sql("SELECT id, description, reference, status FROM bank_statement_lines WHERE on_date = ? AND amount_paise = ?", date, amount);

  it("the bank's short alert after the detailed one for the same movement adds no second line", async () => {
    await ingest({ html: alert("29,071.26", "TRAVELSCAPE LLC", "CITIN26758802494", "620,783.20", "11-11-2026 02:33:02") }, "twin-a1");
    const second = await ingest({ text: plain("29,071.26", "11/11/2026 02:33", "6,20,783.20") }, "twin-a2");
    expect(second.status).toBe("duplicate");
    const lines = await linesOn("2026-11-11", 2907126);
    expect(lines).toHaveLength(1);
    expect(lines[0].reference).toBe("CITIN26758802494");
  });

  it("the detailed alert after the short one gives the existing line its payer and reference", async () => {
    await ingest({ text: plain("3,000.00", "11/11/2026 02:43", "6,17,783.20", "debited") }, "twin-b1");
    const second = await ingest({ html: alert("3,000.00", "SINDHU RAJ K", "IDFB6315M7167601", "617,783.20", "11-11-2026 02:43:22", "debited") }, "twin-b2");
    expect(second.status).toBe("duplicate");
    const lines = await linesOn("2026-11-11", -300000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ reference: "IDFB6315M7167601", description: "NEFT SINDHU RAJ K IDFB6315M7167601" });
  });

  it("two real movements of the same amount in the same minute stay two lines (the balances differ)", async () => {
    await ingest({ html: alert("700.00", "GUEST ONE", "N0000TWINC01", "100,700.00", "12-11-2026 09:15:01") }, "twin-c1");
    const second = await ingest({ text: plain("700.00", "12/11/2026 09:15", "1,01,400.00") }, "twin-c2");
    expect(second.status).toBe("approved");
    expect(await linesOn("2026-11-12", 70000)).toHaveLength(2);
  });

  it("an Airpay detailed alert after the short one settles the existing line instead of adding one", async () => {
    await ingest({ text: plain("1,234.00", "13/11/2026 17:02", "5,03,881.33") }, "twin-d1");
    const second = await ingest({ html: alert("1,234.00", "AIRPAY PAYMENT SERVICES PRIVATE", "CMS0000TWIN0001", "503,881.33", "13-11-2026 17:02:09") }, "twin-d2");
    expect(second.auto.what).toBe("settled");
    const lines = await linesOn("2026-11-13", 123400);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ status: "matched", reference: "CMS0000TWIN0001" });
    expect((await sql("SELECT COUNT(*) AS n FROM transfers WHERE reference = 'CMS0000TWIN0001'"))[0].n).toBe(1);
  });

  it("an alert for an account AVOS cannot place waits with the reason", async () => {
    await ok("shaji", "POST", "/api/admin/accounts", { name: "Yes Bank", account_no: "4411" });
    const ing = await ok("prachi", "POST", "/api/inbox/ingest", { from: "transaction.alerts@idfcfirstbank.com", subject: "Transaction alert from IDFC FIRST Bank", html: alert("100.00", "SOMEONE", "REF77777777", "1.00").replace("XXXXXXX3390", "XXXXXXX9999") });
    expect(ing.status).toBe("routed"); expect(ing.auto.note).toMatch(/which bank is A\/C/);
  });
});
