import { LOGO_PNG } from "../brand/logo";

/**
 * The sales commission statement: one salesperson, one month, in the Meadows look (gold mark, serif headings, cream
 * paper). It shows exactly what the Sales salary screen shows, so the person paid and the person paying read the same
 * numbers. Printable on A4; the browser's Save as PDF makes the file to send.
 */

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));
const inr = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const pct = (bp: number) => `${(bp / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}%`;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (period: string) => `${MONTHS[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;
const day = (iso: string) => { const [y, m, d] = iso.slice(0, 10).split("-"); return `${Number(d)} ${MONTHS[Number(m) - 1].slice(0, 3)} ${y}`; };
const lastDay = (period: string) => new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).toISOString().slice(0, 10);
const band = (from: number, upto: number | null) => upto == null ? `above ${inr(from)}` : from === 0 ? `up to ${inr(upto)}` : `${inr(from)} – ${inr(upto)}`;

export interface StatementInput {
  property: { name: string; legal_name: string | null; address: string | null; gstin: string | null };
  period: string;
  plan: { base_paise: number; mode: string; slabs: { upto_paise: number | null; bp: number }[] };
  s: any; // one entry of the salary screen's staff list
  today: string;
}

export function statementHtml({ property, period, plan, s, today }: StatementInput): string {
  const stays: any[] = s.stays;
  const rows = stays.map((x, i) => `<tr><td class="n">${i + 1}</td><td>${esc(x.guest_name)}<div class="sub">${esc(x.channel_name)}</div></td><td>${day(x.check_in)}</td><td>${day(x.check_out)}</td>
    <td class="r">${inr(x.bill_paise)}</td><td class="r">${inr(x.collected_paise)}${x.due_paise > 0 ? `<div class="sub due">${inr(x.due_paise)} due</div>` : ""}</td><td class="r b">${inr(x.commission_base_paise)}</td></tr>`).join("");
  let from = 0;
  const slabs = plan.slabs.map((sl) => { const row = `<tr${s.lines.some((l: any) => l.bp === sl.bp) ? ' class="on"' : ""}><td>${band(from, sl.upto_paise)}</td><td class="r">${pct(sl.bp)}</td></tr>`; from = sl.upto_paise ?? from; return row; }).join("");
  const comLines = s.lines.length === 0 ? `<tr><td>Commission</td><td class="r">${inr(0)}</td></tr>`
    : s.lines.map((l: any) => `<tr><td>Commission · ${pct(l.bp)} on ${inr(l.on_paise)}${plan.mode === "tiered" ? ` <span class="sub">(${band(l.from_paise, l.upto_paise)})</span>` : ""}</td><td class="r">${inr(l.commission_paise)}</td></tr>`).join("");
  const due = stays.reduce((a, x) => a + x.due_paise, 0);
  const title = `Sales commission · ${s.name} · ${monthName(period)}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{--gold:#B8913F;--gold-l:#D4AF5F;--ink:#1F2A24;--muted:#6B716D;--line:#E7DFCC;--cream:#FBF8F1;--green:#2F4A3A}
*{box-sizing:border-box}html{background:#EFEAE0}body{margin:0;font:13px/1.5 Inter,-apple-system,"Segoe UI",sans-serif;font-variant-numeric:lining-nums tabular-nums;color:var(--ink)}
.page{max-width:210mm;min-height:297mm;margin:24px auto;background:var(--cream);padding:18mm 16mm 14mm;box-shadow:0 2px 18px rgba(0,0,0,.08);position:relative}
.page:before{content:"";position:absolute;inset:7mm;border:1px solid var(--gold-l);pointer-events:none}
header{text-align:center;padding-bottom:10px}header img{height:92px}
.prop{font-size:11px;color:var(--muted);letter-spacing:.02em;margin-top:6px}
h1{font:600 30px/1.1 "Cormorant Garamond",Georgia,serif;font-variant-numeric:lining-nums;color:var(--green);margin:18px 0 2px;text-align:center;letter-spacing:.01em}
.month{text-align:center;color:var(--gold);font:500 15px "Cormorant Garamond",Georgia,serif;font-variant-numeric:lining-nums;letter-spacing:.18em;text-transform:uppercase}
.rule{height:1px;background:linear-gradient(90deg,transparent,var(--gold-l),transparent);margin:16px 0}
.who{display:flex;justify-content:space-between;gap:16px;font-size:12px}.who b{font-size:15px}.who .sub{color:var(--muted)}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:16px 0}
.kpi{border:1px solid var(--line);background:#fff;border-radius:8px;padding:9px 10px}.kpi small{display:block;color:var(--muted);font-size:10.5px;text-transform:uppercase;letter-spacing:.06em}
.kpi b{font:600 20px "Cormorant Garamond",Georgia,serif;font-variant-numeric:lining-nums;color:var(--ink)}.kpi.total{background:var(--green);border-color:var(--green)}.kpi.total small{color:#CFE0D4}.kpi.total b{color:#fff}
h2{font:600 17px "Cormorant Garamond",Georgia,serif;font-variant-numeric:lining-nums;color:var(--green);margin:20px 0 6px;border-bottom:1px solid var(--line);padding-bottom:3px}
table{width:100%;border-collapse:collapse}th{font-size:10.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);font-weight:600;text-align:left;border-bottom:1px solid var(--gold-l);padding:5px 6px}
td{padding:6px;border-bottom:1px solid var(--line);vertical-align:top}.r{text-align:right;white-space:nowrap}.b{font-weight:600}.n{color:var(--muted);width:22px}
.sub{color:var(--muted);font-size:11px}.due{color:#A4553A}tfoot td{font-weight:600;border-top:1px solid var(--gold-l);border-bottom:0}
.two{display:grid;grid-template-columns:1.4fr 1fr;gap:18px}.pay td{border-bottom:1px dashed var(--line)}.pay tr.total td{font:600 17px "Cormorant Garamond",Georgia,serif;font-variant-numeric:lining-nums;color:var(--green);border-top:1px solid var(--gold-l);border-bottom:0}
.slabs tr.on td{color:var(--green);font-weight:600;background:#F3EEDF}
.note{font-size:11px;color:var(--muted);margin-top:14px}
.sign{break-inside:avoid;display:grid;grid-template-columns:repeat(3,1fr);gap:22px;margin-top:38px;font-size:11px;color:var(--muted);text-align:center}.sign div{border-top:1px solid var(--ink);padding-top:5px}
footer{text-align:center;font-size:10px;color:var(--muted);margin-top:22px}
.bar{position:sticky;top:0;text-align:center;padding:10px;background:#EFEAE0}.bar button{font:600 13px Inter,sans-serif;background:var(--green);color:#fff;border:0;border-radius:6px;padding:8px 16px;cursor:pointer}
@media print{html,body{background:#fff}body{font-size:11.5px}.bar{display:none}.page{margin:0;box-shadow:none;min-height:auto;padding:13mm 13mm 9mm}@page{size:A4;margin:0}header img{height:70px}h1{font-size:25px;margin-top:10px}.rule{margin:10px 0}.kpis{margin:10px 0}.kpi{padding:6px 9px}h2{margin:12px 0 4px}td{padding:3.5px 6px}th{padding:4px 6px}td .sub{display:inline;margin-left:6px}.note{margin-top:8px}.sign{margin-top:26px}footer{margin-top:12px}thead{display:table-header-group}}
@media (max-width:640px){.page{padding:14mm 8mm}.kpis{grid-template-columns:repeat(2,1fr)}.two{grid-template-columns:1fr}}
</style></head><body>
<div class="bar"><button onclick="window.print()">Print or save as PDF</button></div>
<div class="page">
<header><img src="${LOGO_PNG}" alt="Meadows Varkala"><div class="prop">${esc(property.legal_name ?? property.name)}${property.address ? ` · ${esc(property.address)}` : ""}${property.gstin ? ` · GSTIN ${esc(property.gstin)}` : ""}</div></header>
<h1>Sales Commission Statement</h1><div class="month">${monthName(period)}</div>
<div class="rule"></div>
<div class="who"><div><div class="sub">Prepared for</div><b>${esc(s.name)}</b><div class="sub">Sales</div></div><div style="text-align:right"><div class="sub">Statement date</div><b>${day(today)}</b><div class="sub">Stays checked out ${day(`${period}-01`)} – ${day(lastDay(period))}</div></div></div>
<div class="kpis">
  <div class="kpi"><small>Stays completed</small><b>${stays.length}</b></div>
  <div class="kpi"><small>Sales for commission</small><b>${inr(s.sales_paise)}</b></div>
  <div class="kpi"><small>Commission</small><b>${inr(s.commission_paise)}</b></div>
  <div class="kpi total"><small>Total for ${MONTHS[Number(period.slice(5, 7)) - 1]}</small><b>${inr(s.total_paise)}</b></div>
</div>
<h2>Stays that earn commission</h2>
${stays.length === 0 ? `<p class="sub">No direct stays were completed and credited in ${monthName(period)}.</p>` : `<table><thead><tr><th></th><th>Guest</th><th>Check-in</th><th>Check-out</th><th class="r">Bill (incl. GST)</th><th class="r">Collected</th><th class="r">Room sales</th></tr></thead>
<tbody>${rows}</tbody><tfoot><tr><td></td><td colspan="3">Total · ${stays.length} stay${stays.length === 1 ? "" : "s"}</td><td class="r">${inr(s.bill_paise)}</td><td class="r">${inr(s.collected_paise)}</td><td class="r">${inr(s.sales_paise)}</td></tr></tfoot></table>`}
<div class="two">
  <div><h2>Pay for ${monthName(period)}</h2><table class="pay"><tr><td>Base salary</td><td class="r">${inr(s.base_paise)}</td></tr>${comLines}<tr class="total"><td>Total</td><td class="r">${inr(s.total_paise)}</td></tr></table></div>
  <div><h2>Commission plan</h2><table class="slabs"><thead><tr><th>Month's room sales</th><th class="r">Rate</th></tr></thead><tbody>${slabs}</tbody></table>
  <div class="sub" style="margin-top:6px">${plan.mode === "tiered" ? "Each band is paid at its own rate." : "The whole month's sales are paid at the rate of the band reached."}</div></div>
</div>
<p class="note">Commission is paid on the room charge before GST, on what the guest has paid, for direct stays completed (checked out) in the month and credited to you. OTA bookings, complimentary stays, cancellations and no-shows do not earn commission.${due > 0 ? ` ${inr(due)} is still due from guests on these stays; it earns commission once collected.` : ""}</p>
<div class="sign"><div>Prepared by · Revenue desk</div><div>Approved by · Director</div><div>Received by · ${esc(s.name)}</div></div>
<footer>${esc(property.name)} · generated by AVOS on ${day(today)}</footer>
</div></body></html>`;
}
