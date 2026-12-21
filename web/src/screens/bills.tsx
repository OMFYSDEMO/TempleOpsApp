import { useState } from "react";
import { api, get, post, del } from "../api";
import { Card, Btn, Chips, Field, Empty, Loading, inr, fmtDate, fmtDateTime, useLoad, run, thisPeriod, ScrollX, askConfirm, askText } from "../ui";
import type { Me, Ref } from "../app";

export const KIND_LABEL: Record<string, string> = {
  ota_invoice: "OTA commission invoice", ota_credit_note: "OTA credit note", gst_challan: "GST challan", gst_return: "GST return",
  tds_tcs: "TDS / TCS certificate", bank: "Bank charges", other: "Other bill",
};
const toPaise = (v: string) => (v.trim() === "" ? "" : String(Math.round(Number(v.replace(/[,\s₹]/g, "")) * 100)));
const blank = { kind: "ota_invoice", channel_id: "", party: "", bill_no: "", bill_date: "", party_gstin: "", taxable: "", gst: "", total: "", note: "" };

/**
 * Bills for the CA: the revenue desk and the owner upload OTA commission invoices, GST challans and returns, TDS/TCS
 * certificates and other bills against a month; the accountant opens each one and ticks it as checked.
 */
export function Bills({ me, refs }: { me: Me; refs: Ref }) {
  const [period, setPeriod] = useState(thisPeriod());
  const q = useLoad(() => get(`/bills?period=${period}`), [period]);
  const canUpload = me.capabilities.includes("bills_upload");
  const canCheck = me.actor.role === "accountant" || me.actor.role === "owner";
  return <>
    <div className="pagehead"><h1>Bills for the accountant <small>OTA invoices, GST challans and returns, TDS/TCS certificates, bank charges</small></h1>
      <label className="monthpick"><span>Month</span><input type="month" value={period} onChange={(e: any) => e.currentTarget.value && setPeriod(e.currentTarget.value)} /></label></div>
    {canUpload && <UploadCard period={period} refs={refs} onDone={q.reload} />}
    {!q.data ? <Loading error={q.error} /> : <>
      <div className="kpi">
        <div className="k"><small>Bills for {period}</small><b>{q.data.bills.length}</b></div>
        <div className="k"><small>Still to check</small><b>{q.data.unchecked}</b></div>
        {q.data.by_kind.map((k: any) => <div className="k" key={k.kind}><small>{KIND_LABEL[k.kind]}</small><b>{k.n}</b></div>)}
      </div>
      <Card title={`Bills · ${period}`} sub={canCheck ? "open each bill, then tick it as checked" : "the accountant ticks each bill once checked; a checked bill can't be changed"}>
        {q.data.bills.length === 0 ? <Empty>No bills uploaded for {period}.</Empty> : <ScrollX><table className="t">
          <thead><tr><th>Bill</th><th>Bill no. · date</th><th className="num">Taxable</th><th className="num">GST</th><th className="num">Total</th><th>Uploaded</th><th>Checked</th><th /></tr></thead>
          <tbody>{q.data.bills.map((b: any) => <tr key={b.id}>
            <td><a href={`/api/bills/${b.id}/file`} target="_blank" rel="noopener">{b.party}</a><div className="sub">{KIND_LABEL[b.kind]}{b.party_gstin ? ` · ${b.party_gstin}` : ""}</div>{b.note && <div className="sub">{b.note}</div>}</td>
            <td>{b.bill_no ?? "—"}<div className="sub">{b.bill_date ? fmtDate(b.bill_date) : ""}</div></td>
            <td className="num">{b.taxable_paise == null ? "—" : inr(b.taxable_paise)}</td>
            <td className="num">{b.gst_paise == null ? "—" : inr(b.gst_paise)}</td>
            <td className="num">{b.total_paise == null ? "—" : inr(b.total_paise)}</td>
            <td>{b.uploaded_by_name}<div className="sub">{fmtDateTime(b.uploaded_at)}</div></td>
            <td>{b.checked_at ? <><span className="status ok">checked</span><div className="sub">{b.checked_by_name} · {fmtDateTime(b.checked_at)}</div></> : <span className="status amb">to check</span>}{b.ca_note && <div className="sub">“{b.ca_note}”</div>}</td>
            <td><div className="actions">
              <a className="btn small" href={`/api/bills/${b.id}/file?download=1`}>Download</a>
              {canCheck && (b.checked_at
                ? <Btn small onClick={() => run(async () => { await post(`/bills/${b.id}/check`, { checked: false }); await q.reload(); }, "Unticked")}>Untick</Btn>
                : <Btn small kind="primary" onClick={async () => { const note = await askText("Checked: any note? (optional)", "Note", { minLength: 0 }); await run(async () => { await post(`/bills/${b.id}/check`, { checked: true, note: note ?? undefined }); await q.reload(); }, "Ticked as checked"); }}>Tick checked</Btn>)}
              {canUpload && !b.checked_at && <Btn small kind="danger" onClick={async () => { if (!(await askConfirm(`Remove ${b.party} ${b.bill_no ?? ""}?`, "Only for a wrong upload. The change log keeps a record.", { danger: true, ok: "Remove" }))) return; await run(async () => { await del(`/bills/${b.id}`); await q.reload(); }, "Removed"); }}>Remove</Btn>}
            </div></td>
          </tr>)}</tbody>
        </table></ScrollX>}
      </Card>
      {q.data.months.length > 0 && <Card title="Other months">{q.data.months.map((m: any) => <div className="row" key={m.period}><div><a href="#" onClick={(e: any) => { e.preventDefault(); setPeriod(m.period); }}>{m.period}</a></div><div className="num">{m.n} bill{m.n === 1 ? "" : "s"}{m.unchecked ? ` · ${m.unchecked} to check` : " · all checked"}</div></div>)}</Card>}
    </>}
  </>;
}

/** Pick the file, say which month and what it is, add the amounts if handy, and upload. */
function UploadCard({ period, refs, onDone }: { period: string; refs: Ref; onDone: () => Promise<void> }) {
  const [f, setF] = useState({ ...blank });
  const [file, setFile] = useState<File | null>(null);
  const [forPeriod, setForPeriod] = useState(period);
  const [key, setKey] = useState(0);
  const isOta = f.kind === "ota_invoice" || f.kind === "ota_credit_note";
  const otas = refs.channels.filter((c: any) => c.collection_type !== "direct" && !/pay at property/i.test(c.name));
  const ready = !!file && (isOta ? !!f.channel_id : !!f.party.trim());
  const upload = () => run(async () => {
    const qs = new URLSearchParams({ period: forPeriod, kind: f.kind, file_name: file!.name });
    const add = (k: string, v: string) => { if (v.trim()) qs.set(k, v.trim()); };
    if (isOta) add("channel_id", f.channel_id); else add("party", f.party);
    add("bill_no", f.bill_no); add("bill_date", f.bill_date); add("party_gstin", f.party_gstin);
    add("taxable_paise", toPaise(f.taxable)); add("gst_paise", toPaise(f.gst)); add("total_paise", toPaise(f.total)); add("note", f.note);
    await api("POST", `/bills?${qs}`, undefined, { raw: file!, contentType: file!.type || "application/octet-stream" });
    setF({ ...blank, kind: f.kind }); setFile(null); setKey(key + 1); await onDone();
  }, "Bill uploaded");
  return <Card title="Upload a bill" sub="PDF, photo, Excel or CSV, up to 15 MB. Amounts are optional but help the accountant.">
    <Chips value={f.kind} options={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))} onChange={(v) => setF({ ...f, kind: v })} />
    <div className="form-grid four">
      <Field label="For month"><input type="month" value={forPeriod} onChange={(e: any) => setForPeriod(e.currentTarget.value || period)} /></Field>
      {isOta
        ? <Field label="OTA"><select value={f.channel_id} onChange={(e: any) => setF({ ...f, channel_id: e.currentTarget.value })}><option value="">Choose…</option>{otas.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        : <Field label="Issued by"><input value={f.party} placeholder={f.kind.startsWith("gst") ? "GST portal" : f.kind === "bank" ? "Yes Bank" : "Vendor"} onChange={(e: any) => setF({ ...f, party: e.currentTarget.value })} /></Field>}
      <Field label="Bill / challan no."><input value={f.bill_no} onChange={(e: any) => setF({ ...f, bill_no: e.currentTarget.value })} /></Field>
      <Field label="Bill date"><input type="date" value={f.bill_date} onChange={(e: any) => setF({ ...f, bill_date: e.currentTarget.value })} /></Field>
      <Field label="Their GSTIN (optional)"><input value={f.party_gstin} onChange={(e: any) => setF({ ...f, party_gstin: e.currentTarget.value })} /></Field>
      <Field label="Taxable ₹"><input inputMode="decimal" value={f.taxable} onChange={(e: any) => setF({ ...f, taxable: e.currentTarget.value })} /></Field>
      <Field label="GST ₹"><input inputMode="decimal" value={f.gst} onChange={(e: any) => setF({ ...f, gst: e.currentTarget.value })} /></Field>
      <Field label="Total ₹"><input inputMode="decimal" value={f.total} onChange={(e: any) => setF({ ...f, total: e.currentTarget.value })} /></Field>
    </div>
    <Field label="Note (optional)"><input value={f.note} onChange={(e: any) => setF({ ...f, note: e.currentTarget.value })} /></Field>
    <Field label="File"><input key={key} type="file" accept="application/pdf,image/*,.xlsx,.xls,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" onChange={(e: any) => setFile(e.currentTarget.files?.[0] ?? null)} /></Field>
    <div className="actions end"><Btn kind="gold" disabled={!ready} onClick={upload}>Upload</Btn></div>
  </Card>;
}
