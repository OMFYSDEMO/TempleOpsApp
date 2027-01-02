import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { seed, ok, sql } from "./helpers";
import { createBooking } from "../src/services/bookings";
import { automationActor } from "../src/services/inboxAuto";

/** Bookings AVOS makes itself from emails are credited to the salesperson whose lead it was, or to nobody, never the owner. */
describe("Sales credit on bookings made from emails", () => {
  beforeAll(seed);
  const book = async (name: string, phone: string, checkIn: string, room: string) => {
    const p = (await sql("SELECT * FROM properties LIMIT 1"))[0] as any;
    const bot = await automationActor(env.DB, p.id);
    const r: any = await createBooking(env.DB, bot, p, { guest: { name, phone }, channelCode: "direct", checkIn, checkOut: checkIn.replace(/-(\d\d)$/, (_, d) => `-${String(Number(d) + 1).padStart(2, "0")}`), rooms: [{ roomId: room, nightlyRatePaise: 500000 }], websitePaid: true } as any);
    return (await sql("SELECT salesperson_id FROM bookings WHERE id = ?", r.booking?.id ?? r.id ?? r.bookingId))[0].salesperson_id;
  };
  it("goes to the salesperson who had the guest's enquiry", async () => {
    await ok("prachi", "POST", "/api/leads", { source: "instagram", name: "Yukti Test", phone: "98111 22233" });
    expect(await book("Yukti Test", "+91 98111 22233", "2027-09-10", "loc_r1")).toBe("usr_prachi");
  });
  it("with no enquiry it is left for the owner to credit, not credited to the owner", async () => {
    expect(await book("Walk In Web", "9822200011", "2027-09-14", "loc_r2")).toBeNull();
  });
});
