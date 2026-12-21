import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { seed, ok, api, sql } from "./helpers";
import { Batch } from "../src/db";
import { runTomorrowBrief, tomorrowBrief } from "../src/services/brief";

const day = (offset: number) => new Date(Date.now() + 5.5 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);

describe("Tomorrow's arrivals for the front desk", () => {
  beforeAll(seed);
  const tomorrow = day(1);

  it("lists tomorrow's arrivals with room, guests, channel, what to collect and Form C; and who leaves", async () => {
    const direct = await ok("shaji", "POST", "/api/bookings", { guest_name: "Brief Direct", guest_phone: "9411000001", channel_code: "direct", check_in: tomorrow, check_out: day(3), adults: 2, children: 1, rooms: [{ room_id: "loc_r3", nightly_rate_paise: 600000 }] });
    await ok("sindhu", "POST", "/api/payments", { booking_id: direct.booking.id, method: "cash", amount_paise: 100000 });
    await ok("shaji", "POST", "/api/bookings", { guest_name: "Brief Ota", guest_phone: "9411000002", channel_code: "booking_com", check_in: tomorrow, check_out: day(2), rooms: [{ room_id: "loc_r2", nightly_rate_paise: 900000 }] });
    const leaving = await ok("shaji", "POST", "/api/bookings", { guest_name: "Brief Leaver", guest_phone: "9411000003", channel_code: "direct", check_in: day(-1), check_out: tomorrow, rooms: [{ room_id: "loc_r1", nightly_rate_paise: 500000 }] });
    await sql("UPDATE bookings SET guest_nationality = 'foreign' WHERE id = ?", direct.booking.id);
    void leaving;
    const r = await ok("sindhu", "GET", "/api/bookings/frontdesk/tomorrow");
    expect(r.date).toBe(tomorrow);
    const names = r.arrivals.map((a: any) => a.guest_name);
    expect(names).toEqual(expect.arrayContaining(["Brief Direct", "Brief Ota"]));
    const d = r.arrivals.find((a: any) => a.guest_name === "Brief Direct");
    expect(d).toMatchObject({ adults: 2, children: 1, nights: 2, foreign: true });
    expect(d.balance_paise).toBeGreaterThan(0);
    expect(r.arrivals.find((a: any) => a.guest_name === "Brief Ota").balance_paise).toBe(0);
    expect(r.departures.map((a: any) => a.guest_name)).toContain("Brief Leaver");
    expect(r.text).toMatch(/Tomorrow/);
    expect(r.text).toMatch(/Brief Direct · .* · 2 nights · 2A\+1C · Direct/);
    expect(r.text).toMatch(/passport \+ visa, Form C/);
    expect(r.text).toMatch(/Brief Ota .*\n\s+paid to OTA/);
    // Sales can read it too; the accountant cannot.
    expect((await api("prachi", "GET", "/api/bookings/frontdesk/tomorrow")).status).toBe(200);
    expect((await api("ca", "GET", "/api/bookings/frontdesk/tomorrow")).status).toBe(403);
  });

  it("from 6 PM the front desk is told once a day; before 6 PM nothing", async () => {
    const [p] = await sql("SELECT * FROM properties WHERE id = 'prop_meadows'");
    const todayIst = day(0);
    const at = (hhmm: string) => new Date(`${todayIst}T${hhmm}:00+05:30`);
    const send = async (when: Date) => { const b = new Batch(env.DB, null); await runTomorrowBrief(env.DB, p, b, when); if (b.size) await b.run(); };
    await send(at("17:55"));
    expect(await sql("SELECT * FROM notifications WHERE kind = 'arrivals_brief'")).toHaveLength(0);
    await send(at("18:00"));
    await send(at("18:05"));
    const n = await sql("SELECT n.message, n.ref_id, u.role FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.kind = 'arrivals_brief'");
    expect(n.length).toBeGreaterThan(0);
    expect(n.every((x: any) => x.role === "property" && x.ref_id === tomorrow)).toBe(true);
    expect(new Set(n.map((x: any) => x.ref_id)).size).toBe(1);
    const users = await sql("SELECT COUNT(*) AS c FROM users WHERE role = 'property' AND active = 1");
    expect(n).toHaveLength(users[0].c);
    expect(n[0].message).toMatch(/arrivals?, \d+ departures?/);
    expect((await tomorrowBrief(env.DB, p)).date).toBe(tomorrow);
  });
});
