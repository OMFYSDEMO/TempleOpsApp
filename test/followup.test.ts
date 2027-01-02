import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { seed, ok, api, sql } from "./helpers";
import { runCron } from "../src/cron";

// Follow-up reminders: sales schedules a call-back, AVOS reminds at the time, an undone one is overdue work.
describe("Lead follow-ups", () => {
  beforeAll(async () => { await seed(); });
  let leadId: string;

  it("schedules a follow-up in India time, logs it, and lists it under Follow-ups", async () => {
    leadId = (await ok("prachi", "POST", "/api/leads", { name: "Follow Guest", phone: "9500000111", source: "google" })).id;
    const ist = new Date(Date.now() + 330 * 60000 + 3 * 3_600_000).toISOString().slice(0, 16); // 3 h ahead, India clock
    const r = await ok("prachi", "POST", `/api/leads/${leadId}/follow-up`, { at: ist, note: "send Executive photos" });
    expect(Math.abs(Date.parse(r.follow_up_at) - (Date.now() + 3 * 3_600_000))).toBeLessThan(120_000);
    const list = await ok("prachi", "GET", "/api/leads?status=followup");
    expect(list.leads.map((l: any) => l.id)).toContain(leadId);
    expect((await ok("prachi", "GET", `/api/leads/${leadId}/activity`)).activity[0]).toMatchObject({ kind: "follow_up_set", text: "send Executive photos" });
    expect((await api("prachi", "POST", `/api/leads/${leadId}/follow-up`, { at: "2020-01-01T10:00" })).status).toBe(400);
  });

  it("reminds the salesperson once when due, and shows it in the work queue", async () => {
    await sql("UPDATE leads SET follow_up_at = ? WHERE id = ?", new Date(Date.now() - 60_000).toISOString(), leadId);
    await runCron(env as any);
    await runCron(env as any);
    const n = await sql("SELECT user_id, message FROM notifications WHERE kind = 'lead_follow_up' AND ref_id = ?", leadId);
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ user_id: "usr_prachi" });
    expect(n[0].message).toContain("send Executive photos");
    expect(JSON.stringify(await ok("prachi", "GET", "/api/work"))).toContain(`followup:${leadId}`);
  });

  it("logging the call marks a new lead contacted and sets or clears the next follow-up", async () => {
    const next = new Date(Date.now() + 330 * 60000 + 86_400_000).toISOString().slice(0, 16);
    await ok("prachi", "POST", `/api/leads/${leadId}/follow-up/done`, { outcome: "called, wants 12 Jan", next_at: next, next_note: "confirm dates" });
    const [l] = await sql("SELECT status, follow_up_note, follow_up_notified_at, first_response_at FROM leads WHERE id = ?", leadId);
    expect(l).toMatchObject({ status: "contacted", follow_up_note: "confirm dates", follow_up_notified_at: null });
    expect(l.first_response_at).toBeTruthy();
    expect(JSON.stringify(await ok("prachi", "GET", "/api/work"))).not.toContain(`followup:${leadId}`);
    await ok("prachi", "POST", `/api/leads/${leadId}/follow-up/done`, { outcome: "booked elsewhere" });
    expect((await sql("SELECT follow_up_at FROM leads WHERE id = ?", leadId))[0].follow_up_at).toBeNull();
    expect((await ok("prachi", "GET", `/api/leads/${leadId}/activity`)).activity).toHaveLength(3);
  });

  it("a lost lead drops its follow-up", async () => {
    const id = (await ok("prachi", "POST", "/api/leads", { name: "Lost Guest", phone: "9500000112", source: "phone" })).id;
    await ok("prachi", "POST", `/api/leads/${id}/follow-up`, { at: new Date(Date.now() + 3_600_000).toISOString() });
    await ok("prachi", "POST", `/api/leads/${id}/lost`, { reason: "price" });
    expect((await sql("SELECT follow_up_at FROM leads WHERE id = ?", id))[0].follow_up_at).toBeNull();
    expect((await api("prachi", "POST", `/api/leads/${id}/follow-up`, { at: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(409);
  });
});

describe("Lead search", () => {
  it("finds open and closed leads by name, any phone format, note or reference", async () => {
    const a = (await ok("prachi", "POST", "/api/leads", { name: "Searchable Meera", phone: "9847012345", source: "instagram", notes: "honeymoon, wants sea view" })).id;
    await ok("prachi", "POST", `/api/leads/${a}/lost`, { reason: "price" });
    for (const term of ["meera", "+91 98470 12345", "12345", "honeymoon"]) {
      const r = await ok("prachi", "GET", `/api/leads?q=${encodeURIComponent(term)}`);
      expect(r.leads.map((l: any) => l.id)).toContain(a);
    }
    expect((await ok("prachi", "GET", "/api/leads?q=zzzz-nothing")).leads).toHaveLength(0);
  });
});
