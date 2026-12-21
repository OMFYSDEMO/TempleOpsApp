import { Batch, all, one, type PropertyRow } from "../db";
import { addDays, todayIn } from "../domain/dates";
import { notifyRole } from "./notify";

/**
 * Tomorrow's arrivals for the front desk to prepare rooms: who comes, which room, how many, through which channel,
 * what is left to collect and whether a passport and Form C are needed; and who leaves. Built from the bookings, so
 * it no longer depends on sales remembering to send it. At BRIEF_HOUR local time AVOS tells the front desk it is
 * ready; the desk can share the same text on WhatsApp in one tap.
 */
export const BRIEF_HOUR = 18;

export interface BriefStay {
  id: string; guest_name: string; room_names: string | null; nights: number; adults: number; children: number;
  channel_name: string; collection_type: string; status: string; balance_paise: number; foreign: boolean; check_in: string; check_out: string;
}
export interface Brief { date: string; arrivals: BriefStay[]; departures: BriefStay[]; staying_on: number }

const STAYS = `SELECT b.id, g.name AS guest_name, b.nights, b.adults, b.children, b.status, b.check_in, b.check_out, b.gross_paise, b.guest_nationality,
    ch.name AS channel_name, ch.collection_type,
    (SELECT GROUP_CONCAT(l.name, ', ') FROM booking_rooms br JOIN locations l ON l.id = br.room_id WHERE br.booking_id = b.id) AS room_names,
    (SELECT COALESCE(SUM(CASE WHEN kind='refund' THEN -amount_paise ELSE amount_paise END),0) FROM payments WHERE booking_id = b.id AND status != 'void') AS paid_paise
  FROM bookings b JOIN guests g ON g.id = b.guest_id JOIN channels ch ON ch.id = b.channel_id`;

function stay(x: any): BriefStay {
  // The OTA collects from the guest on channel-collect stays: nothing to take at the desk.
  const balance = x.collection_type === "channel_collect" ? 0 : Math.max(0, x.gross_paise - x.paid_paise);
  return { id: x.id, guest_name: x.guest_name, room_names: x.room_names, nights: x.nights, adults: x.adults, children: x.children, channel_name: x.channel_name,
    collection_type: x.collection_type, status: x.status, balance_paise: balance, foreign: x.guest_nationality === "foreign", check_in: x.check_in, check_out: x.check_out };
}

export async function tomorrowBrief(db: D1Database, p: PropertyRow, date?: string): Promise<Brief> {
  const d = date ?? addDays(todayIn(p.timezone), 1);
  const arrivals = await all<any>(db, `${STAYS} WHERE b.property_id = ? AND b.check_in = ? AND b.status IN ('approved','provisional','checked_in') ORDER BY g.name`, p.id, d);
  // Who leaves that day: in house now, or arriving before it and leaving on it.
  const departures = await all<any>(db, `${STAYS} WHERE b.property_id = ? AND b.check_out = ? AND b.status IN ('approved','provisional','checked_in') ORDER BY g.name`, p.id, d);
  const on = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM bookings WHERE property_id = ? AND check_in < ? AND check_out > ? AND status IN ('approved','provisional','checked_in')", p.id, d, d);
  return { date: d, arrivals: arrivals.map(stay), departures: departures.map(stay), staying_on: on?.n ?? 0 };
}

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const dayLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** The brief as a WhatsApp message (WhatsApp's *bold*), ready to share. */
export function briefText(b: Brief, propertyName = "Meadows Varkala"): string {
  const lines = [`*${propertyName} · Tomorrow, ${dayLabel(b.date)}*`, ""];
  lines.push(`*Arrivals: ${b.arrivals.length === 0 ? "none" : plural(b.arrivals.length, "booking")}*`);
  b.arrivals.forEach((s, i) => {
    const pax = `${s.adults}A${s.children ? `+${s.children}C` : ""}`;
    const extras = [
      s.balance_paise > 0 ? `${rupees(s.balance_paise)} to collect` : s.collection_type === "channel_collect" ? "paid to OTA" : "paid ✓",
      s.foreign ? "🌍 passport + visa, Form C" : null,
      s.status === "provisional" ? "⚠️ awaiting approval" : null,
    ].filter(Boolean).join(" · ");
    lines.push(`${i + 1}. ${s.guest_name} · ${s.room_names ?? "room not set"} · ${plural(s.nights, "night")} · ${pax} · ${s.channel_name}`);
    lines.push(`    ${extras}`);
  });
  lines.push("");
  lines.push(`*Departures: ${b.departures.length === 0 ? "none" : plural(b.departures.length, "booking")}*`);
  b.departures.forEach((s, i) => lines.push(`${i + 1}. ${s.guest_name} · ${s.room_names ?? "room not set"}${s.balance_paise > 0 ? ` · ${rupees(s.balance_paise)} to collect` : ""}`));
  lines.push("");
  lines.push(`Staying on: ${plural(b.staying_on, "booking")}`);
  lines.push("Check-in from 2 PM · check-out by 11 AM");
  return lines.join("\n");
}

/** Cron: from BRIEF_HOUR local time, tell the front desk once that tomorrow's brief is ready. */
export async function runTomorrowBrief(db: D1Database, p: PropertyRow, b: Batch, now = new Date()) {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: p.timezone, hour: "2-digit", hour12: false }).format(now));
  if (hour < BRIEF_HOUR) return;
  const brief = await tomorrowBrief(db, p, addDays(todayIn(p.timezone, now), 1));
  const sent = await one(db, "SELECT 1 AS x FROM notifications WHERE property_id = ? AND kind = 'arrivals_brief' AND ref_id = ? LIMIT 1", p.id, brief.date);
  if (sent) return;
  const msg = `Tomorrow (${dayLabel(brief.date)}): ${plural(brief.arrivals.length, "arrival")}, ${plural(brief.departures.length, "departure")}. Prepare the rooms; share the list on WhatsApp from Front desk`;
  await notifyRole(b, p.id, "property", "arrivals_brief", msg, { kind: "brief", id: brief.date });
  // Marker so the brief goes once a day even when the property has no front desk user.
  const any = await one(db, "SELECT 1 AS x FROM users WHERE property_id = ? AND role = 'property' AND active = 1 LIMIT 1", p.id);
  if (!any) await notifyRole(b, p.id, "owner", "arrivals_brief", msg, { kind: "brief", id: brief.date });
}
