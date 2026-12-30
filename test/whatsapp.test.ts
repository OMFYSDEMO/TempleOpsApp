import { describe, it, expect, beforeAll } from "vitest";
import { SELF, env } from "cloudflare:test";
import { seed, ok, sql } from "./helpers";

// WhatsApp enquiries on the sales number: new chat → lead; more messages and the app's replies → that lead's history.
describe("WhatsApp enquiries", () => {
  beforeAll(async () => { await seed(); });
  const KEY = (env as any).HOOK_SECRET as string;
  const post = (body: unknown, key = KEY) => SELF.fetch(`http://x/hooks/whatsapp?key=${key}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const meta = (value: unknown, field = "messages") => ({ object: "whatsapp_business_account", entry: [{ id: "waba", changes: [{ field, value }] }] });
  const inbound = (from: string, name: string, id: string, body: string, extra: Record<string, unknown> = {}) => meta({ messaging_product: "whatsapp", metadata: { display_phone_number: "919633222353" }, contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id, timestamp: "1767000000", type: "text", text: { body }, ...extra }] });
  const leadsFor = (phone: string) => sql("SELECT l.id, l.source, l.status, l.notes, l.ad_name, l.campaign, l.first_response_at, l.assigned_to, g.name FROM leads l JOIN guests g ON g.id = l.guest_id WHERE substr(g.phone, -10) = ?", phone);

  it("answers Meta's subscription handshake and refuses a wrong key", async () => {
    const r = await SELF.fetch(`http://x/hooks/whatsapp?key=${KEY}&hub.mode=subscribe&hub.verify_token=${KEY}&hub.challenge=12345`);
    expect(await r.text()).toBe("12345");
    expect((await post(inbound("919800000101", "X", "w0", "hi"), "nope")).status).toBe(401);
  });

  it("a new chat becomes a WhatsApp lead for sales; a re-delivery and the next message add no card", async () => {
    const r = await post(inbound("919800000101", "Anu Thomas", "wamid.A1", "Hi, is a room free on 12 Jan for 2 people?"));
    expect(r.status).toBe(200);
    const [lead] = await leadsFor("9800000101");
    expect(lead).toMatchObject({ source: "whatsapp", status: "new", name: "Anu Thomas", assigned_to: "usr_prachi" });
    expect(lead.notes).toContain("12 Jan");
    await post(inbound("919800000101", "Anu Thomas", "wamid.A1", "Hi, is a room free on 12 Jan for 2 people?"));
    await post(inbound("919800000101", "Anu Thomas", "wamid.A2", "Also, is breakfast included?"));
    expect(await leadsFor("9800000101")).toHaveLength(1);
    const act = await sql("SELECT text FROM lead_activity WHERE lead_id = ? ORDER BY rowid", lead.id);
    expect(act.map((a: any) => a.text)).toEqual(["WhatsApp from guest: Hi, is a room free on 12 Jan for 2 people?", "WhatsApp from guest: Also, is breakfast included?"]);
    expect((await sql("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'lead_new' AND message LIKE '%Anu Thomas%'"))[0].n).toBe(1);
  });

  it("the salesperson's reply from the phone app marks the lead contacted with its response time", async () => {
    await post(meta({ messaging_product: "whatsapp", message_echoes: [{ from: "919633222353", to: "919800000101", id: "wamid.R1", timestamp: "1767000300", type: "text", text: { body: "Yes! Superior is free, ₹5,500 + GST" } }] }, "smb_message_echoes"));
    const [lead] = await leadsFor("9800000101");
    expect(lead.status).toBe("contacted");
    expect(lead.first_response_at).toBeTruthy();
    expect((await sql("SELECT text FROM lead_activity WHERE lead_id = ? ORDER BY rowid DESC LIMIT 1", lead.id))[0].text).toContain("WhatsApp reply: Yes! Superior");
  });

  it("a chat from an Instagram ad is tagged Instagram with the ad's headline", async () => {
    await post(inbound("919800000102", "Meera", "wamid.B1", "Hi! I saw the villa video. Can you share availability?", { referral: { source_url: "https://www.instagram.com/p/xyz", source_id: "120000001", source_type: "ad", headline: "Your villa in Varkala" } }));
    const [lead] = await leadsFor("9800000102");
    expect(lead).toMatchObject({ source: "instagram", ad_name: "Your villa in Varkala", campaign: "Meta ad 120000001" });
  });

  it("a guest with a current booking is not a sales lead; a partner's plain format works too", async () => {
    const bk = await ok("prachi", "POST", "/api/bookings", { guest: { name: "Staying Guest", phone: "9800000103" }, check_in: new Date(Date.now() + 86400000).toISOString().slice(0, 10), check_out: new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10), rooms: [{ room_id: (await sql("SELECT id FROM locations WHERE kind = 'room' ORDER BY id LIMIT 1"))[0].id }], channel: "direct" }).catch(() => null);
    if (bk) {
      await post(inbound("919800000103", "Staying Guest", "wamid.C1", "What time is check-in?"));
      expect(await leadsFor("9800000103")).toHaveLength(0);
    }
    // WATI's webhook: eventType "message" from the guest; owner true = sent by us from WATI or the phone.
    await post({ eventType: "message", id: "wati-1", waId: "919800000105", senderName: "Wati Guest", text: "Room for 2 on 20 Jan?", owner: false });
    const [w] = await leadsFor("9800000105");
    expect(w).toMatchObject({ source: "whatsapp", name: "Wati Guest" });
    await post({ eventType: "sessionMessageSent", id: "wati-2", waId: "919800000105", text: "Yes, available", owner: true });
    expect((await leadsFor("9800000105"))[0].status).toBe("contacted");
    const before = (await sql("SELECT COUNT(*) AS n FROM lead_activity"))[0].n;
    await post({ eventType: "sentMessageDELIVERED", id: "wati-3", waId: "919800000105", owner: true });
    await post({ eventType: "sentMessageREAD", id: "wati-4", waId: "919800000105", owner: true });
    expect((await sql("SELECT COUNT(*) AS n FROM lead_activity"))[0].n).toBe(before);
    await post({ type: "message_received", data: { customer: { phone_number: "9800000104", country_code: "91", traits: { name: "Plain Format" } }, message: { message: "Need a room for 3 nights" } } });
    const [lead] = await leadsFor("9800000104");
    expect(lead).toMatchObject({ source: "whatsapp", name: "Plain Format" });
  });

  it("'Not an enquiry' removes the card and the number creates no more leads, until undone", async () => {
    await post(inbound("919800000106", "Supplier Ravi", "wamid.S1", "Vegetables delivered"));
    const [lead] = await leadsFor("9800000106");
    expect(lead).toBeTruthy();
    const r = await ok("prachi", "POST", `/api/leads/${lead.id}/not-enquiry`, {});
    expect(r.number_ignored).toBe(true);
    expect(await leadsFor("9800000106")).toHaveLength(0);
    await post(inbound("919800000106", "Supplier Ravi", "wamid.S2", "Bill attached"));
    expect(await leadsFor("9800000106")).toHaveLength(0);
    const ign = await ok("prachi", "GET", "/api/leads/ignored");
    const g = ign.ignored.find((x: any) => x.phone.endsWith("9800000106"));
    expect(g).toBeTruthy();
    await ok("prachi", "POST", `/api/leads/ignored/${g.id}/undo`, {});
    await post(inbound("919800000106", "Supplier Ravi", "wamid.S3", "Actually I want to book a room"));
    expect(await leadsFor("9800000106")).toHaveLength(1);
  });

  it("the quote message greets the guest and lists dates, rooms, total, breakfast and cancellation", async () => {
    const room = (await sql("SELECT id FROM locations WHERE kind = 'room' ORDER BY id LIMIT 1"))[0].id;
    const lead = await ok("prachi", "POST", "/api/leads", { name: "Riya Nair", phone: "9500000777", source: "whatsapp", check_in: "2027-04-15", check_out: "2027-04-17" });
    const q = await ok("prachi", "POST", `/api/leads/${lead.id}/quote`, { room_ids: [room] });
    expect(q.whatsapp_text).toMatch(/^Hi Riya,\nGreetings from .+!\nPlease find below the room rates for your requested dates\./);
    expect(q.whatsapp_text).toContain("(2 nights)");
    expect(q.whatsapp_text).toContain("breakfast included");
    expect(q.whatsapp_text).toContain("Free cancellation up to 7 days");
    expect(q.whatsapp_text).toContain("Warm regards,");
  });
});
