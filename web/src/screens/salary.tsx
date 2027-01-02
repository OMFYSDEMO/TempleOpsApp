import { useState } from "react";
import { post, api, get } from "../api";
import { Card, Row, Btn, Chips, Field, Empty, Loading, inr, fmtDate, useLoad, run, thisPeriod, ScrollX, askText } from "../ui";
import type { Me, Ref } from "../app";

const rupees = (paise: number | null) => (paise == null ? "" : String(paise / 100));
const toPaise = (v: string) => Math.round(Number(String(v).replace(/[,\s₹]/g, "")) * 100);
const pct = (bp: number) => `${(bp / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}%`;
const band = (from: number, upto: number | null) => (upto == null ? `above ${inr(from)}` : from === 0 ? `up to ${inr(upto)}` : `${inr(from)} – ${inr(upto)}`);

/**
 * Sales salary for a month: base + commission. Commission is earned only on direct stays completed in the month, and
 * only on the money collected for them (room charge before GST on the part paid).
 */
export function Salary({ me }: { me: Me; refs: Ref }) {
  const [period, setPeriod] = useState(thisPeriod());
  const q = useLoad(() => get(`/salary?period=${period}`), [period]);
  const owner = me.actor.role === "owner";
  const leaveOut = async (x: any) => { const why = await askText(`Leave ${x.guest_name} out of commission`, "Why", { ok: "Leave out", body: "It counts for no one this month. For example: paid in November's commission, or a website booking." }); if (why?.trim()) await run(async () => { await post("/salary/credit", { booking_id: x.id, leave_out: why.trim() }); await q.reload(); }, "Left out of commission"); };
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data; const pl = d.plan;
  return <>
    <div className="pagehead"><h1>Sales salary <small>base + commission on the month's sales: direct stays completed in the month, on the money collected</small></h1>
      <label className="monthpick"><span>Month</span><input type="month" value={period} onChange={(e: any) => e.currentTarget.value && setPeriod(e.currentTarget.value)} /></label></div>
    {d.totals && <div className="kpi">
      <div className="k"><small>Direct stays completed in {period} · bill</small><b>{inr(d.totals.bill_paise)}</b></div>
      <div className="k"><small>Collected on them</small><b>{inr(d.totals.collected_paise)}</b></div>
      <div className="k"><small>Still due</small><b>{inr(d.totals.due_paise)}</b></div>
      <div className="k"><small>Salaries for {period}</small><b>{inr(d.totals.salaries_paise)}</b></div>
    </div>}
    {d.staff.length === 0 ? <Empty>No salespeople.</Empty> : d.staff.map((s: any) => <Card key={s.user_id} title={`${s.name} · salary ${inr(s.total_paise)}`} sub={`${s.stays.length} direct stay${s.stays.length === 1 ? "" : "s"} completed in ${period}`}>
      <StayTable stays={s.stays} actions={owner ? (x: any) => <Btn small onClick={() => leaveOut(x)}>Leave out</Btn> : undefined} />
      <div style={{ marginTop: "10px" }}>
        <Row label="Sales for commission (room charge before GST, on what was collected)" value={inr(s.sales_paise)} />
        <Row label={<>Base salary{owner && <> <a href="#" onClick={async (e: any) => { e.preventDefault(); const v = prompt(`Base salary for ${s.name} (₹). Leave empty to use the plan's ${inr(pl.base_paise)}.`, s.own_base ? rupees(s.base_paise) : ""); if (v === null) return; await run(async () => { await api("PUT", `/salary/base/${s.user_id}`, { base_paise: v.trim() === "" ? null : toPaise(v) }); await q.reload(); }, "Base saved"); }}>change</a></>}</>} value={inr(s.base_paise)} />
        {s.lines.length === 0 ? <Row label="Commission" value={inr(0)} /> : s.lines.map((l: any, i: number) => <Row key={i} label={`Commission ${pct(l.bp)} on ${inr(l.on_paise)}${pl.mode === "tiered" ? ` (${band(l.from_paise, l.upto_paise)})` : ""}`} value={inr(l.commission_paise)} />)}
        <Row strong label="Salary" value={inr(s.total_paise)} />
        <div className="actions end"><a className="btn small" href={`/api/salary/statement?period=${period}&user_id=${s.user_id}`} target="_blank" rel="noopener">Commission statement</a></div>
        {s.due_paise > 0 && <div className="note amb" style={{ marginTop: "8px" }}>{inr(s.due_paise)} is still due on these stays. It earns no commission until it is collected; recheck this month once it is.</div>}
      </div>
    </Card>)}
    {d.unassigned.length > 0 && <Card tone="amb" title="Completed direct stays not credited to a salesperson" sub="website and STAAH bookings AVOS made from emails, older entries, and stays credited to the owner or the revenue desk: credit the salesperson who made the sale, or leave them out of commission">
      <StayTable stays={d.unassigned} actions={owner ? (x: any) => d.salespeople.map((u: any) => <Btn key={u.id} small onClick={() => run(async () => { await post("/salary/credit", { booking_id: x.id, salesperson_id: u.id }); await q.reload(); }, `Credited to ${u.name}`)}>Credit {u.name}</Btn>).concat(<Btn key="out" small onClick={() => leaveOut(x)}>Leave out</Btn>) : undefined} />
    </Card>}
    {d.credited_to_others_paise > 0 && <div className="sub">Direct stays credited to the owner or other staff ({inr(d.credited_to_others_paise)} before GST) earn no sales commission.</div>}
    {d.left_out?.length > 0 && <Card title="Left out of commission" sub="counted for no one this month, with the reason">
      <StayTable stays={d.left_out} actions={owner ? (x: any) => <><span className="muted">{x.left_out}</span> <Btn small onClick={() => run(async () => { await post("/salary/credit", { booking_id: x.id, leave_out: null }); await q.reload(); }, "Back in")}>Put back</Btn></> : (x: any) => <span className="muted">{x.left_out}</span>} />
    </Card>}
    <PlanCard plan={pl} owner={owner} onSaved={q.reload} />
  </>;
}

/** Each completed stay: the bill, what was collected, what is still due, and the part that earns commission. */
function StayTable({ stays, actions }: { stays: any[]; actions?: (x: any) => any }) {
  if (stays.length === 0) return <div className="sub">No direct stays completed this month.</div>;
  return <ScrollX><table className="t">
    <thead><tr><th>Guest</th><th>Stay</th><th className="num">Bill (with GST)</th><th className="num">Collected</th><th className="num">Due</th><th className="num">Earns commission on</th>{actions && <th />}</tr></thead>
    <tbody>{stays.map((x) => <tr key={x.id}>
      <td>{x.guest_name}<div className="sub">{x.channel_name}</div></td><td>{fmtDate(x.check_in)} → {fmtDate(x.check_out)}</td>
      <td className="num">{inr(x.bill_paise)}</td><td className="num">{inr(x.collected_paise)}</td><td className="num">{x.due_paise > 0 ? <b>{inr(x.due_paise)}</b> : "—"}</td><td className="num">{inr(x.commission_base_paise)}</td>
      {actions && <td><div className="actions">{actions(x)}</div></td>}
    </tr>)}</tbody>
  </table></ScrollX>;
}

/** The plan: base, slabs and how a slab applies. The owner edits it. */
function PlanCard({ plan, owner, onSaved }: { plan: any; owner: boolean; onSaved: () => Promise<void> }) {
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState(() => ({ base: rupees(plan.base_paise), mode: plan.mode, slabs: plan.slabs.map((s: any) => ({ upto: rupees(s.upto_paise), rate: String(s.bp / 100) })) }));
  let from = 0;
  const view = plan.slabs.map((s: any) => { const t = band(from, s.upto_paise); from = s.upto_paise ?? from; return <Row key={t} label={`Sales ${t}`} value={pct(s.bp)} />; });
  if (!edit) return <Card title="Salary plan" sub="commission on direct stays completed in the month, on the money collected (room charge before GST)" actions={owner ? <Btn small onClick={() => setEdit(true)}>Edit</Btn> : undefined}>
    <Row label="Base salary" value={inr(plan.base_paise)} />{view}
    <Row label="The rate applies to" value={plan.mode === "whole" ? "all of the month's sales (the slab reached)" : "only the sales inside each band"} />
  </Card>;
  const set = (i: number, k: "upto" | "rate", v: string) => setF({ ...f, slabs: f.slabs.map((s: any, j: number) => (j === i ? { ...s, [k]: v } : s)) });
  const save = () => run(async () => {
    await api("PUT", "/salary/plan", { base_paise: toPaise(f.base), mode: f.mode, slabs: f.slabs.map((s: any, i: number) => ({ upto_paise: i === f.slabs.length - 1 ? null : toPaise(s.upto), bp: Math.round(Number(s.rate) * 100) })) });
    setEdit(false); await onSaved();
  }, "Salary plan saved");
  return <Card title="Edit salary plan">
    <Field label="Base salary (₹ a month)"><input inputMode="decimal" value={f.base} onChange={(e: any) => setF({ ...f, base: e.currentTarget.value })} /></Field>
    {f.slabs.map((s: any, i: number) => <div className="form-grid two" key={i}>
      <Field label={i === f.slabs.length - 1 ? "Last slab: above the one before" : `Slab ${i + 1}: sales up to (₹)`}>{i === f.slabs.length - 1 ? <input disabled value="no upper limit" /> : <input inputMode="decimal" value={s.upto} onChange={(e: any) => set(i, "upto", e.currentTarget.value)} />}</Field>
      <Field label="Commission %"><input inputMode="decimal" value={s.rate} onChange={(e: any) => set(i, "rate", e.currentTarget.value)} /></Field>
    </div>)}
    <div className="actions"><Btn small onClick={() => setF({ ...f, slabs: [...f.slabs.slice(0, -1), { upto: "", rate: "" }, f.slabs[f.slabs.length - 1]] })}>Add a slab</Btn>{f.slabs.length > 1 && <Btn small kind="ghost" onClick={() => setF({ ...f, slabs: [...f.slabs.slice(0, -2), f.slabs[f.slabs.length - 1]] })}>Remove a slab</Btn>}</div>
    <div className="sub" style={{ marginTop: "10px" }}><b>The rate applies to</b></div>
    <Chips label="The rate applies to" value={f.mode} options={[{ value: "whole", label: "all of the month's sales (slab reached)" }, { value: "tiered", label: "only the part inside each band" }]} onChange={(v) => setF({ ...f, mode: v })} />
    <div className="actions end"><Btn kind="ghost" onClick={() => setEdit(false)}>Cancel</Btn><Btn kind="primary" onClick={save}>Save</Btn></div>
  </Card>;
}
