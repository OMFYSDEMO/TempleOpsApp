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
