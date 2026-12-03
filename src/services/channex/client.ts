/**
 * Thin Channex API v1 client. Auth is the `user-api-key` header, read from the CHANNEX_API_KEY Worker secret.
 * The base URL defaults to Channex staging; production is set with the CHANNEX_BASE_URL var.
 * Docs: https://docs.channex.io/api-v.1-documentation
 */
import type { Env } from "../../env";

export const CHANNEX_STAGING_URL = "https://staging.channex.io/api/v1";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class ChannexError extends Error {
  constructor(public status: number, message: string, public body?: unknown, public retryAfter?: number) { super(message); }
}

/** The integration is on only when the flag var says so and the API key secret is present. */
export function channexEnabled(env: Pick<Env, "CHANNEX_ENABLED" | "CHANNEX_API_KEY">): boolean {
  const flag = String(env.CHANNEX_ENABLED ?? "").trim().toLowerCase();
  return (flag === "1" || flag === "true" || flag === "on") && !!env.CHANNEX_API_KEY;
}

export interface AvailabilityValue { property_id: string; room_type_id: string; date_from: string; date_to: string; availability: number }
export interface RestrictionValue { property_id: string; rate_plan_id: string; date_from: string; date_to: string; rate: string }

export interface ChannexRoom {
  room_type_id: string | null; rate_plan_id: string | null; amount: string | null;
  checkin_date: string; checkout_date: string; days?: Record<string, string> | null;
  occupancy?: { adults?: number; children?: number; infants?: number } | null;
}
export interface RevisionAttributes {
  id: string; property_id: string; booking_id: string; unique_id: string | null; ota_reservation_code: string | null; ota_name: string | null;
  status: "new" | "modified" | "cancelled"; arrival_date: string; departure_date: string; amount: string | null; currency: string | null; notes?: string | null;
  occupancy?: { adults?: number; children?: number; infants?: number } | null;
  customer?: { name?: string | null; surname?: string | null; mail?: string | null; phone?: string | null } | null;
  rooms: ChannexRoom[];
  inserted_at?: string;
}

export class ChannexClient {
  private base: string;
  constructor(private apiKey: string, baseUrl?: string, private fetchImpl: FetchLike = (i, init) => fetch(i, init)) {
    if (!apiKey) throw new Error("CHANNEX_API_KEY is not set");
    this.base = (baseUrl || CHANNEX_STAGING_URL).replace(/\/+$/, "");
  }

  static fromEnv(env: Pick<Env, "CHANNEX_API_KEY" | "CHANNEX_BASE_URL">, fetchImpl?: FetchLike) {
    return new ChannexClient(env.CHANNEX_API_KEY ?? "", env.CHANNEX_BASE_URL, fetchImpl);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: { "user-api-key": this.apiKey, "content-type": "application/json", accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
    if (!res.ok) {
      const retry = Number(res.headers.get("retry-after"));
      const detail = json?.errors?.details ?? json?.errors ?? json;
      throw new ChannexError(res.status, `Channex ${method} ${path} → ${res.status}${res.status === 429 ? " (rate limited)" : ""}`, detail, Number.isFinite(retry) && retry > 0 ? retry : undefined);
    }
    return json as T;
  }

  /** POST /availability. Returns Channex's warnings: items it rejected while applying the rest. */
  async updateAvailability(values: AvailabilityValue[]): Promise<unknown[]> {
    if (!values.length) return [];
    const r = await this.request<{ meta?: { warnings?: unknown[] } }>("POST", "/availability", { values });
    return r?.meta?.warnings ?? [];
  }

  /** POST /restrictions (rates). */
  async updateRestrictions(values: RestrictionValue[]): Promise<unknown[]> {
    if (!values.length) return [];
    const r = await this.request<{ meta?: { warnings?: unknown[] } }>("POST", "/restrictions", { values });
    return r?.meta?.warnings ?? [];
  }

  /** GET /booking_revisions/feed: revisions not yet acked, oldest first. */
  async bookingFeed(channexPropertyId: string, page = 1, limit = 100): Promise<RevisionAttributes[]> {
    const q = new URLSearchParams({ "filter[property_id]": channexPropertyId, "order[inserted_at]": "asc", "pagination[page]": String(page), "pagination[limit]": String(limit) });
    const r = await this.request<{ data?: { id: string; attributes: RevisionAttributes }[] }>("GET", `/booking_revisions/feed?${q}`);
    return (r?.data ?? []).map((d) => ({ ...d.attributes, id: d.attributes?.id ?? d.id }));
  }

  /** POST /booking_revisions/:id/ack. */
  async ack(revisionId: string): Promise<void> {
    await this.request("POST", `/booking_revisions/${encodeURIComponent(revisionId)}/ack`);
  }
}
