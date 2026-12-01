import { useState } from "react";
import { get, post, api } from "../api";
import { Card, Row, Btn, Chips, Field, Empty, Loading, inr, fmtDate, useLoad, run, thisPeriod } from "../ui";
import type { Me, Ref } from "../app";

const rupees = (paise: number | null) => (paise == null ? "" : String(paise / 100));
const toPaise = (v: string) => Math.round(Number(String(v).replace(/[,\s₹]/g, "")) * 100);
const pct = (bp: number) => `${(bp / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}%`;
const band = (from: number, upto: number | null) => (upto == null ? `above ${inr(from)}` : from === 0 ? `up to ${inr(upto)}` : `${inr(from)} – ${inr(upto)}`);

/** Sales salary: base + commission on the month's direct sales in slabs, with booked and completed revenue side by side. */
export function Salary({ me }: { me: Me; refs: Ref }) {
  const [period, setPeriod] = useState(thisPeriod());
  const q = useLoad(() => get(`/salary?period=${period}`), [period]);
  const owner = me.actor.role === "owner";
  const [open, setOpen] = useState<string | null>(null);
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data; const pl = d.plan;
  const basisLabel = pl.basis === "booked" ? "reservations made in the month" : "stays checked out in the month";
  return <>
    <div className="pagehead"><h1>Sales salary <small>base + commission on direct sales · commission on {basisLabel}</small></h1>
      <label className="monthpick"><span>Month</span><input type="month" value={period} onChange={(e: any) => e.currentTarget.value && setPeriod(e.currentTarget.value)} /></label></div>
    {d.totals && <div className="kpi">
      <div className="k"><small>Direct revenue booked in {period}</small><b>{inr(d.totals.booked_paise)}</b></div>
      <div className="k"><small>Direct revenue completed in {period}</small><b>{inr(d.totals.completed_paise)}</b></div>
      <div className="k"><small>Salaries this month</small><b>{inr(d.staff.reduce((a: number, s: any) => a + s.total_paise, 0))}</b></div>
    </div>}
    {d.staff.length === 0 ? <Empty>No salespeople.</Empty> : d.staff.map((s: any) => <Card key={s.user_id} title={s.name} sub={`commission on ${pl.basis === "booked" ? "booked" : "completed"} revenue · ${pl.mode === "whole" ? "slab reached applies to all of it" : "each slab on its own band"}`} actions={<b className="num">{inr(s.total_paise)}</b>}>
      <Row label="Booked this month (reservations made, room charge before GST)" value={inr(s.booked_paise)} />
      <Row label="Completed this month (stays checked out)" value={inr(s.completed_paise)} />
      <Row label={<>Base salary{owner && <> <a href="#" onClick={async (e: any) => { e.preventDefault(); const v = prompt(`Base salary for ${s.name} (₹). Leave empty to use the plan's ${inr(pl.base_paise)}.`, s.own_base ? rupees(s.base_paise) : ""); if (v === null) return; await run(async () => { await api("PUT", `/salary/base/${s.user_id}`, { base_paise: v.trim() === "" ? null : toPaise(v) }); await q.reload(); }, "Base saved"); }}>change</a></>}</>} value={inr(s.base_paise)} />
      {s.lines.map((l: any, i: number) => <Row key={i} label={`Commission ${pct(l.bp)} on ${inr(l.on_paise)}${pl.mode === "tiered" ? ` (${band(l.from_paise, l.upto_paise)})` : ""}`} value={inr(l.commission_paise)} />)}
      {s.lines.length === 0 && <Row label="Commission" value={inr(0)} />}
      <Row strong label="Salary" value={inr(s.total_paise)} />
      <div className="actions"><Btn small kind="ghost" onClick={() => setOpen(open === s.user_id ? null : s.user_id)}>{open === s.user_id ? "Hide stays" : `Stays · ${s.booked.length} booked, ${s.completed.length} completed`}</Btn></div>
      {open === s.user_id && <StayList booked={s.booked} completed={s.completed} />}
    </Card>)}
    {d.unassigned.length > 0 && <Card tone="amb" title={`Direct ${pl.basis === "booked" ? "bookings" : "stays"} not credited to anyone · ${inr(d.unassigned.reduce((a: number, x: any) => a + x.room_total_paise, 0))}`} sub="website bookings and older entries; credit the salesperson who made the sale, or leave them out of commission">
      {d.unassigned.map((x: any) => <div className="row" key={x.id}><div><div>{x.guest_name} · {inr(x.room_total_paise)}</div><div className="sub">{x.channel_name} · {fmtDate(x.check_in)}→{fmtDate(x.check_out)} · booked {fmtDate(String(x.created_at).slice(0, 10))}</div></div>
        {owner && <div className="actions">{d.salespeople.map((u: any) => <Btn key={u.id} small onClick={() => run(async () => { await post("/salary/credit", { booking_id: x.id, salesperson_id: u.id }); await q.reload(); }, `Credited to ${u.name}`)}>Credit {u.name}</Btn>)}</div>}
      </div>)}
    </Card>}
    {d.credited_to_others_paise > 0 && <div className="sub">Direct sales credited to the owner or other staff ({inr(d.credited_to_others_paise)}) earn no sales commission.</div>}
    <PlanCard plan={pl} owner={owner} onSaved={q.reload} />
  </>;
}

function StayList({ booked, completed }: { booked: any[]; completed: any[] }) {
  const row = (x: any, when: string) => <div className="row" key={x.id + when}><div><div>{x.guest_name}</div><div className="sub">{x.channel_name} · {fmtDate(x.check_in)}→{fmtDate(x.check_out)} · {when}</div></div><div className="num">{inr(x.room_total_paise)}</div></div>;
  return <div style={{ marginTop: "8px" }}>
    <b>Booked this month</b>{booked.length === 0 ? <div className="sub">none</div> : booked.map((x) => row(x, `booked ${fmtDate(String(x.created_at).slice(0, 10))} · ${x.status.replace(/_/g, " ")}`))}
    <b>Completed this month</b>{completed.length === 0 ? <div className="sub">none</div> : completed.map((x) => row(x, "checked out"))}
  </div>;
}

/** The plan: base, slabs, how a slab applies, and which revenue commission is paid on. The owner edits it. */
function PlanCard({ plan, owner, onSaved }: { plan: any; owner: boolean; onSaved: () => Promise<void> }) {
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState(() => ({ base: rupees(plan.base_paise), mode: plan.mode, basis: plan.basis, slabs: plan.slabs.map((s: any) => ({ upto: rupees(s.upto_paise), rate: String(s.bp / 100) })) }));
  let from = 0;
  const view = plan.slabs.map((s: any) => { const t = band(from, s.upto_paise); from = s.upto_paise ?? from; return <Row key={t} label={t} value={pct(s.bp)} />; });
  if (!edit) return <Card title="Salary plan" sub={plan.updated_at ? `last changed ${fmtDate(String(plan.updated_at).slice(0, 10))}` : "default plan"} actions={owner ? <Btn small onClick={() => setEdit(true)}>Edit</Btn> : undefined}>
    <Row label="Base salary" value={inr(plan.base_paise)} />{view}
    <Row label="Slab applies to" value={plan.mode === "whole" ? "all of the month's sales" : "only the sales inside each band"} />
    <Row label="Commission paid on" value={plan.basis === "booked" ? "reservations made in the month" : "stays checked out in the month"} />
  </Card>;
  const set = (i: number, k: "upto" | "rate", v: string) => setF({ ...f, slabs: f.slabs.map((s: any, j: number) => (j === i ? { ...s, [k]: v } : s)) });
  const save = () => run(async () => {
    await api("PUT", "/salary/plan", { base_paise: toPaise(f.base), mode: f.mode, basis: f.basis, slabs: f.slabs.map((s: any, i: number) => ({ upto_paise: i === f.slabs.length - 1 ? null : toPaise(s.upto), bp: Math.round(Number(s.rate) * 100) })) });
    setEdit(false); await onSaved();
  }, "Salary plan saved");
  return <Card title="Edit salary plan">
    <Field label="Base salary (₹ a month)"><input inputMode="decimal" value={f.base} onChange={(e: any) => setF({ ...f, base: e.currentTarget.value })} /></Field>
    {f.slabs.map((s: any, i: number) => <div className="form-grid two" key={i}>
      <Field label={i === f.slabs.length - 1 ? "Last slab: above the one before" : `Slab ${i + 1}: up to (₹)`}>{i === f.slabs.length - 1 ? <input disabled value="no upper limit" /> : <input inputMode="decimal" value={s.upto} onChange={(e: any) => set(i, "upto", e.currentTarget.value)} />}</Field>
      <Field label="Commission %"><input inputMode="decimal" value={s.rate} onChange={(e: any) => set(i, "rate", e.currentTarget.value)} /></Field>
    </div>)}
    <div className="actions"><Btn small onClick={() => setF({ ...f, slabs: [...f.slabs.slice(0, -1), { upto: "", rate: "" }, f.slabs[f.slabs.length - 1]] })}>Add a slab</Btn>{f.slabs.length > 1 && <Btn small kind="ghost" onClick={() => setF({ ...f, slabs: [...f.slabs.slice(0, -2), f.slabs[f.slabs.length - 1]] })}>Remove a slab</Btn>}</div>
    <div className="sub" style={{ marginTop: "10px" }}><b>The slab reached applies to</b></div>
    <Chips label="The slab reached applies to" value={f.mode} options={[{ value: "whole", label: "all of the month's sales" }, { value: "tiered", label: "only the part inside each band" }]} onChange={(v) => setF({ ...f, mode: v })} />
    <div className="sub" style={{ marginTop: "10px" }}><b>Commission is paid on</b></div>
    <Chips label="Commission is paid on" value={f.basis} options={[{ value: "booked", label: "reservations made in the month" }, { value: "completed", label: "stays checked out in the month" }]} onChange={(v) => setF({ ...f, basis: v })} />
    <div className="actions end"><Btn kind="ghost" onClick={() => setEdit(false)}>Cancel</Btn><Btn kind="primary" onClick={save}>Save</Btn></div>
  </Card>;
}
