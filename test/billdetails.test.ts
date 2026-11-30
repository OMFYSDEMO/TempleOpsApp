import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok } from "./helpers";

// Local bills carry no bill number (owner, Nov 2026): only a bill with GST needs the vendor and bill number before the close.
describe("Pre-close: bill details", () => {
  beforeAll(seed);
  it("a local bill without a number is not an exception; a GST bill without one is", async () => {
    const day = "2027-02-10", period = "2027-02";
    await ok("shaji", "POST", "/api/expenses", { category: "fnb", amount_paise: 56100, account_id: "acc_bank", on_date: day });
    let ex = await ok("trupti", "GET", `/api/reports/preclose?period=${period}`);
    expect(ex.expenses_missing_bill_details).toHaveLength(0);
    await ok("shaji", "POST", "/api/expenses", { category: "repairs", amount_paise: 118000, gst_rate_bp: 1800, vendor_name: "Hardware Co", account_id: "acc_bank", on_date: day });
    ex = await ok("trupti", "GET", `/api/reports/preclose?period=${period}`);
    expect(ex.expenses_missing_bill_details).toHaveLength(1);
  });
});
