import { newRouter, requireCap, body, str, int, paise, optDate } from "../app";
import { Batch, HttpError, all, one, id } from "../db";
import { notifyRole } from "../services/notify";

/**
 * Room rates (the tariff card): the price AVOS quotes and the line below which a direct booking needs approval.
 * The revenue desk owns them, the owner sees every change. Prices on STAAH and the OTAs are set there, not here.
 */
const r = newRouter();
r.use("*", requireCap("rates"));

const inr = (p: number) => `₹${(p / 100).toLocaleString("en-IN")}`;

r.get("/", async (c) => {
  const p = c.get("property");
  const cards = await all(c.env.DB, "SELECT rc.id, rc.room_id, l.name AS room_name, rc.name, rc.rate_paise, rc.from_date, rc.to_date, rc.priority, rc.segment FROM rate_cards rc JOIN locations l ON l.id = rc.room_id WHERE rc.property_id = ? ORDER BY l.name, rc.priority, rc.from_date", p.id);
  return c.json({ rate_cards: cards });
});

function readCard(x: any, partial: boolean) {
  const out: Record<string, unknown> = {};
  if (!partial || x.name !== undefined) out.name = str(x.name, "name", { max: 40 }).trim();
  if (!partial || x.rate_paise !== undefined) out.rate_paise = paise(x.rate_paise, "rate_paise");
  if (!partial || x.from_date !== undefined) out.from_date = optDate(x.from_date, "from_date");
  if (!partial || x.to_date !== undefined) out.to_date = optDate(x.to_date, "to_date");
  if (!partial || x.priority !== undefined) out.priority = int(x.priority ?? 0, "priority", { min: 0, max: 100, optional: true });
  return out;
}
function checkDates(from: unknown, to: unknown) {
  if (!!from !== !!to) throw new HttpError(400, "give both From and To dates, or neither for a year-round rate");
  if (from && to && String(from) > String(to)) throw new HttpError(400, "From must be on or before To");
}
async function tellOwner(b: Batch, actor: any, propertyId: string, msg: string) {
  if (actor?.role !== "owner") await notifyRole(b, propertyId, "owner", "rate_change", `${actor?.name ?? "Someone"}: ${msg}`, { kind: "rates", id: "rates" });
}

r.post("/", async (c) => {
  const p = c.get("property"); const actor = c.get("actor"); const x = await body(c);
  const room = await one<{ id: string; name: string }>(c.env.DB, "SELECT id, name FROM locations WHERE id = ? AND property_id = ? AND kind = 'room'", str(x.room_id, "room_id"), p.id);
  if (!room) throw new HttpError(400, "unknown room");
  const v = readCard(x, false);
  const segment = x.segment === "b2b" ? "b2b" : "public"; // b2b = travel agent net rate
  if (v.priority === 0 && v.from_date) v.priority = 10; // a dated rate overrides the year-round one unless told otherwise
  checkDates(v.from_date, v.to_date);
  const rid = id("rc");
  const b = new Batch(c.env.DB, actor);
  b.add("INSERT INTO rate_cards (id, property_id, room_id, name, rate_paise, from_date, to_date, priority, segment) VALUES (?,?,?,?,?,?,?,?,?)", rid, p.id, room.id, v.name, v.rate_paise, v.from_date, v.to_date, v.priority, segment);
  b.audit("rate_card.create", "rate_card", rid, null, { room: room.name, segment, ...v });
  await tellOwner(b, actor, p.id, `added ${room.name}${segment === "b2b" ? " B2B" : ""} ${v.name} ${inr(v.rate_paise as number)}${v.from_date ? ` (${v.from_date} → ${v.to_date})` : " (year-round)"}`);
  await b.run();
  return c.json({ id: rid }, 201);
});

r.patch("/:id", async (c) => {
  const p = c.get("property"); const actor = c.get("actor"); const x = await body(c);
  const cur = await one<any>(c.env.DB, "SELECT rc.*, l.name AS room_name FROM rate_cards rc JOIN locations l ON l.id = rc.room_id WHERE rc.id = ? AND rc.property_id = ?", c.req.param("id"), p.id);
  if (!cur) throw new HttpError(404, "rate not found");
  const v = readCard(x, true);
  if (!Object.keys(v).length) throw new HttpError(400, "nothing to update");
  checkDates("from_date" in v ? v.from_date : cur.from_date, "to_date" in v ? v.to_date : cur.to_date);
  const b = new Batch(c.env.DB, actor);
  b.add(`UPDATE rate_cards SET ${Object.keys(v).map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...Object.values(v), cur.id);
  b.audit("rate_card.update", "rate_card", cur.id, Object.fromEntries(Object.keys(v).map((k) => [k, cur[k]])), v);
  const parts = [v.rate_paise !== undefined && v.rate_paise !== cur.rate_paise ? `${inr(cur.rate_paise)} → ${inr(v.rate_paise as number)}` : null,
    ("from_date" in v || "to_date" in v) ? `dates ${v.from_date ?? cur.from_date ?? "—"} → ${v.to_date ?? cur.to_date ?? "—"}` : null].filter(Boolean).join(", ");
  await tellOwner(b, actor, p.id, `changed ${cur.room_name}${cur.segment === "b2b" ? " B2B" : ""} ${cur.name}${parts ? `: ${parts}` : ""}`);
  await b.run();
  return c.json({ ok: true });
});

r.delete("/:id", async (c) => {
  const p = c.get("property"); const actor = c.get("actor");
  const cur = await one<any>(c.env.DB, "SELECT rc.*, l.name AS room_name FROM rate_cards rc JOIN locations l ON l.id = rc.room_id WHERE rc.id = ? AND rc.property_id = ?", c.req.param("id"), p.id);
  if (!cur) throw new HttpError(404, "rate not found");
  if (!cur.from_date && cur.segment !== "b2b") { // a B2B rate may go: agents then get the public rate
    const others = await one<{ n: number }>(c.env.DB, "SELECT COUNT(*) AS n FROM rate_cards WHERE property_id = ? AND room_id = ? AND from_date IS NULL AND segment = 'public' AND id <> ?", p.id, cur.room_id, cur.id);
    if (!others?.n) throw new HttpError(409, `${cur.room_name} needs a year-round rate; edit it instead of removing it`);
  }
  const b = new Batch(c.env.DB, actor);
  b.add("DELETE FROM rate_cards WHERE id = ? AND property_id = ?", cur.id, p.id);
  b.audit("rate_card.delete", "rate_card", cur.id, { room: cur.room_name, name: cur.name, rate_paise: cur.rate_paise, from_date: cur.from_date, to_date: cur.to_date }, null);
  await tellOwner(b, actor, p.id, `removed ${cur.room_name}${cur.segment === "b2b" ? " B2B" : ""} ${cur.name} ${inr(cur.rate_paise)}`);
  await b.run();
  return c.json({ ok: true });
});

export default r;
