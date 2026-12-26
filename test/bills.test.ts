import { describe, it, expect, beforeAll } from "vitest";
import { SELF, env } from "cloudflare:test";
import { seed, ok, api, sql, USERS, type User } from "./helpers";

const pdf = () => new TextEncoder().encode("%PDF-1.4\n" + "x".repeat(400) + "\n%%EOF");

async function upload(user: User, qs: Record<string, string>, ct = "application/pdf", file: Uint8Array = pdf()) {
  const res = await SELF.fetch(`http://avos.test/api/bills?${new URLSearchParams(qs)}`, { method: "POST", headers: { "x-dev-user": USERS[user], "content-type": ct }, body: file });
  return { status: res.status, json: await res.json() as any };
}

describe("Bills for the accountant", () => {
  beforeAll(seed);
  let billId = "";

  it("the revenue desk uploads an OTA commission invoice; the CA sees it in the month", async () => {
    const r = await upload("trupti", { period: "2026-11", kind: "ota_invoice", channel_id: "ch_bcom", bill_no: "BC-1001", bill_date: "2026-11-30", taxable_paise: "500000", gst_paise: "90000", total_paise: "590000", file_name: "booking-nov.pdf" });
    expect(r.status).toBe(201);
    expect(r.json.bill).toMatchObject({ party: "Booking.com", kind: "ota_invoice", period: "2026-11", total_paise: 590000, uploaded_by_name: "Trupti" });
    billId = r.json.bill.id;
    const [row] = await sql("SELECT r2_key FROM bills WHERE id = ?", billId);
    expect(await env.FILES.head(row.r2_key)).not.toBeNull();
    const list = await ok("ca", "GET", "/api/bills?period=2026-11");
    expect(list.bills.map((b: any) => b.id)).toEqual([billId]);
    expect(list.unchecked).toBe(1);
    const f = await SELF.fetch(`http://avos.test/api/bills/${billId}/file?download=1`, { headers: { "x-dev-user": USERS.ca } });
    expect(f.status).toBe(200);
    expect(f.headers.get("content-disposition")).toMatch(/attachment; filename="booking-nov.pdf"/);
    expect((await sql("SELECT action FROM audit_log WHERE entity_id = ?", billId)).map((a: any) => a.action)).toContain("bill.upload");
  });

  it("only revenue and the owner upload; sales and the front desk cannot see bills", async () => {
    expect((await upload("ca", { period: "2026-11", kind: "gst_challan", party: "GST portal" })).status).toBe(403);
    expect((await upload("prachi", { period: "2026-11", kind: "gst_challan", party: "GST portal" })).status).toBe(403);
    expect((await api("sindhu", "GET", "/api/bills?period=2026-11")).status).toBe(403);
    expect((await upload("shaji", { period: "2026-11", kind: "gst_challan", party: "GST portal", bill_no: "CPIN123", total_paise: "1305400" })).status).toBe(201);
  });

  it("rejects a bad month, a bad GSTIN, a non-PDF file and the same bill twice", async () => {
    expect((await upload("trupti", { period: "2026-13", kind: "other", party: "X" })).status).toBe(400);
    expect((await upload("trupti", { period: "2026-11", kind: "other", party: "X", party_gstin: "123" })).status).toBe(400);
    expect((await upload("trupti", { period: "2026-11", kind: "other", party: "X" }, "text/plain")).status).toBe(400);
    const dup = await upload("trupti", { period: "2026-12", kind: "ota_invoice", channel_id: "ch_bcom", bill_no: "BC-1001" });
    expect(dup.status).toBe(409);
    expect(dup.json.error).toMatch(/already uploaded \(2026-11\)/);
  });

  it("the CA ticks a bill as checked; it is then frozen until unticked", async () => {
    expect((await api("trupti", "POST", `/api/bills/${billId}/check`, {})).status).toBe(403);
    const c = await ok("ca", "POST", `/api/bills/${billId}/check`, { note: "matches GSTR-2B" });
    expect(c.bill).toMatchObject({ checked_by_name: "Shubham Kandalkar", ca_note: "matches GSTR-2B" });
    expect((await api("trupti", "PATCH", `/api/bills/${billId}`, { total_paise: 1 })).status).toBe(409);
    expect((await api("trupti", "DELETE", `/api/bills/${billId}`)).status).toBe(409);
    await ok("ca", "POST", `/api/bills/${billId}/check`, { checked: false });
    const e = await ok("trupti", "PATCH", `/api/bills/${billId}`, { period: "2026-12", note: "December invoice" });
    expect(e.bill).toMatchObject({ period: "2026-12", note: "December invoice", total_paise: 590000 });
    await ok("trupti", "DELETE", `/api/bills/${billId}`);
    expect((await ok("ca", "GET", "/api/bills?period=2026-12")).bills).toHaveLength(0);
  });

  it("takes Excel and CSV too; spreadsheets always download, and a CSV is recognised by its name", async () => {
    const xlsx = await upload("trupti", { period: "2026-11", kind: "ota_invoice", channel_id: "ch_mmt", bill_no: "MMT-NOV", file_name: "mmt-nov.xlsx" },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", new TextEncoder().encode("PK" + "x".repeat(300)));
    expect(xlsx.status).toBe(201);
    const [row] = await sql("SELECT r2_key, content_type FROM bills WHERE id = ?", xlsx.json.bill.id);
    expect(row.r2_key).toMatch(/\.xlsx$/);
    const f = await SELF.fetch(`http://avos.test/api/bills/${xlsx.json.bill.id}/file`, { headers: { "x-dev-user": USERS.ca } });
    expect(f.headers.get("content-disposition")).toMatch(/^attachment; filename="mmt-nov.xlsx"/);
    // Windows sends CSVs as application/vnd.ms-excel and some phones send no type: the .csv name decides.
    for (const ct of ["application/vnd.ms-excel", "application/octet-stream", "text/plain"]) {
      const csv = await upload("trupti", { period: "2026-11", kind: "gst_return", party: "GST portal", file_name: `gstr1-${ct.length}.csv` }, ct, new TextEncoder().encode("gstin,taxable\n32AARCM3606J1ZD,100\n"));
      expect(csv.status).toBe(201);
      expect(csv.json.bill.content_type).toBe("text/csv");
    }
    // Plain text that isn't a spreadsheet is still refused.
    expect((await upload("trupti", { period: "2026-11", kind: "other", party: "X", file_name: "notes.txt" }, "text/plain")).status).toBe(400);
  });
});
