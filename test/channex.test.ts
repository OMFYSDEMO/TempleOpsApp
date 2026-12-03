import { env } from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { seed, ok, api, sql } from "./helpers";
import { loadProperty } from "../src/db";
import { addDays, todayIn } from "../src/domain/dates";
import { channexEnabled, ChannexClient, CHANNEX_STAGING_URL } from "../src/services/channex/client";
import { collapse, runChannexSync, nightlyRate } from "../src/services/channex/sync";

/**
 * Channex channel manager, against a mocked Channex API: nothing here reaches the network.
 * Room types in the mock: TYPE_A = R1 Deluxe + R2 Premium (rate plan PLAN_A), TYPE_B = R3 Superior (PLAN_B).
 */
const CHX_PROP = "11111111-1111-4111-8111-111111111111";
const TYPE_A = "aaaaaaaa-0000-4000-8000-00000000000a", PLAN_A = "aaaaaaaa-0000-4000-8000-0000000000pa";
const TYPE_B = "bbbbbbbb-0000-4000-8000-00000000000b", PLAN_B = "bbbbbbbb-0000-4000-8000-0000000000pb";
const ON = { ...env, CHANNEX_ENABLED: "1", CHANNEX_API_KEY: "test-key-not-real" };

type Call = { method: string; url: string; path: string; headers: Record<string, string>; body: any };

/** A fake Channex: a queue of feed pages, and a record of every call. */
function fakeChannex(opts: { feed?: any[][]; ackStatus?: number } = {}) {
  const calls: Call[] = [];
  const feed = [...(opts.feed ?? [])];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/api\/v1/, "");
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    calls.push({ method: init?.method ?? "GET", url, path, headers, body: init?.body ? JSON.parse(String(init.body)) : null });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (path === "/booking_revisions/feed") {
      const page = feed.shift() ?? [];
      return json(200, { data: page.map((a) => ({ type: "booking_revision", id: a.id, attributes: a })), meta: { total: page.length, page: 1, limit: 100 } });
    }
    if (/^\/booking_revisions\/[^/]+\/ack$/.test(path)) return json(opts.ackStatus ?? 200, { meta: { message: "Success" } });
    if (path === "/availability" || path === "/restrictions") return json(200, { data: [{ id: "task", type: "task" }], meta: { message: "Success", warnings: [] } });
    return json(404, { errors: { code: "not_found" } });
  };
  return { calls, fetchImpl, of: (p: string) => calls.filter((c) => c.path === p) };
}

let n = 0;
function revision(over: Partial<Record<string, any>> = {}) {
  n++;
  const arrival = over.arrival_date ?? "2027-02-10", departure = over.departure_date ?? "2027-02-12";
  return {
    id: `rev-${n}-${Math.random().toString(36).slice(2, 8)}`, property_id: CHX_PROP, booking_id: over.booking_id ?? `chx-bkg-${n}`,
    unique_id: `BDC-${9000 + n}`, ota_reservation_code: `${9000 + n}`, ota_name: "Booking.com", status: "new",
    arrival_date: arrival, departure_date: departure, amount: "13000.00", currency: "INR",
    customer: { name: "Asha", surname: `Menon${n}`, mail: `asha${n}@example.com`, phone: `98470${String(10000 + n)}` },
    occupancy: { adults: 2, children: 0, infants: 0 },
    rooms: [{ room_type_id: TYPE_A, rate_plan_id: PLAN_A, amount: "13000.00", checkin_date: arrival, checkout_date: departure, days: { [arrival]: "6500.00", [addDays(arrival, 1)]: "6500.00" }, occupancy: { adults: 2, children: 0 } }],
    ...over,
  };
}

const property = () => loadProperty(env.DB, "prop_meadows");
const sync = async (fake: ReturnType<typeof fakeChannex>, o: { bookingsOnly?: boolean; force?: boolean } = {}) => runChannexSync(ON as any, await property(), { fetchImpl: fake.fetchImpl as any, ...o });

describe("Channex channel manager", () => {
  beforeAll(async () => {
    await seed();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO channex_settings (property_id, channex_property_id, enabled, sync_days) VALUES ('prop_meadows', ?, 1, 10)").bind(CHX_PROP),
      env.DB.prepare("INSERT INTO channex_room_map (property_id, room_id, room_type_id, rate_plan_id) VALUES ('prop_meadows','loc_r1',?,?), ('prop_meadows','loc_r2',?,?), ('prop_meadows','loc_r3',?,?)").bind(TYPE_A, PLAN_A, TYPE_A, PLAN_A, TYPE_B, PLAN_B),
    ]);
  });
  beforeEach(async () => { await env.DB.prepare("UPDATE channex_settings SET last_availability_hash = NULL, last_rates_hash = NULL WHERE property_id = 'prop_meadows'").run(); });

  describe("feature flag", () => {
    it("is off unless the flag is set AND the API key secret is present", () => {
      expect(channexEnabled({ CHANNEX_ENABLED: "", CHANNEX_API_KEY: "k" })).toBe(false);
      expect(channexEnabled({ CHANNEX_ENABLED: "1", CHANNEX_API_KEY: "" })).toBe(false);
      expect(channexEnabled({ CHANNEX_ENABLED: "1", CHANNEX_API_KEY: "k" })).toBe(true);
      expect(channexEnabled({ CHANNEX_ENABLED: "true", CHANNEX_API_KEY: "k" })).toBe(true);
    });
    it("with the flag off, the settings API and the webhook are not there, and a sync does nothing", async () => {
      expect((await api("shaji", "GET", "/api/channex")).status).toBe(404);
      expect((await api(null, "POST", "/hooks/channex?key=test-hook-key", { event: "booking" })).status).toBe(404);
      const fake = fakeChannex();
      const r = await runChannexSync(env as any, await property(), { fetchImpl: fake.fetchImpl as any });
      expect(r).toEqual({ skipped: "Channex integration is off" });
      expect(fake.calls).toHaveLength(0);
    });
    it("refuses to build a client without a key, and defaults to Channex staging", async () => {
      expect(() => new ChannexClient("")).toThrow(/CHANNEX_API_KEY/);
      const fake = fakeChannex();
      await new ChannexClient("k", undefined, fake.fetchImpl as any).ack("x");
      expect(fake.calls[0].url).toBe(`${CHANNEX_STAGING_URL}/booking_revisions/x/ack`);
    });
  });

  it("collapses equal consecutive days into ranges", () => {
    const ds = ["2027-01-01", "2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05"];
    const v: Record<string, number | null> = { "2027-01-01": 2, "2027-01-02": 2, "2027-01-03": 1, "2027-01-04": null, "2027-01-05": 1 };
    expect(collapse(ds, (d) => v[d])).toEqual([
      { date_from: "2027-01-01", date_to: "2027-01-02", value: 2 },
      { date_from: "2027-01-03", date_to: "2027-01-03", value: 1 },
      { date_from: "2027-01-05", date_to: "2027-01-05", value: 1 },
    ]);
  });

  it("takes GST out of an inclusive Channex price when the property says prices include it", async () => {
    const p = await property();
    const room = { room_type_id: TYPE_A, rate_plan_id: PLAN_A, amount: "10500.00", checkin_date: "2027-02-01", checkout_date: "2027-02-03", days: { "2027-02-01": "5250.00", "2027-02-02": "5250.00" } };
    expect(nightlyRate(room, 2, p, false)).toBe(525000);
    // GST applies only once the property has a GSTIN: the seed has none, so the inclusive price is the ex-GST price.
    expect(nightlyRate(room, 2, p, true)).toBe(525000);
    expect(nightlyRate({ ...room, days: null }, 2, { ...p, gstin: "32ABCDE1234F1Z5" }, true)).toBe(500000);
  });

  it("pushes free rooms per room type and the tariff per rate plan, with the API key header, then only when something changed", async () => {
    const p = await property();
    const today = todayIn(p.timezone);
    const ci = addDays(today, 2), co = addDays(today, 4);
    await ok("prachi", "POST", "/api/bookings", { guest_name: "Walk In", guest_phone: "9400009901", channel_code: "direct", check_in: ci, check_out: co, rooms: [{ room_id: "loc_r1", nightly_rate_paise: 600000 }] });

    const fake = fakeChannex();
    await sync(fake);
    const [av] = fake.of("/availability");
    expect(av.method).toBe("POST");
    expect(av.headers["user-api-key"]).toBe("test-key-not-real");
    const a = av.body.values.filter((v: any) => v.room_type_id === TYPE_A);
    expect(a).toEqual([
      { property_id: CHX_PROP, room_type_id: TYPE_A, date_from: today, date_to: addDays(today, 1), availability: 2 },
      { property_id: CHX_PROP, room_type_id: TYPE_A, date_from: ci, date_to: addDays(co, -1), availability: 1 },
      { property_id: CHX_PROP, room_type_id: TYPE_A, date_from: co, date_to: addDays(today, 9), availability: 2 },
    ]);
    expect(av.body.values.filter((v: any) => v.room_type_id === TYPE_B)).toEqual([{ property_id: CHX_PROP, room_type_id: TYPE_B, date_from: today, date_to: addDays(today, 9), availability: 1 }]);
    const [rs] = fake.of("/restrictions");
    const planA = rs.body.values.filter((v: any) => v.rate_plan_id === PLAN_A);
    expect(planA.length).toBeGreaterThan(0);
    // R1 Deluxe is PLAN_A's first room: ₹6,000 standard, ₹7,000 in the peak window.
    for (const v of planA) expect(["6000.00", "7000.00"]).toContain(v.rate);
    expect(rs.body.values.find((v: any) => v.rate_plan_id === PLAN_B && v.date_from === today).rate).toMatch(/^(5500|6500)\.00$/);

    // Nothing changed: no second push.
    const again = fakeChannex();
    await sync(again);
    expect(again.of("/availability")).toHaveLength(0);
    expect(again.of("/restrictions")).toHaveLength(0);
    // force pushes anyway.
    const forced = fakeChannex();
    await sync(forced, { force: true });
    expect(forced.of("/availability")).toHaveLength(1);
  });

  it("a new OTA booking becomes an AVOS reservation, its contact details saved before the revision is acked", async () => {
    const rev = revision();
    const fake = fakeChannex({ feed: [[rev]] });
    await sync(fake, { bookingsOnly: true });
    const [bk] = await sql("SELECT b.*, c.code AS channel, g.name AS guest, g.phone, g.email FROM bookings b JOIN channels c ON c.id = b.channel_id JOIN guests g ON g.id = b.guest_id WHERE b.external_ref = ?", rev.ota_reservation_code);
    expect(bk).toMatchObject({ channel: "booking_com", status: "approved", check_in: "2027-02-10", check_out: "2027-02-12", guest: rev.customer.name + " " + rev.customer.surname, email: rev.customer.mail, inbox_item_id: `channex:${rev.id}` });
    const rooms = await sql("SELECT room_id, nightly_rate_paise FROM booking_rooms WHERE booking_id = ?", bk.id);
    expect(rooms).toHaveLength(1);
    expect(["loc_r1", "loc_r2"]).toContain(rooms[0].room_id);
    expect(rooms[0].nightly_rate_paise).toBe(650000);
    expect(await sql("SELECT COUNT(*) AS n FROM room_nights WHERE booking_id = ?", bk.id)).toEqual([{ n: 2 }]);
    const [row] = await sql("SELECT result, booking_id, acked_at FROM channex_revisions WHERE id = ?", rev.id);
    expect(row.result).toBe("booked");
    expect(row.booking_id).toBe(bk.id);
    expect(row.acked_at).toBeTruthy();
    expect(fake.of(`/booking_revisions/${rev.id}/ack`)).toHaveLength(1);
    // An OTA booking that arrived through Channex needs no "close it out in STAAH" reminder.
    expect(await sql("SELECT id FROM staah_closeouts WHERE booking_id = ?", bk.id)).toHaveLength(0);
  });

  it("a modification moves the AVOS booking; a cancellation cancels it and frees the rooms", async () => {
    const first = revision({ arrival_date: "2027-03-01", departure_date: "2027-03-03" });
    await sync(fakeChannex({ feed: [[first]] }), { bookingsOnly: true });
    const [{ booking_id }] = await sql("SELECT booking_id FROM channex_bookings WHERE channex_booking_id = ?", first.booking_id);

    const moved = revision({ booking_id: first.booking_id, status: "modified", arrival_date: "2027-03-02", departure_date: "2027-03-05", unique_id: first.unique_id, ota_reservation_code: first.ota_reservation_code });
    moved.rooms[0].days = { "2027-03-02": "6500.00", "2027-03-03": "6500.00", "2027-03-04": "6500.00" };
    await sync(fakeChannex({ feed: [[moved]] }), { bookingsOnly: true });
    const [bk] = await sql("SELECT status, check_in, check_out, nights, notes FROM bookings WHERE id = ?", booking_id);
    expect(bk).toMatchObject({ status: "approved", check_in: "2027-03-02", check_out: "2027-03-05", nights: 3 });
    expect(bk.notes).toContain("via Channex");
    expect((await sql("SELECT result FROM channex_revisions WHERE id = ?", moved.id))[0].result).toBe("amended");

    const cancelled = revision({ booking_id: first.booking_id, status: "cancelled", arrival_date: "2027-03-02", departure_date: "2027-03-05", unique_id: first.unique_id, ota_reservation_code: first.ota_reservation_code });
    await sync(fakeChannex({ feed: [[cancelled]] }), { bookingsOnly: true });
    expect((await sql("SELECT status, cancel_reason FROM bookings WHERE id = ?", booking_id))[0]).toEqual({ status: "cancelled", cancel_reason: "Booking.com cancellation via Channex" });
    expect(await sql("SELECT * FROM room_nights WHERE booking_id = ?", booking_id)).toHaveLength(0);
  });

  it("an OTA AVOS does not know goes to the revenue desk to review, and is still acked", async () => {
    const rev = revision({ ota_name: "Hostelworld" });
    const fake = fakeChannex({ feed: [[rev]] });
    await sync(fake, { bookingsOnly: true });
    const [row] = await sql("SELECT result, note, booking_id FROM channex_revisions WHERE id = ?", rev.id);
    expect(row.result).toBe("needs_review");
    expect(row.note).toContain("Hostelworld");
    expect(row.booking_id).toBeNull();
    expect(fake.of(`/booking_revisions/${rev.id}/ack`)).toHaveLength(1);
    const notes = await sql("SELECT kind FROM notifications WHERE kind = 'channex_review' AND user_id = 'usr_trupti'");
    expect(notes.length).toBeGreaterThan(0);
  });

  it("no free room of the type: flagged as a possible overbooking, nothing double-booked", async () => {
    await ok("prachi", "POST", "/api/bookings", { guest_name: "Superior Taken", guest_phone: "9400009902", channel_code: "direct", check_in: "2027-04-01", check_out: "2027-04-03", rooms: [{ room_id: "loc_r3", nightly_rate_paise: 550000 }] });
    const rev = revision({ arrival_date: "2027-04-02", departure_date: "2027-04-03" });
    rev.rooms = [{ room_type_id: TYPE_B, rate_plan_id: PLAN_B, amount: "5500.00", checkin_date: "2027-04-02", checkout_date: "2027-04-03", days: { "2027-04-02": "5500.00" }, occupancy: { adults: 2, children: 0 } }];
    await sync(fakeChannex({ feed: [[rev]] }), { bookingsOnly: true });
    const [row] = await sql("SELECT result, note FROM channex_revisions WHERE id = ?", rev.id);
    expect(row).toMatchObject({ result: "needs_review" });
    expect(row.note).toMatch(/overbooking/);
  });

  it("a booking already in AVOS under the same OTA reference (e.g. from a STAAH email) is linked, not booked twice", async () => {
    const made = await ok("prachi", "POST", "/api/bookings", { guest_name: "Email First", guest_phone: "9400009903", channel_code: "booking_com", external_ref: "BK-77001", check_in: "2027-05-01", check_out: "2027-05-02", rooms: [{ room_id: "loc_r4", nightly_rate_paise: 700000 }] });
    const rev = revision({ ota_reservation_code: "BK-77001", arrival_date: "2027-05-01", departure_date: "2027-05-02" });
    await sync(fakeChannex({ feed: [[rev]] }), { bookingsOnly: true });
    expect((await sql("SELECT result, booking_id FROM channex_revisions WHERE id = ?", rev.id))[0]).toEqual({ result: "linked", booking_id: made.booking.id });
    expect(await sql("SELECT id FROM bookings WHERE external_ref = 'BK-77001'")).toHaveLength(1);
  });

  it("a booking in another currency waits for a person", async () => {
    const rev = revision({ currency: "GBP", arrival_date: "2027-06-01", departure_date: "2027-06-02" });
    await sync(fakeChannex({ feed: [[rev]] }), { bookingsOnly: true });
    expect((await sql("SELECT result, note FROM channex_revisions WHERE id = ?", rev.id))[0]).toMatchObject({ result: "needs_review", note: expect.stringContaining("GBP") });
  });

  it("an ack that fails leaves the revision for Channex to re-send; the re-send is acked without booking twice", async () => {
    const rev = revision({ arrival_date: "2027-07-01", departure_date: "2027-07-03" });
    rev.rooms[0].days = { "2027-07-01": "6500.00", "2027-07-02": "6500.00" };
    await sync(fakeChannex({ feed: [[rev]], ackStatus: 500 }), { bookingsOnly: true });
    expect((await sql("SELECT acked_at FROM channex_revisions WHERE id = ?", rev.id))[0].acked_at).toBeNull();
    const retry = fakeChannex({ feed: [[rev]] });
    await sync(retry, { bookingsOnly: true });
    expect(retry.of(`/booking_revisions/${rev.id}/ack`)).toHaveLength(1);
    expect(await sql("SELECT id FROM bookings WHERE external_ref = ?", rev.ota_reservation_code)).toHaveLength(1);
  });

  it("a Channex error is kept on the settings row for the owner to see", async () => {
    const fake = { fetchImpl: async () => new Response(JSON.stringify({ errors: { code: "unauthorized" } }), { status: 401 }) };
    await expect(runChannexSync(ON as any, await property(), { fetchImpl: fake.fetchImpl as any })).rejects.toThrow(/401/);
    expect((await sql("SELECT last_error FROM channex_settings WHERE property_id = 'prop_meadows'"))[0].last_error).toContain("401");
  });
});
