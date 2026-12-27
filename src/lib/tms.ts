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

// Per-API-key sliding window timestamps so eval keys never throttle one another.
const rateLimitWindows = new Map<string, number[]>();

export function resetRateLimitWindowsForTests(): void {
  rateLimitWindows.clear();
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
      const created: WriteOutboxRecord = {
        ...rec,
        id: makeId("tw"),
        status: "PENDING",
        attempts: 0,
      };
      store.set(k, created);
      return created;
    },
    async recordAttempt(key, attempts, status, lastHttpStatus, lastError, response, tenantHash) {
      const k = sk(key, tenantHash);
      const cur = store.get(k);
      if (!cur) return;
      cur.attempts = attempts;
      cur.status = status;
      cur.lastHttpStatus = lastHttpStatus ?? cur.lastHttpStatus;
      cur.lastError = lastError ?? null;
      if (response !== undefined) cur.response = response;
      store.set(k, cur);
    },
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 15_000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.min(Math.max(dateMs - Date.now(), 0), 15_000);
  }
  return null;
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
    // Leave 2 req/min headroom below the TMS 30 RPM cap for clock skew.
    this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? 28;
    this.sleep = options.sleepImpl ?? defaultSleep;
    this.now = options.nowImpl ?? Date.now;
    this.log =
      options.onLog ??
      ((event, data) => {
        console.info(JSON.stringify({ component: "tms", event, ...redactForLog(data) as object }));
      });
  }

  private async waitForRateLimitSlot(): Promise<void> {
    const windowMs = 60_000;
    for (;;) {
      const ts = this.now();
      const history = (rateLimitWindows.get(this.keyBucket) ?? []).filter(
        (t) => ts - t < windowMs
      );
      if (history.length < this.maxRequestsPerMinute) {
        history.push(ts);
        rateLimitWindows.set(this.keyBucket, history);
        return;
      }
      const oldest = history[0];
      const waitMs = Math.min(Math.max(windowMs - (ts - oldest) + 50, 100), 10_000);
      this.log("rate_limit_wait", { keyBucket: this.keyBucket, waitMs });
      await this.sleep(waitMs);
    }
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    path: string,
    opts?: {
      body?: Record<string, unknown>;
      idempotencyKey?: string;
      onAttempt?: (attempt: number, status?: number, error?: string) => Promise<void>;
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
        if (opts?.body !== undefined) {
          headers["Content-Type"] = "application/json";
        }
        if (opts?.idempotencyKey) {
          headers["Idempotency-Key"] = opts.idempotencyKey;
        }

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
          if (opts?.onAttempt) await opts.onAttempt(attempt, res.status);
          return { data: parsed as T, status: res.status, attempts: attempt };
        }

        if (res.status === 429 && attempt <= this.maxRetries) {
          const retryMs =
            parseRetryAfterMs(res.headers.get("retry-after")) ??
            Math.min(this.baseBackoffMs * Math.pow(2, attempt), 8000);
          this.log("http_429_retry", { path, attempt, retryMs });
          if (opts?.onAttempt) await opts.onAttempt(attempt, 429, "Rate limited (429)");
          await this.sleep(retryMs);
          continue;
        }

        if (res.status >= 500 && attempt <= this.maxRetries) {
          const jitter = Math.floor(Math.random() * 120);
          const backoffMs = Math.min(this.baseBackoffMs * Math.pow(2, attempt - 1) + jitter, 6000);
          this.log("http_5xx_retry", { path, attempt, status: res.status, backoffMs });
          if (opts?.onAttempt) await opts.onAttempt(attempt, res.status, `TMS ${res.status}`);
          await this.sleep(backoffMs);
          continue;
        }

        if (opts?.onAttempt) await opts.onAttempt(attempt, res.status, rawText.slice(0, 200));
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
        if (opts?.onAttempt) await opts.onAttempt(attempt, undefined, msg);

        if (attempt > this.maxRetries) {
          break;
        }

        // Dropped write response / timeout / socket reset: ALWAYS retry with same Idempotency-Key.
        const jitter = Math.floor(Math.random() * 120);
        const backoffMs = Math.min(this.baseBackoffMs * Math.pow(2, attempt - 1) + jitter, 6000);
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
    if (Array.isArray(raw)) {
      return { items: raw as TmsNdrEvent[], nextPage: null };
    }
    const obj = (raw ?? {}) as Record<string, unknown>;
    const listCandidate =
      obj.items ?? obj.data ?? obj.events ?? obj.ndrs ?? obj.results ?? [];
    const items = Array.isArray(listCandidate) ? (listCandidate as TmsNdrEvent[]) : [];
    const next = obj.next_page ?? obj.nextPage ?? null;
    const nextPage = typeof next === "number" && Number.isFinite(next) ? next : null;
    return { items, nextPage };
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
    let count = 0;

    while (page !== null && count < maxPages) {
      const res = await this.listNdrsPage({ status, page, perPage: 50 });
      all.push(...res.items);
      count++;
      if (res.items.length === 0) break;
      page = res.nextPage;
    }

    return all;
  }

  async getNdrByAwb(awb: string): Promise<TmsNdrEvent | null> {
    const list = await this.listNdrsPage({ awb });
    const match = list.items.find((e) => e.awb === awb) ?? list.items[0];
    if (match) return match;

    // Fallback: inspect shipment endpoint directly in case the NDR already exists there.
    try {
      const shipment = await this.getShipment(awb);
      const obj = shipment as Record<string, unknown>;
      if (obj && typeof obj === "object" && (obj.awb || obj.ndr)) {
        const ndr = (obj.ndr ?? obj) as Partial<TmsNdrEvent>;
        if (ndr.reason_code && ndr.customer && ndr.address) {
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
      // Fail closed: reject explicit valid===false, and never default HTTP 200 without a boolean field to true.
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
        if (this.pincodeCache) await this.pincodeCache.set(result);
        return result;
      }
      throw err;
    }
  }

  private async reconcileWriteFromTms(
    awb: string,
    action: "reattempt" | "address" | "payment-mode" | "rto" | "opt-out",
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    try {
      const ship = await this.getShipment(awb);
      if (!ship || typeof ship !== "object") return null;

      if (action === "reattempt") {
        const na = ship.next_attempt as { date?: string; slot?: string } | undefined;
        if (na?.date === payload.date && na?.slot === payload.slot) {
          return { reconciled: true, shipment: ship };
        }
      } else if (action === "address") {
        const addr = ship.address as { line1?: string; landmark?: string; pincode?: string } | undefined;
        if (
          addr?.pincode === payload.pincode &&
          (!payload.line1 || addr?.line1 === payload.line1) &&
          (!payload.landmark || addr?.landmark === payload.landmark)
        ) {
          return { reconciled: true, shipment: ship };
        }
      } else if (action === "payment-mode") {
        if (String(ship.payment_mode || "").toLowerCase() === "prepaid") {
          return { reconciled: true, shipment: ship };
        }
      } else if (action === "rto") {
        if (String(ship.status || "").toUpperCase().includes("RTO")) {
          return { reconciled: true, shipment: ship };
        }
      } else if (action === "opt-out") {
        if (ship.opted_out === true) {
          return { reconciled: true, shipment: ship };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  async executeIdempotentWrite(params: {
    awb: string;
    ndrId: string;
    conversationId?: string | null;
    action: "reattempt" | "address" | "payment-mode" | "rto" | "opt-out";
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
    const shipmentId = `${tenantHash}:${params.awb}`;
    const idempotencyKey = buildIdempotencyKey(
      params.awb,
      params.ndrId,
      params.action,
      params.payload,
      tenantHash
    );

    const existing = await this.outbox.findByKey(idempotencyKey, tenantHash);
    if (existing && existing.status === "SUCCEEDED") {
      this.log("write_deduplicated", {
        awb: params.awb,
        action: params.action,
        idempotencyKey,
      });
      return {
        idempotencyKey,
        deduplicated: true,
        attempts: existing.attempts,
        response: existing.response ?? {},
      };
    }

    // Persist PENDING intent + key BEFORE the network call.
    await this.outbox.upsertPending({
      idempotencyKey,
      shipmentId,
      tenantHash,
      awb: params.awb,
      conversationId: params.conversationId ?? null,
      action: params.action,
      endpoint: params.endpoint,
      payload: params.payload,
    });

    try {
      const res = await this.requestJson<Record<string, unknown>>("POST", params.endpoint, {
        body: params.payload,
        idempotencyKey,
        onAttempt: async (attempt, status, error) => {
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

      return {
        idempotencyKey,
        deduplicated: false,
        attempts: res.attempts,
        response: res.data,
      };
    } catch (err) {
      const status = err instanceof TmsApiError ? err.status : undefined;
      // On ambiguous failures (dropped socket, timeout, 5xx), read back the shipment before giving up.
      if (status === 0 || (status !== undefined && status >= 500) || status === undefined) {
        const reconciled = await this.reconcileWriteFromTms(
          params.awb,
          params.action,
          params.payload
        );
        if (reconciled) {
          this.log("write_reconciled", { awb: params.awb, action: params.action, idempotencyKey });
          await this.outbox.recordAttempt(
            idempotencyKey,
            this.maxRetries + 1,
            "SUCCEEDED",
            200,
            null,
            reconciled,
            tenantHash
          );
          return {
            idempotencyKey,
            deduplicated: false,
            reconciled: true,
            attempts: this.maxRetries + 1,
            response: reconciled,
          };
        }
      }

      const msg = err instanceof Error ? err.message : String(err);
      await this.outbox.recordAttempt(
        idempotencyKey,
        this.maxRetries + 1,
        "FAILED",
        status,
        msg,
        undefined,
        tenantHash
      );
      throw err;
    }
  }

  async scheduleReattempt(params: {
    awb: string;
    ndrId: string;
    conversationId?: string | null;
    date: string;
    slot: "morning" | "afternoon" | "evening";
    note: string;
  }) {
    return this.executeIdempotentWrite({
      awb: params.awb,
      ndrId: params.ndrId,
      conversationId: params.conversationId,
      action: "reattempt",
      endpoint: `/v1/shipments/${encodeURIComponent(params.awb)}/reattempt`,
      payload: {
        date: params.date,
        slot: params.slot,
        note: params.note,
      },
    });
  }

  async updateAddress(params: {
    awb: string;
    ndrId: string;
    conversationId?: string | null;
    line1: string;
    landmark: string;
    city: string;
    pincode: string;
  }) {
    return this.executeIdempotentWrite({
      awb: params.awb,
      ndrId: params.ndrId,
      conversationId: params.conversationId,
      action: "address",
      endpoint: `/v1/shipments/${encodeURIComponent(params.awb)}/address`,
      payload: {
        line1: params.line1,
        landmark: params.landmark,
        city: params.city,
        pincode: params.pincode,
      },
    });
  }

  async switchToPrepaid(params: {
    awb: string;
    ndrId: string;
    conversationId?: string | null;
  }) {
    return this.executeIdempotentWrite({
      awb: params.awb,
      ndrId: params.ndrId,
      conversationId: params.conversationId,
      action: "payment-mode",
      endpoint: `/v1/shipments/${encodeURIComponent(params.awb)}/payment-mode`,
      payload: { mode: "prepaid" },
    });
  }

  async confirmRto(params: {
    awb: string;
    ndrId: string;
    conversationId?: string | null;
    reason: string;
  }) {
    return this.executeIdempotentWrite({
      awb: params.awb,
      ndrId: params.ndrId,
      conversationId: params.conversationId,
      action: "rto",
      endpoint: `/v1/shipments/${encodeURIComponent(params.awb)}/rto`,
      payload: { reason: params.reason },
    });
  }

  async optOut(params: {
    awb: string;
    ndrId: string;
    conversationId?: string | null;
  }) {
    return this.executeIdempotentWrite({
      awb: params.awb,
      ndrId: params.ndrId,
      conversationId: params.conversationId,
      action: "opt-out",
      endpoint: `/v1/shipments/${encodeURIComponent(params.awb)}/opt-out`,
      payload: {},
    });
  }

  async registerWebhook(url: string): Promise<Record<string, unknown>> {
    const res = await this.requestJson<Record<string, unknown>>("POST", "/v1/webhooks", {
      body: { url },
    });
    return res.data;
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
