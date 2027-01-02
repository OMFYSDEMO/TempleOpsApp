import { describe, it, expect, beforeAll } from "vitest";
import { SELF, env } from "cloudflare:test";
import { seed, ok, sql } from "./helpers";

// Google as a lead source: typed by sales, from a Google ad click on the website form, and from a Google Ads lead form.
describe("Google leads", () => {
  beforeAll(async () => { await seed(); });
  const KEY = (env as any).HOOK_SECRET as string;
  const post = (body: unknown, q = "") => SELF.fetch(`http://x/hooks/leads/google${q}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const form = (over: Record<string, unknown> = {}) => ({
    lead_id: "TeSter-123", api_version: "1.0", form_id: 40000000, campaign_id: 12345, google_key: KEY, is_test: false, gcl_id: "gclid-1",
    user_column_data: [
      { column_name: "Full Name", string_value: "Riya Menon", column_id: "FULL_NAME" },
      { column_name: "User Phone", string_value: "+91 98470 11111", column_id: "PHONE_NUMBER" },
      { column_name: "User Email", string_value: "riya@example.com", column_id: "EMAIL" },
      { column_name: "Check-in date", string_value: "12 Jan", column_id: "CHECK_IN_DATE" },
    ], ...over,
  });

  it("sales can log a Google enquiry by hand", async () => {
    const l = await ok("prachi", "POST", "/api/leads", { name: "Caller From Google", phone: "9500000099", source: "google" });
    expect((await sql("SELECT source FROM leads WHERE id = ?", l.id))[0].source).toBe("google");
  });

  it("a Google Ads lead form becomes a Google lead for sales, once", async () => {
    const r = await post(form());
    expect(r.status).toBe(200);
    const res = await r.json() as any;
    const [lead] = await sql("SELECT l.source, l.status, l.notes, l.external_ref, l.assigned_to, g.name, g.phone, g.email FROM leads l JOIN guests g ON g.id = l.guest_id WHERE l.id = ?", res.id);
    expect(lead).toMatchObject({ source: "google", status: "new", external_ref: "gads:TeSter-123", assigned_to: "usr_prachi", name: "Riya Menon", email: "riya@example.com" });
    expect(lead.notes).toContain("check in date: 12 Jan");
    const again = await (await post(form())).json() as any;
    expect(again.duplicate).toBe(true);
  });

  it("refuses a wrong key and records Google's test delivery without a lead", async () => {
    expect((await post(form({ google_key: "wrong" }))).status).toBe(401);
    const n = (await sql("SELECT COUNT(*) AS n FROM leads"))[0].n;
    const t = await (await post(form({ is_test: true, lead_id: "test-2" }))).json() as any;
    expect(t.test).toBe(true);
    expect((await sql("SELECT COUNT(*) AS n FROM leads"))[0].n).toBe(n);
    expect((await sql("SELECT outcome, payload_json FROM hook_deliveries WHERE hook = 'google' ORDER BY rowid DESC LIMIT 1"))[0].outcome).toBe("test");
    expect((await sql("SELECT payload_json FROM hook_deliveries WHERE hook = 'google'")).every((d: any) => !d.payload_json.includes(KEY))).toBe(true);
  });
});
