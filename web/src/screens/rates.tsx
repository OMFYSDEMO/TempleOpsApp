import { useState } from "react";
import { get, post, patch, del } from "../api";
import { Card, Btn, Field, Empty, Loading, inr, fmtDate, useLoad, run, askConfirm } from "../ui";
import type { Me, Ref } from "../app";

/** Room rates (tariff card) for the revenue desk: what AVOS quotes, and the line below which a direct booking needs approval. */
export function Rates({ me, refs }: { me: Me; refs: Ref }) {
  const q = useLoad(() => get("/rates"), []);
  const rooms = refs.locations.filter((l) => l.kind === "room");
  const today = me.property.today;
  const blank = { room_id: rooms[0]?.id ?? "", name: "", rate: "", from_date: "", to_date: "" };
  const [add, setAdd] = useState<any>(null);
  const [edit, setEdit] = useState<Record<string, any>>({});
  const reload = async () => { await q.reload(); };
  const save = (id: string) => { const e = edit[id]; return run(async () => {
    await patch(`/rates/${id}`, { name: e.name, rate_paise: Math.round(Number(e.rate) * 100), from_date: e.from_date || null, to_date: e.to_date || null });
    const n = { ...edit }; delete n[id]; setEdit(n); await reload();
  }, "Rate saved"); };
  const create = () => run(async () => {
    await post("/rates", { room_id: add.room_id, name: add.name, rate_paise: Math.round(Number(add.rate) * 100), from_date: add.from_date || null, to_date: add.to_date || null });
    setAdd(null); await reload();
  }, "Rate added");
  const live = (c: any) => !c.from_date ? "always" : c.to_date < today ? "ended" : c.from_date > today ? "upcoming" : "on now";
  const priceToday = (roomId: string) => { const cards = (q.data?.rate_cards ?? []).filter((c: any) => c.room_id === roomId && (!c.from_date || (c.from_date <= today && c.to_date >= today))).sort((a: any, b: any) => b.priority - a.priority); return cards[0] ?? null; };
  return <>
    <h1>Room rates <small>the price AVOS quotes; a direct booking below it goes for approval · ex-GST, per room per night</small></h1>
    <Card tone="amb"><div className="sub">These rates are for AVOS only (quotes and approvals). <b>Change STAAH too</b>, so the website booking engine and the OTAs show the same price. The owner is notified of every change.</div></Card>
    {!q.data ? <Loading error={q.error} /> : rooms.map((room) => {
      const cards = q.data.rate_cards.filter((c: any) => c.room_id === room.id);
      const now = priceToday(room.id);
      return <Card key={room.id} title={<>{room.name}</>} sub={now ? <>Today: <b>{inr(now.rate_paise)}</b> · {now.name}</> : "No rate today"}
        actions={<Btn small onClick={() => setAdd({ ...blank, room_id: room.id })}>+ Rate</Btn>}>
        {cards.length === 0 ? <Empty>No rates.</Empty> : cards.map((c: any) => {
          const e = edit[c.id];
          if (e) return <div key={c.id} className="grid two" style={{ marginBottom: "8px" }}>
            <Field label="Name"><input value={e.name} onInput={(ev: any) => setEdit({ ...edit, [c.id]: { ...e, name: ev.currentTarget.value } })} /></Field>
            <Field label="Rate ex-GST (₹)"><input inputMode="decimal" value={e.rate} onInput={(ev: any) => setEdit({ ...edit, [c.id]: { ...e, rate: ev.currentTarget.value } })} /></Field>
            {c.from_date ? <><Field label="From"><input type="date" value={e.from_date} onInput={(ev: any) => setEdit({ ...edit, [c.id]: { ...e, from_date: ev.currentTarget.value } })} /></Field>
              <Field label="To"><input type="date" value={e.to_date} onInput={(ev: any) => setEdit({ ...edit, [c.id]: { ...e, to_date: ev.currentTarget.value } })} /></Field></> : null}
            <div className="actions end" style={{ gridColumn: "1 / -1" }}><Btn onClick={() => { const n = { ...edit }; delete n[c.id]; setEdit(n); }}>Cancel</Btn><Btn kind="primary" disabled={!(Number(e.rate) > 0) || !e.name.trim()} onClick={() => save(c.id)}>Save</Btn></div>
          </div>;
          return <div className="row" key={c.id}>
            <div><div>{c.name} <span className="muted">· {c.from_date ? `${fmtDate(c.from_date)} → ${fmtDate(c.to_date)}` : "year-round"} · {live(c)}</span></div></div>
            <div className="actions"><b className="num">{inr(c.rate_paise)}</b>
              <Btn small onClick={() => setEdit({ ...edit, [c.id]: { name: c.name, rate: String(c.rate_paise / 100), from_date: c.from_date ?? "", to_date: c.to_date ?? "" } })}>Edit</Btn>
              {c.from_date && <Btn small kind="danger" onClick={async () => { if (await askConfirm(`Remove ${room.name} · ${c.name}?`, "Bookings already made keep their price; new quotes use the year-round rate for these dates.", { ok: "Remove", danger: true })) await run(async () => { await del(`/rates/${c.id}`); await reload(); }, "Removed"); }}>Remove</Btn>}
            </div>
          </div>;
        })}
        {add && add.room_id === room.id && <div className="grid two" style={{ marginTop: "8px" }}>
          <Field label="Name" hint="e.g. Peak, January, Long weekend"><input value={add.name} onInput={(ev: any) => setAdd({ ...add, name: ev.currentTarget.value })} /></Field>
          <Field label="Rate ex-GST (₹)"><input inputMode="decimal" value={add.rate} onInput={(ev: any) => setAdd({ ...add, rate: ev.currentTarget.value })} /></Field>
          <Field label="From"><input type="date" value={add.from_date} onInput={(ev: any) => setAdd({ ...add, from_date: ev.currentTarget.value })} /></Field>
          <Field label="To" hint="leave both dates empty only for the year-round rate"><input type="date" value={add.to_date} onInput={(ev: any) => setAdd({ ...add, to_date: ev.currentTarget.value })} /></Field>
          <div className="actions end" style={{ gridColumn: "1 / -1" }}><Btn onClick={() => setAdd(null)}>Cancel</Btn><Btn kind="primary" disabled={!(Number(add.rate) > 0) || !add.name.trim()} onClick={create}>Add rate</Btn></div>
        </div>}
      </Card>;
    })}
  </>;
}
