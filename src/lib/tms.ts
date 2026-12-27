import { canonicalizeJson, makeId, sha256Hex } from "./crypto";
import { redactForLog } from "./pii";

export interface TmsNdrEvent {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: string;
  courier_remark?: string | null;
  attempt_no: number;
  attempted_at?: string | null;
  payment_mode: string;
  cod_amount: number;
  customer: {
    name: string;
    phone: string;
    preferred_language?: string | null;
  };
  address: {
    line1: string;
    city: string;
    pincode: string;
  };
  items?: Array<{ sku?: string; name?: string; qty?: number }>;
}

export interface PincodeResult {
  pincode: string;
  serviceable: boolean;
  city?: string | null;
  state?: string | null;
  raw: Record<string, unknown>;
}

export interface WriteOutboxRecord {
  id: string;
  idempotencyKey: string;
  shipmentId?: string;
  tenantHash?: string;
  awb: string;
  conversationId?: string | null;
  action: string;
  endpoint: string;
  payload: Record<string, unknown>;
  status: "PENDING" | "SUCCEEDED" | "FAILED";
  attempts: number;
  lastHttpStatus?: number | null;
  lastError?: string | null;
  response?: Record<string, unknown> | null;
}

export interface WriteOutboxAdapter {
  findByKey(idempotencyKey: string, tenantHash?: string): Promise<WriteOutboxRecord | null>;
  upsertPending(record: Omit<WriteOutboxRecord, "id" | "status" | "attempts">): Promise<WriteOutboxRecord>;
  recordAttempt(
    idempotencyKey: string,
    attempts: number,
    status: "PENDING" | "SUCCEEDED" | "FAILED",
    lastHttpStatus?: number | null,
    lastError?: string | null,
    response?: Record<string, unknown> | null,
    tenantHash?: string
  ): Promise<void>;
}

export interface PincodeCacheAdapter {
  get(pincode: string): Promise<PincodeResult | null>;
  set(result: PincodeResult): Promise<void>;
}

export interface TmsClientOptions {
  baseUrl?: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  outbox?: WriteOutboxAdapter;
  pincodeCache?: PincodeCacheAdapter;
  maxRetries?: number;
  baseBackoffMs?: number;
  requestTimeoutMs?: number;
  maxRequestsPerMinute?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  onLog?: (event: string, data: Record<string, unknown>) => void;
}

type WriteAction = "reattempt" | "address" | "payment-mode" | "rto" | "opt-out";

export class TmsApiError extends Error {
  status: number;
  body: string;
  constructor(message: string, status: number, body = "") {
    super(message);
    this.name = "TmsApiError";
    this.status = status;
    this.body = body;
  }
}

// Per-API-key sliding window + promise lock so concurrent calls cannot race past 30 RPM.
const rateLimitWindows = new Map<string, number[]>();
const rateLimitLocks = new Map<string, Promise<void>>();

export function resetRateLimitWindowsForTests(): void {
  rateLimitWindows.clear();
  rateLimitLocks.clear();
}

export function buildIdempotencyKey(
  awb: string,
  ndrId: string,
  action: string,
  payload: Record<string, unknown>,
  tenantHash = "default"
): string {
  const digest = sha256Hex(`${tenantHash}:${awb}:${ndrId}:${action}:${canonicalizeJson(payload)}`);
  return `ndr_${digest.slice(0, 32)}`;
}

export function createInMemoryOutbox(): WriteOutboxAdapter {
  const store = new Map<string, WriteOutboxRecord>();
  const sk = (key: string, tenantHash?: string) => `${tenantHash || "default"}:${key}`;
  return {
    async findByKey(key, tenantHash) {
      return store.get(sk(key, tenantHash)) ?? null;
    },
    async upsertPending(rec) {
      const k = sk(rec.idempotencyKey, rec.tenantHash);
      const existing = store.get(k);
      if (existing) return existing;
      const created: WriteOutboxRecord = { ...rec, id: makeId("tw"), status: "PENDING", attempts: 0 };
      store.set(k, created);
      return created;
    },
    async recordAttempt(key, attempts, status, lastHttpStatus, lastError, response, tenantHash) {
      const cur = store.get(sk(key, tenantHash));
      if (!cur) return;
      cur.attempts = attempts;
      cur.status = status;
      cur.lastHttpStatus = lastHttpStatus ?? cur.lastHttpStatus;
      cur.lastError = lastError ?? null;
      if (response !== undefined) cur.response = response;
    },
  };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 15_000);
  const dateMs = Date.parse(trimmed);
  return Number.isNaN(dateMs) ? null : Math.min(Math.max(dateMs - Date.now(), 0), 15_000);
}

export class TmsClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly keyBucket: string;
  private readonly fetchImpl: typeof fetch;
  private readonly outbox: WriteOutboxAdapter;
  private readonly pincodeCache?: PincodeCacheAdapter;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxRequestsPerMinute: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (event: string, data: Record<string, unknown>) => void;

  constructor(options: TmsClientOptions) {
    this.baseUrl = (
      options.baseUrl ||
      process.env.TMS_BASE_URL ||
      "https://d2fx6o52qv8n2b.cloudfront.net"
    ).replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.keyBucket = sha256Hex(options.apiKey).slice(0, 16);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.outbox = options.outbox ?? createInMemoryOutbox();
    this.pincodeCache = options.pincodeCache;
    this.maxRetries = options.maxRetries ?? 4;
    this.baseBackoffMs = options.baseBackoffMs ?? 350;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 6000;
    this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? 28;
    this.sleep = options.sleepImpl ?? defaultSleep;
    this.now = options.nowImpl ?? Date.now;
    this.log =
      options.onLog ??
      ((event, data) => {
        console.info(JSON.stringify({ component: "tms", event, ...(redactForLog(data) as object) }));
      });
  }

  private computeBackoffMs(attempt: number, withJitter = true): number {
    const jitter = withJitter ? Math.floor(Math.random() * 120) : 0;
    return Math.min(this.baseBackoffMs * Math.pow(2, attempt - 1) + jitter, 6000);
  }

  private async waitForRateLimitSlot(): Promise<void> {
    const prev = rateLimitLocks.get(this.keyBucket) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    rateLimitLocks.set(this.keyBucket, chained);

    await prev;
    try {
      const windowMs = 60_000;
      for (;;) {
        const ts = this.now();
        // Prune expired buckets opportunistically when the map grows.
        if (rateLimitWindows.size > 100) {
          for (const [bucket, list] of rateLimitWindows) {
            const active = list.filter((t) => ts - t < windowMs);
            if (active.length === 0) rateLimitWindows.delete(bucket);
            else rateLimitWindows.set(bucket, active);
          }
        }
        const history = (rateLimitWindows.get(this.keyBucket) ?? []).filter(
          (t) => ts - t < windowMs
        );
        if (history.length < this.maxRequestsPerMinute) {
          history.push(ts);
          rateLimitWindows.set(this.keyBucket, history);
          return;
        }
        const waitMs = Math.min(Math.max(windowMs - (ts - history[0]) + 50, 100), 10_000);
        this.log("rate_limit_wait", { keyBucket: this.keyBucket, waitMs });
        await this.sleep(waitMs);
      }
    } finally {
      release();
      if (rateLimitLocks.get(this.keyBucket) === chained) {
        rateLimitLocks.delete(this.keyBucket);
      }
    }
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    path: string,
    opts?: {
      body?: Record<string, unknown>;
      idempotencyKey?: string;
      onRetryOrFail?: (attempt: number, status?: number, error?: string) => Promise<void>;
    }
  ): Promise<{ data: T; status: number; attempts: number }> {
    const url = `${this.baseUrl}${path}`;
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
      await this.waitForRateLimitSlot();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);

      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
        };
        if (opts?.body !== undefined) headers["Content-Type"] = "application/json";
        if (opts?.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;

        const res = await this.fetchImpl(url, {
          method,
          headers,
          body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: controller.signal,
        });
        clearTimeout(timer);

        const rawText = await res.text();
        let parsed: unknown = {};
        if (rawText) {
          try {
            parsed = JSON.parse(rawText);
          } catch {
            parsed = { raw: rawText };
          }
        }

        if (res.ok) {
          return { data: parsed as T, status: res.status, attempts: attempt };
        }

        if (res.status === 429 && attempt <= this.maxRetries) {
          const retryMs =
            parseRetryAfterMs(res.headers.get("retry-after")) ??
            Math.min(this.baseBackoffMs * Math.pow(2, attempt), 8000);
          this.log("http_429_retry", { path, attempt, retryMs });
          if (opts?.onRetryOrFail) await opts.onRetryOrFail(attempt, 429, "Rate limited (429)");
          await this.sleep(retryMs);
          continue;
        }

        if (res.status >= 500 && attempt <= this.maxRetries) {
          const backoffMs = this.computeBackoffMs(attempt);
          this.log("http_5xx_retry", { path, attempt, status: res.status, backoffMs });
          if (opts?.onRetryOrFail) await opts.onRetryOrFail(attempt, res.status, `TMS ${res.status}`);
          await this.sleep(backoffMs);
          continue;
        }

        if (opts?.onRetryOrFail) await opts.onRetryOrFail(attempt, res.status, rawText.slice(0, 200));
        throw new TmsApiError(
          `TMS ${method} ${path} failed with ${res.status}`,
          res.status,
          rawText.slice(0, 500)
        );
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof TmsApiError) throw err;

        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (opts?.onRetryOrFail) await opts.onRetryOrFail(attempt, undefined, msg);
        if (attempt > this.maxRetries) break;

        const backoffMs = this.computeBackoffMs(attempt);
        this.log("network_retry", {
          path,
          attempt,
          error: msg,
          backoffMs,
          hasIdempotencyKey: Boolean(opts?.idempotencyKey),
        });
        await this.sleep(backoffMs);
      }
    }

    throw new TmsApiError(
      `TMS ${method} ${path} exhausted retries: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      0
    );
  }

  private normalizeNdrList(raw: unknown): { items: TmsNdrEvent[]; nextPage: number | null } {
    if (Array.isArray(raw)) return { items: raw as TmsNdrEvent[], nextPage: null };
    const obj = (raw ?? {}) as Record<string, unknown>;
    const candidate = obj.items ?? obj.data ?? obj.events ?? obj.ndrs ?? obj.results ?? [];
    const items = Array.isArray(candidate) ? (candidate as TmsNdrEvent[]) : [];
    const next = obj.next_page ?? obj.nextPage ?? null;
    return { items, nextPage: typeof next === "number" && Number.isFinite(next) ? next : null };
  }

  async listNdrsPage(params: {
    status?: "open" | "closed";
    page?: number;
    perPage?: number;
    awb?: string;
  }): Promise<{ items: TmsNdrEvent[]; nextPage: number | null }> {
    const qs = new URLSearchParams();
    if (params.awb) {
      qs.set("awb", params.awb);
    } else {
      if (params.status) qs.set("status", params.status);
      qs.set("page", String(params.page ?? 1));
      qs.set("per_page", String(params.perPage ?? 50));
    }
    const res = await this.requestJson<unknown>("GET", `/v1/ndr?${qs.toString()}`);
    return this.normalizeNdrList(res.data);
  }

  async listAllNdrs(status: "open" | "closed" = "open", maxPages = 50): Promise<TmsNdrEvent[]> {
    const all: TmsNdrEvent[] = [];
    let page: number | null = 1;
    for (let count = 0; page !== null && count < maxPages; count++) {
      const res = await this.listNdrsPage({ status, page, perPage: 50 });
      if (res.items.length === 0) break;
      all.push(...res.items);
      page = res.nextPage;
    }
    return all;
  }

  async getNdrByAwb(awb: string): Promise<TmsNdrEvent | null> {
    const list = await this.listNdrsPage({ awb });
    const match = list.items.find((e) => e.awb === awb) ?? list.items[0];
    if (match) return match;

    try {
      const obj = await this.getShipment(awb);
      const ndr = (obj?.ndr ?? obj) as Partial<TmsNdrEvent>;
      if (ndr?.reason_code && ndr.customer && ndr.address) {
        return {
          ndr_id: ndr.ndr_id || `NDR_${awb}`,
          awb,
          brand: ndr.brand || String(obj.brand ?? "Unknown"),
          reason_code: ndr.reason_code,
          courier_remark: ndr.courier_remark ?? null,
          attempt_no: Number(ndr.attempt_no ?? 1),
          attempted_at: ndr.attempted_at ?? null,
          payment_mode: ndr.payment_mode || "COD",
          cod_amount: Number(ndr.cod_amount ?? 0),
          customer: ndr.customer,
          address: ndr.address,
          items: ndr.items ?? [],
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  async getShipment(awb: string): Promise<Record<string, unknown>> {
    const res = await this.requestJson<Record<string, unknown>>(
      "GET",
      `/v1/shipments/${encodeURIComponent(awb)}`
    );
    return res.data;
  }

  async checkPincode(pincode: string): Promise<PincodeResult> {
    const clean = pincode.trim();
    if (!/^[1-9]\d{5}$/.test(clean)) {
      return {
        pincode: clean,
        serviceable: false,
        raw: { error: "Invalid 6-digit Indian pincode format" },
      };
    }

    if (this.pincodeCache) {
      const cached = await this.pincodeCache.get(clean);
      if (cached) return cached;
    }

    try {
      const res = await this.requestJson<Record<string, unknown>>(
        "GET",
        `/v1/pincodes/${encodeURIComponent(clean)}`
      );
      const data = res.data ?? {};
      const serviceable =
        data.valid === false
          ? false
          : typeof data.serviceable === "boolean"
            ? data.serviceable
            : typeof data.is_serviceable === "boolean"
              ? data.is_serviceable
              : typeof data.cod_available === "boolean"
                ? data.cod_available
                : false;

      const result: PincodeResult = {
        pincode: clean,
        serviceable,
        city: typeof data.city === "string" ? data.city : null,
        state: typeof data.state === "string" ? data.state : null,
        raw: data,
      };
      if (this.pincodeCache) await this.pincodeCache.set(result);
      return result;
    } catch (err) {
      if (err instanceof TmsApiError && (err.status === 404 || err.status === 400 || err.status === 422)) {
        const result: PincodeResult = {
          pincode: clean,
          serviceable: false,
          raw: { status: err.status, body: err.body },
        };
        // Only cache explicit 404 (not transient validation errors).
        if (err.status === 404 && this.pincodeCache) await this.pincodeCache.set(result);
        return result;
      }
      throw err;
    }
  }

  private async reconcileWriteFromTms(
    awb: string,
    action: WriteAction,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    try {
      const ship = await this.getShipment(awb);
      if (!ship || typeof ship !== "object") return null;

      const norm = (v: unknown) => String(v ?? "").trim();
      const matched =
        (action === "reattempt" &&
          norm((ship.next_attempt as { date?: string } | undefined)?.date) === norm(payload.date) &&
          norm((ship.next_attempt as { slot?: string } | undefined)?.slot) === norm(payload.slot)) ||
        (action === "address" &&
          (() => {
            const addr = ship.address as { line1?: string; landmark?: string; pincode?: string } | undefined;
            return (
              norm(addr?.pincode) === norm(payload.pincode) &&
              (!payload.line1 || norm(addr?.line1) === norm(payload.line1)) &&
              (!payload.landmark || norm(addr?.landmark) === norm(payload.landmark))
            );
          })()) ||
        (action === "payment-mode" && norm(ship.payment_mode).toLowerCase() === "prepaid") ||
        (action === "rto" && norm(ship.status).toUpperCase().includes("RTO")) ||
        (action === "opt-out" && ship.opted_out === true);

      return matched ? { reconciled: true, shipment: ship } : null;
    } catch {
      return null;
    }
  }

  async executeIdempotentWrite(params: {
    awb: string;
    ndrId: string;
    conversationId?: string | null;
    action: WriteAction;
    endpoint: string;
    payload: Record<string, unknown>;
  }): Promise<{
    idempotencyKey: string;
    deduplicated: boolean;
    reconciled?: boolean;
    attempts: number;
    response: Record<string, unknown>;
  }> {
    const tenantHash = this.keyBucket;
    const idempotencyKey = buildIdempotencyKey(
      params.awb,
      params.ndrId,
      params.action,
      params.payload,
      tenantHash
    );

    const existing = await this.outbox.findByKey(idempotencyKey, tenantHash);
    if (existing?.status === "SUCCEEDED") {
      this.log("write_deduplicated", { awb: params.awb, action: params.action, idempotencyKey });
      return {
        idempotencyKey,
        deduplicated: true,
        attempts: existing.attempts,
        response: existing.response ?? {},
      };
    }

    await this.outbox.upsertPending({
      idempotencyKey,
      shipmentId: `${tenantHash}:${params.awb}`,
      tenantHash,
      awb: params.awb,
      conversationId: params.conversationId ?? null,
      action: params.action,
      endpoint: params.endpoint,
      payload: params.payload,
    });

    let attemptCount = 0;
    try {
      const res = await this.requestJson<Record<string, unknown>>("POST", params.endpoint, {
        body: params.payload,
        idempotencyKey,
        onRetryOrFail: async (attempt, status, error) => {
          attemptCount = attempt;
          await this.outbox.recordAttempt(
            idempotencyKey,
            attempt,
            "PENDING",
            status,
            error,
            undefined,
            tenantHash
          );
        },
      });

      await this.outbox.recordAttempt(
        idempotencyKey,
        res.attempts,
        "SUCCEEDED",
        res.status,
        null,
        res.data,
        tenantHash
      );
      return { idempotencyKey, deduplicated: false, attempts: res.attempts, response: res.data };
    } catch (err) {
      const attempts = attemptCount || 1;
      const status = err instanceof TmsApiError ? err.status : undefined;
      if (status === 0 || (status !== undefined && status >= 500) || status === undefined) {
        const reconciled = await this.reconcileWriteFromTms(params.awb, params.action, params.payload);
        if (reconciled) {
          this.log("write_reconciled", { awb: params.awb, action: params.action, idempotencyKey });
          await this.outbox.recordAttempt(
            idempotencyKey,
            attempts,
            "SUCCEEDED",
            200,
            null,
            reconciled,
            tenantHash
          );
          return { idempotencyKey, deduplicated: false, reconciled: true, attempts, response: reconciled };
        }
      }

      await this.outbox.recordAttempt(
        idempotencyKey,
        attempts,
        "FAILED",
        status,
        err instanceof Error ? err.message : String(err),
        undefined,
        tenantHash
      );
      throw err;
    }
  }

  private writeShipment(
    awb: string,
    ndrId: string,
    conversationId: string | null | undefined,
    action: WriteAction,
    payload: Record<string, unknown>
  ) {
    return this.executeIdempotentWrite({
      awb,
      ndrId,
      conversationId,
      action,
      endpoint: `/v1/shipments/${encodeURIComponent(awb)}/${action}`,
      payload,
    });
  }

  scheduleReattempt(p: {
    awb: string;
    ndrId: string;
    conversationId?: string | null;
    date: string;
    slot: "morning" | "afternoon" | "evening";
    note: string;
  }) {
    return this.writeShipment(p.awb, p.ndrId, p.conversationId, "reattempt", {
      date: p.date,
      slot: p.slot,
      note: p.note,
    });
  }

  updateAddress(p: {
    awb: string;
    ndrId: string;
    conversationId?: string | null;
    line1: string;
    landmark: string;
    city: string;
    pincode: string;
  }) {
    return this.writeShipment(p.awb, p.ndrId, p.conversationId, "address", {
      line1: p.line1,
      landmark: p.landmark,
      city: p.city,
      pincode: p.pincode,
    });
  }

  switchToPrepaid(p: { awb: string; ndrId: string; conversationId?: string | null }) {
    return this.writeShipment(p.awb, p.ndrId, p.conversationId, "payment-mode", { mode: "prepaid" });
  }

  confirmRto(p: { awb: string; ndrId: string; conversationId?: string | null; reason: string }) {
    return this.writeShipment(p.awb, p.ndrId, p.conversationId, "rto", { reason: p.reason });
  }

  optOut(p: { awb: string; ndrId: string; conversationId?: string | null }) {
    return this.writeShipment(p.awb, p.ndrId, p.conversationId, "opt-out", {});
  }

  async createSandboxNdr(params: {
    reason_code: string;
    language?: string;
    customer_name?: string;
  }): Promise<Record<string, unknown>> {
    const res = await this.requestJson<Record<string, unknown>>("POST", "/v1/sandbox/ndr", {
      body: params,
    });
    return res.data;
  }
}
