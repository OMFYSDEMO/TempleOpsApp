/** Commission slabs, in order; the last is open-ended (upto_paise null). Rates in basis points (800 = 8%). */
export interface Slab { upto_paise: number | null; bp: number }
export type SlabMode = "whole" | "tiered";

const pct = (paise: number, bp: number) => Math.round((paise * bp) / 10_000);

/**
 * Commission on a month's sales.
 * whole: the slab the sales reach (the first whose upper bound they do not exceed) sets the rate on all of it.
 * tiered: each slab's rate applies only to the part of the sales inside it, like income-tax bands.
 */
export function commission(salesPaise: number, slabs: Slab[], mode: SlabMode) {
  const sales = Math.max(0, salesPaise);
  if (mode === "whole") {
    const s = slabs.find((x) => x.upto_paise === null || sales <= x.upto_paise) ?? slabs[slabs.length - 1];
    return { commission_paise: pct(sales, s.bp), lines: [{ from_paise: 0, upto_paise: s.upto_paise, bp: s.bp, on_paise: sales, commission_paise: pct(sales, s.bp) }] };
  }
  const lines: { from_paise: number; upto_paise: number | null; bp: number; on_paise: number; commission_paise: number }[] = [];
  let from = 0;
  for (const s of slabs) {
    const top = s.upto_paise ?? Infinity;
    const on = Math.max(0, Math.min(sales, top) - from);
    if (on > 0) lines.push({ from_paise: from, upto_paise: s.upto_paise, bp: s.bp, on_paise: on, commission_paise: pct(on, s.bp) });
    if (sales <= top) break;
    from = top;
  }
  return { commission_paise: lines.reduce((a, l) => a + l.commission_paise, 0), lines };
}

/** Slabs must rise strictly, end open-ended, and carry sensible rates. Returns an error message or null. */
export function checkSlabs(slabs: Slab[]): string | null {
  if (!Array.isArray(slabs) || slabs.length === 0) return "add at least one slab";
  let prev = 0;
  for (const [i, s] of slabs.entries()) {
    if (!Number.isInteger(s.bp) || s.bp < 0 || s.bp > 5000) return `slab ${i + 1}: rate must be 0–50%`;
    const last = i === slabs.length - 1;
    if (last ? s.upto_paise !== null : !(Number.isInteger(s.upto_paise) && (s.upto_paise as number) > prev)) return last ? "the last slab has no upper limit" : `slab ${i + 1}: each upper limit must be above the one before`;
    if (!last) prev = s.upto_paise as number;
  }
  return null;
}
