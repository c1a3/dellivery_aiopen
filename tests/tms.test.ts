import { describe, expect, it, beforeEach } from "vitest";
import {
  TmsClient,
  createInMemoryOutbox,
  resetRateLimitWindowsForTests,
} from "@/lib/tms";

beforeEach(() => {
  resetRateLimitWindowsForTests();
});

describe("TmsClient resilience & idempotency", () => {
  it("retries 5xx responses with backoff and succeeds", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchMock: typeof fetch = async () => {
      calls++;
      if (calls < 3) {
        return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
      }
      return new Response(JSON.stringify({ items: [{ awb: "DLV1" }], next_page: null }), {
        status: 200,
      });
    };

    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "key-5xx",
      fetchImpl: fetchMock,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      onLog: () => {},
    });

    const page = await client.listNdrsPage({ status: "open", page: 1 });
    expect(page.items).toHaveLength(1);
    expect(calls).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]).toBeGreaterThanOrEqual(sleeps[0]);
  });

  it("honors 429 Retry-After header", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchMock: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response("too many", {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      }
      return new Response(JSON.stringify({ serviceable: true, city: "Pune" }), {
        status: 200,
      });
    };

    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "key-429",
      fetchImpl: fetchMock,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      onLog: () => {},
    });

    const pin = await client.checkPincode("411021");
    expect(pin.serviceable).toBe(true);
    expect(pin.city).toBe("Pune");
    expect(sleeps[0]).toBe(2000);
  });

  it("paginates GET /v1/ndr until next_page is null", async () => {
    const requestedPages: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const p = url.searchParams.get("page") ?? "1";
      requestedPages.push(p);
      if (p === "1") {
        return new Response(JSON.stringify({ items: [{ awb: "A1" }], next_page: 2 }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ items: [{ awb: "A2" }], next_page: null }), {
        status: 200,
      });
    };

    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "key-page",
      fetchImpl: fetchMock,
      onLog: () => {},
    });

    const all = await client.listAllNdrs("open");
    expect(all.map((x) => x.awb)).toEqual(["A1", "A2"]);
    expect(requestedPages).toEqual(["1", "2"]);
  });

  it("never double-books when the TMS drops the response to a write that succeeded", async () => {
    const seenKeys: string[] = [];
    const serverApplied = new Map<string, number>();
    let courierBookings = 0;
    let firstAttempt = true;

    const fetchMock: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const idemKey = headers.get("Idempotency-Key");
      expect(idemKey).toBeTruthy();
      seenKeys.push(idemKey!);

      if (!serverApplied.has(idemKey!)) {
        // TMS applies the reschedule server-side...
        courierBookings++;
        serverApplied.set(idemKey!, courierBookings);
      }

      if (firstAttempt) {
        firstAttempt = false;
        // ...and drops the TCP response before client sees 200 OK.
        throw new Error("socket hang up");
      }

      return new Response(
        JSON.stringify({ ok: true, booking_id: serverApplied.get(idemKey!) }),
        { status: 200 }
      );
    };

    const outbox = createInMemoryOutbox();
    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "key-drop",
      fetchImpl: fetchMock,
      outbox,
      sleepImpl: async () => {},
      onLog: () => {},
    });

    const first = await client.scheduleReattempt({
      awb: "DLV100",
      ndrId: "NDR100",
      date: "2026-12-25",
      slot: "morning",
      note: "customer confirmed",
    });

    expect(first.attempts).toBe(2);
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toBe(seenKeys[1]);
    expect(courierBookings).toBe(1);

    // Calling again with identical intent deduplicates via local outbox (0 extra HTTP POSTs).
    const second = await client.scheduleReattempt({
      awb: "DLV100",
      ndrId: "NDR100",
      date: "2026-12-25",
      slot: "morning",
      note: "customer confirmed",
    });
    expect(second.deduplicated).toBe(true);
    expect(seenKeys).toHaveLength(2);
    expect(courierBookings).toBe(1);
  });

  it("rate limits per API key bucket independently", async () => {
    const waits: number[] = [];
    const clock = 1_000_000;
    const okFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ serviceable: true }), { status: 200 });

    const makeClient = (apiKey: string) =>
      new TmsClient({
        baseUrl: "https://tms.test",
        apiKey,
        fetchImpl: okFetch,
        maxRequestsPerMinute: 2,
        nowImpl: () => clock,
        sleepImpl: async (ms) => {
          waits.push(ms);
        },
        onLog: () => {},
      });

    const cA = makeClient("tenant-a");
    const cB = makeClient("tenant-b");

    await cA.checkPincode("560038");
    await cA.checkPincode("560039");
    // Tenant B still has a completely separate window — zero waits.
    await cB.checkPincode("110016");
    await cB.checkPincode("110017");
    expect(waits).toHaveLength(0);
  });

  it("fails closed on valid=false or empty 200 pincode responses", async () => {
    const fetchMock: typeof fetch = async (input) => {
      if (String(input).endsWith("999999")) {
        return new Response(JSON.stringify({ valid: false, serviceable: true }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };
    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "key-pin",
      fetchImpl: fetchMock,
      onLog: () => {},
    });
    expect((await client.checkPincode("999999")).serviceable).toBe(false);
    expect((await client.checkPincode("560001")).serviceable).toBe(false);
  });

  it("reconciles ambiguous write failure via GET /v1/shipments/{awb} read-back", async () => {
    const fetchMock: typeof fetch = async (input, init) => {
      if ((init?.method || "GET") === "POST") {
        throw new Error("connection reset");
      }
      if (String(input).includes("/v1/shipments/DLVREC1")) {
        return new Response(
          JSON.stringify({
            awb: "DLVREC1",
            status: "REATTEMPT_SCHEDULED",
            next_attempt: { date: "2026-12-28", slot: "afternoon" },
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "key-rec",
      fetchImpl: fetchMock,
      outbox: createInMemoryOutbox(),
      maxRetries: 1,
      sleepImpl: async () => {},
      onLog: () => {},
    });

    const res = await client.scheduleReattempt({
      awb: "DLVREC1",
      ndrId: "NDRREC1",
      date: "2026-12-28",
      slot: "afternoon",
      note: "confirmed",
    });
    expect(res.reconciled).toBe(true);
  });

  it("records actual attempt count on immediate 400 and skips caching 400 pincode errors", async () => {
    let cacheSets = 0;
    const outbox = createInMemoryOutbox();
    const fetchMock: typeof fetch = async (input) => {
      if (String(input).includes("/v1/pincodes/")) {
        return new Response(JSON.stringify({ error: "bad" }), { status: 400 });
      }
      return new Response(JSON.stringify({ error: "bad payload" }), { status: 400 });
    };

    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "key-400",
      fetchImpl: fetchMock,
      outbox,
      pincodeCache: {
        get: async () => null,
        set: async () => {
          cacheSets++;
        },
      },
      onLog: () => {},
    });

    const pin = await client.checkPincode("560001");
    expect(pin.serviceable).toBe(false);
    expect(cacheSets).toBe(0);

    await expect(
      client.confirmRto({ awb: "DLV400", ndrId: "NDR400", reason: "refused" })
    ).rejects.toThrow();
    const stored = await outbox.findByKey(
      (await import("@/lib/tms")).buildIdempotencyKey(
        "DLV400",
        "NDR400",
        "rto",
        { reason: "refused" },
        (await import("@/lib/crypto")).sha256Hex("key-400").slice(0, 16)
      ),
      (await import("@/lib/crypto")).sha256Hex("key-400").slice(0, 16)
    );
    expect(stored?.attempts).toBe(1);
    expect(stored?.status).toBe("FAILED");
  });
});
