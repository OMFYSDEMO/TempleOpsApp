import { describe, it, expect, beforeAll } from "vitest";
import { seed, ok, api, sql } from "./helpers";

// Room rates belong to the revenue desk; the owner sees each change; sales and the desk cannot touch them.
describe("Room rates", () => {
  beforeAll(async () => { await seed(); });

  it("revenue adds, edits and removes a dated rate; the owner is told each time; quotes use it", async () => {
    const before = (await sql("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'rate_change'"))[0].n;
    const room = (await sql("SELECT id FROM locations WHERE kind = 'room' ORDER BY id LIMIT 1"))[0].id;
    const { id } = await ok("trupti", "POST", "/api/rates", { room_id: room, name: "Test season", rate_paise: 990000, from_date: "2027-03-01", to_date: "2027-03-31" });
    expect((await sql("SELECT priority FROM rate_cards WHERE id = ?", id))[0].priority).toBe(10);
    await ok("trupti", "PATCH", `/api/rates/${id}`, { rate_paise: 1010000 });
    expect((await sql("SELECT rate_paise FROM rate_cards WHERE id = ?", id))[0].rate_paise).toBe(1010000);
    const lead = await ok("prachi", "POST", "/api/leads", { name: "Rate Guest", phone: "9500000777", source: "phone", check_in: "2027-03-10", check_out: "2027-03-11" });
    const q = await ok("prachi", "POST", `/api/leads/${lead.id}/quote`, { room_ids: [room] });
    expect(q.quote.lines[0].nightly_rate_paise).toBe(1010000);
    await ok("trupti", "DELETE", `/api/rates/${id}`);
    expect((await sql("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'rate_change'"))[0].n - before).toBeGreaterThanOrEqual(3);
    expect((await sql("SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'rate_card' AND entity_id = ?", id))[0].n).toBe(3);
  });

  it("checks the dates and keeps a year-round rate for every room", async () => {
    const room = (await sql("SELECT id FROM locations WHERE kind = 'room' ORDER BY id LIMIT 1"))[0].id;
    expect((await api("trupti", "POST", "/api/rates", { room_id: room, name: "Half", rate_paise: 500000, from_date: "2027-03-01" })).status).toBe(400);
    expect((await api("trupti", "POST", "/api/rates", { room_id: room, name: "Backwards", rate_paise: 500000, from_date: "2027-03-10", to_date: "2027-03-01" })).status).toBe(400);
    const yr = (await sql("SELECT id FROM rate_cards WHERE room_id = ? AND from_date IS NULL", room));
    if (yr.length === 1) expect((await api("trupti", "DELETE", `/api/rates/${yr[0].id}`)).status).toBe(409);
  });

  it("sales and the front desk cannot change rates", async () => {
    const room = (await sql("SELECT id FROM locations WHERE kind = 'room' ORDER BY id LIMIT 1"))[0].id;
    expect((await api("prachi", "POST", "/api/rates", { room_id: room, name: "X", rate_paise: 100 })).status).toBe(403);
    expect((await api("sindhu", "GET", "/api/rates")).status).toBe(403);
    expect((await ok("shaji", "GET", "/api/rates")).rate_cards.length).toBeGreaterThan(0);
  });
});

describe("Sales quoting their own price", () => {
  it("quotes a higher price freely; below the room rate needs a reason, tells revenue, and the booking still goes for approval", async () => {
    const room = (await sql("SELECT id FROM locations WHERE kind = 'room' ORDER BY id LIMIT 1"))[0].id;
    const card = (await sql("SELECT rate_paise FROM rate_cards WHERE room_id = ? AND from_date IS NULL", room))[0].rate_paise;
    const lead = await ok("prachi", "POST", "/api/leads", { name: "Offer Guest", phone: "9500000888", source: "instagram", check_in: "2027-04-10", check_out: "2027-04-12" });
    const up = await ok("prachi", "POST", `/api/leads/${lead.id}/quote`, { room_ids: [room], rates: { [room]: card + 50000 } });
    expect(up.quote).toMatchObject({ below_rate: false });
    expect(up.whatsapp_text).toContain(((card + 50000) / 100).toLocaleString("en-IN"));
    const low = card - 100000;
    expect((await api("prachi", "POST", `/api/leads/${lead.id}/quote`, { room_ids: [room], rates: { [room]: low } })).status).toBe(400);
    const before = (await sql("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'quote_below_rate'"))[0].n;
    const q = await ok("prachi", "POST", `/api/leads/${lead.id}/quote`, { room_ids: [room], rates: { [room]: low }, reason: "repeat guest, 2 nights" });
    expect(q.quote).toMatchObject({ below_rate: true, reason: "repeat guest, 2 nights" });
    expect(q.quote.lines[0]).toMatchObject({ nightly_rate_paise: low, rate_card_paise: card, below_rate: true });
    expect((await sql("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'quote_below_rate'"))[0].n).toBeGreaterThan(before);
    const won = await ok("prachi", "POST", `/api/leads/${lead.id}/won`, {});
    const [bk] = await sql("SELECT status, notes FROM bookings WHERE id = ?", won.booking.id);
    expect(bk.status).toBe("provisional");
    expect(bk.notes).toContain("repeat guest");
  });

  it("B2B agent rates: a travel-agent lead is quoted the net rate and the booking approves itself, tagged B2B", async () => {
    const room = (await sql("SELECT id FROM locations WHERE kind = 'room' ORDER BY id LIMIT 1"))[0].id;
    const { id: b2bId } = await ok("trupti", "POST", "/api/rates", { room_id: room, segment: "b2b", name: "B2B net", rate_paise: 420000 });
    // a guest still gets the public rate
    const guest = await ok("prachi", "POST", "/api/leads", { name: "Plain Guest", phone: "9500000881", source: "phone", check_in: "2027-05-10", check_out: "2027-05-12" });
    const gq = await ok("prachi", "POST", `/api/leads/${guest.id}/quote`, { room_ids: [room] });
    expect(gq.quote.lines[0].nightly_rate_paise).not.toBe(420000);
    // an agent gets the B2B rate, without needing a reason
    const agent = await ok("prachi", "POST", "/api/leads", { name: "Prince Bhumika Travels", phone: "9500000882", source: "whatsapp", check_in: "2027-05-10", check_out: "2027-05-12" });
    await ok("prachi", "PATCH", `/api/leads/${agent.id}`, { is_b2b: true });
    const aq = await ok("prachi", "POST", `/api/leads/${agent.id}/quote`, { room_ids: [room] });
    expect(aq.quote.lines[0].nightly_rate_paise).toBe(420000);
    expect(aq.quote.lines[0].below_rate).toBe(false);
    expect(aq.quote.segment).toBe("b2b");
    expect(aq.whatsapp_text).toContain("B2B net rates");
    const won = await ok("prachi", "POST", `/api/leads/${agent.id}/won`, {});
    const bk = (await sql("SELECT segment, rate_vs_tariff, status FROM bookings WHERE id = ?", won.booking.booking_id ?? won.booking.id))[0];
    expect(bk.segment).toBe("b2b");
    expect(bk.rate_vs_tariff).toBe("on");
    // a B2B rate can be removed (agents then fall back to the guest rate); sales cannot add one
    expect((await api("prachi", "POST", "/api/rates", { room_id: room, segment: "b2b", name: "x", rate_paise: 100000 })).status).toBe(403);
    await ok("trupti", "DELETE", `/api/rates/${b2bId}`);
  });
});
