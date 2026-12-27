"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { RefreshCw, Plus, Bell, Search, ArrowRight, AlertCircle } from "lucide-react";
import { AppShell } from "./app-shell";
import { DEFAULT_BRAND_POLICIES } from "@/lib/brands";
import { runRemindersAction, spawnSandboxNdrAction, syncTmsAction } from "@/app/actions";

interface ConversationRow {
  id: string;
  awb: string;
  source: string;
  language: string;
  state: string;
  outcomeAction: string | null;
  humanTakeover: boolean;
  estimatedCostInr: number;
  createdAt: string;
  updatedAt: string;
  brand: string;
  reasonCode: string;
  codAmount: number;
  attemptNo: number;
  customerName: string;
  customerPhoneMasked: string;
  addressCity: string;
  addressPincode: string;
  optedOut: boolean;
}

interface Metrics {
  contacted: number;
  resolved: number;
  rescued: number;
  rescuedPct: number;
  rtoConfirmed: number;
  optedOut: number;
  needsHuman: number;
  medianTtrMinutes: number | null;
  totalCostInr: number;
  costPerRescuedInr: number;
  estimatedWhatsAppFeePerConvInr: number;
}

const STATE_BADGE: Record<string, string> = {
  OPEN: "bg-sky-50 text-sky-800 border-sky-200",
  AWAITING_CONFIRM: "bg-amber-50 text-amber-800 border-amber-200",
  RESOLVED: "bg-emerald-50 text-emerald-800 border-emerald-200",
  RTO_CONFIRMED: "bg-rose-50 text-rose-800 border-rose-200",
  OPTED_OUT: "bg-neutral-100 text-neutral-700 border-neutral-300",
  CLOSED_POLITELY: "bg-slate-100 text-slate-700 border-slate-300",
  HANDOFF: "bg-indigo-50 text-indigo-800 border-indigo-200",
};

const REASON_LABELS: Record<string, string> = {
  CUSTOMER_NOT_REACHABLE: "Not reachable",
  ADDRESS_ISSUE: "Address issue",
  FUTURE_DELIVERY_REQUESTED: "Future slot",
  CUSTOMER_REFUSED: "Refused",
  COD_NOT_READY: "COD not ready",
};

const LANG_LABELS: Record<string, string> = {
  en: "English",
  hinglish: "Hinglish",
  hi: "Hindi",
  ta: "Tamil",
};

export function OpsConsole() {
  const router = useRouter();
  const [rows, setRows] = useState<ConversationRow[]>([]);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [stateFilter, setStateFilter] = useState("all");
  const [reasonFilter, setReasonFilter] = useState("all");
  const [brandFilter, setBrandFilter] = useState("all");
  const [langFilter, setLangFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  const [showSpawn, setShowSpawn] = useState(false);
  const [spawnReason, setSpawnReason] = useState("CUSTOMER_NOT_REACHABLE");
  const [spawnLang, setSpawnLang] = useState("en");

  const loadMetrics = useCallback(async () => {
    const mQs = sourceFilter !== "all" ? `?source=${sourceFilter}` : "";
    const metRes = await fetch(`/api/metrics${mQs}`);
    if (!metRes.ok) {
      throw new Error((await metRes.text()) || `Metrics request failed (HTTP ${metRes.status})`);
    }
    setMetrics((await metRes.json()) as Metrics);
  }, [sourceFilter]);

  const loadConversations = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (stateFilter !== "all") qs.set("state", stateFilter);
      if (reasonFilter !== "all") qs.set("reason", reasonFilter);
      if (brandFilter !== "all") qs.set("brand", brandFilter);
      if (langFilter !== "all") qs.set("language", langFilter);
      if (sourceFilter !== "all") qs.set("source", sourceFilter);
      if (debouncedSearch) qs.set("q", debouncedSearch);

      const convRes = await fetch(`/api/conversations?${qs.toString()}`);
      if (!convRes.ok) {
        throw new Error((await convRes.text()) || `Queue request failed (HTTP ${convRes.status})`);
      }
      const convJson = (await convRes.json()) as { conversations: ConversationRow[] };
      setRows(convJson.conversations);
    } catch (err) {
      setBanner({
        kind: "err",
        text: err instanceof Error ? err.message : "Failed to load queue",
      });
    } finally {
      setLoading(false);
    }
  }, [stateFilter, reasonFilter, brandFilter, langFilter, sourceFilter, debouncedSearch]);

  const loadData = useCallback(async () => {
    try {
      await Promise.all([loadConversations(), loadMetrics()]);
    } catch (err) {
      setBanner({
        kind: "err",
        text: err instanceof Error ? err.message : "Failed to load metrics",
      });
    }
  }, [loadConversations, loadMetrics]);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    void loadMetrics().catch((err) =>
      setBanner({
        kind: "err",
        text: err instanceof Error ? err.message : "Failed to load metrics",
      })
    );
  }, [loadMetrics]);

  async function handleSyncTms() {
    setBusyAction("sync");
    setBanner(null);
    try {
      const json = await syncTmsAction();
      if (!json.ok) throw new Error(json.error || "TMS sync failed");
      setBanner({
        kind: "ok",
        text: `Synced ${json.fetched ?? 0} open NDR(s) from TMS (${json.created ?? 0} new chats started).`,
      });
      await loadData();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Sync failed" });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRunReminders() {
    setBusyAction("remind");
    setBanner(null);
    try {
      const json = await runRemindersAction();
      if (!json.ok) throw new Error(json.error || "Reminder sweep failed");
      setBanner({
        kind: "ok",
        text: `Reminder sweep complete: ${json.reminded ?? 0} reminded, ${json.handedOff ?? 0} handed to ops.`,
      });
      await loadData();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Reminder sweep failed" });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSpawnNdr() {
    setBusyAction("spawn");
    setBanner(null);
    try {
      const json = await spawnSandboxNdrAction({
        reason_code: spawnReason,
        language: spawnLang,
      });
      if (!json.ok) throw new Error(json.error || "Failed to create sandbox NDR");
      setShowSpawn(false);
      if (json.conversationId) {
        router.push(`/conversations/${json.conversationId}`);
        return;
      }
      await loadData();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Spawn failed" });
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <AppShell
      title="Failed Delivery Queue"
      subtitle="Monitor live NDR conversations, take over threads, and verify idempotent TMS write-backs."
      actions={
        <>
          <button
            type="button"
            onClick={() => void handleRunReminders()}
            disabled={busyAction !== null}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white border border-[#d0d5dd] rounded text-[#344054] hover:bg-[#f9fafb] disabled:opacity-50"
          >
            <Bell className="w-3.5 h-3.5" />
            {busyAction === "remind" ? "Sweeping..." : "Run Reminders"}
          </button>
          <button
            type="button"
            onClick={() => void handleSyncTms()}
            disabled={busyAction !== null}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white border border-[#d0d5dd] rounded text-[#344054] hover:bg-[#f9fafb] disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busyAction === "sync" ? "animate-spin" : ""}`} />
            {busyAction === "sync" ? "Syncing..." : "Sync TMS"}
          </button>
          <button
            type="button"
            onClick={() => setShowSpawn((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#1e3a5f] text-white rounded hover:bg-[#162c49]"
          >
            <Plus className="w-3.5 h-3.5" />
            New Test NDR
          </button>
        </>
      }
    >
      {banner ? (
        <div
          className={`mb-4 px-3.5 py-2.5 rounded border text-xs flex items-center justify-between ${
            banner.kind === "ok"
              ? "bg-emerald-50 border-emerald-200 text-emerald-900"
              : "bg-rose-50 border-rose-200 text-rose-900"
          }`}
        >
          <div className="flex items-center gap-2">
            {banner.kind === "err" ? <AlertCircle className="w-3.5 h-3.5 shrink-0" /> : null}
            <span>{banner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="text-[11px] underline ml-4 shrink-0"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {showSpawn ? (
        <div className="mb-4 p-4 bg-white border border-[#e4e7ec] rounded-md flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-[11px] font-medium text-[#475467] mb-1">
              Failure Reason
            </label>
            <select
              value={spawnReason}
              onChange={(e) => setSpawnReason(e.target.value)}
              className="text-xs border border-[#d0d5dd] rounded px-2.5 py-1.5 bg-white"
            >
              <option value="CUSTOMER_NOT_REACHABLE">CUSTOMER_NOT_REACHABLE</option>
              <option value="ADDRESS_ISSUE">ADDRESS_ISSUE</option>
              <option value="FUTURE_DELIVERY_REQUESTED">FUTURE_DELIVERY_REQUESTED</option>
              <option value="COD_NOT_READY">COD_NOT_READY</option>
              <option value="CUSTOMER_REFUSED">CUSTOMER_REFUSED</option>
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-medium text-[#475467] mb-1">
              Initial Language
            </label>
            <select
              value={spawnLang}
              onChange={(e) => setSpawnLang(e.target.value)}
              className="text-xs border border-[#d0d5dd] rounded px-2.5 py-1.5 bg-white"
            >
              <option value="en">English</option>
              <option value="hi">Hindi (Devanagari)</option>
              <option value="ta">Tamil</option>
            </select>
          </div>
          <button
            type="button"
            onClick={() => void handleSpawnNdr()}
            disabled={busyAction !== null}
            className="px-3 py-1.5 text-xs font-medium bg-[#1e3a5f] text-white rounded hover:bg-[#162c49] disabled:opacity-50"
          >
            {busyAction === "spawn" ? "Creating in TMS..." : "Create & Open Chat"}
          </button>
          <button
            type="button"
            onClick={() => setShowSpawn(false)}
            className="px-3 py-1.5 text-xs text-[#475467] hover:text-[#101828]"
          >
            Cancel
          </button>
        </div>
      ) : null}

      <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 mb-5">
        <MetricCard label="Contacted" value={metrics ? String(metrics.contacted) : "—"} />
        <MetricCard label="Resolved" value={metrics ? String(metrics.resolved) : "—"} />
        <MetricCard
          label="Rescued %"
          value={metrics ? `${metrics.rescuedPct.toFixed(1)}%` : "—"}
          sub={metrics ? `${metrics.rescued} saved` : undefined}
        />
        <MetricCard
          label="Needs Human"
          value={metrics ? String(metrics.needsHuman) : "—"}
          sub={metrics ? `${metrics.rtoConfirmed} RTO · ${metrics.optedOut} opt-out` : undefined}
        />
        <MetricCard
          label="Median TTR"
          value={
            metrics && metrics.medianTtrMinutes !== null
              ? `${metrics.medianTtrMinutes.toFixed(1)}m`
              : "—"
          }
          sub="Target: < 120m"
        />
        <MetricCard
          label="Est. Cost / Rescued"
          value={metrics ? `₹${metrics.costPerRescuedInr.toFixed(2)}` : "—"}
          sub="LLM est. (< ₹10 cap)"
        />
      </section>

      <section className="bg-white border border-[#e4e7ec] rounded-md overflow-hidden">
        <div className="p-3 border-b border-[#e4e7ec] flex flex-wrap items-center gap-2.5 bg-[#fcfcfd]">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search className="w-3.5 h-3.5 text-[#667085] absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter AWB, brand, city..."
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-[#d0d5dd] rounded bg-white focus:outline-none focus:border-[#1e3a5f]"
            />
          </div>

          <select
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value)}
            className="text-xs border border-[#d0d5dd] rounded px-2.5 py-1.5 bg-white text-[#344054]"
          >
            <option value="all">All states</option>
            <option value="OPEN">Open</option>
            <option value="AWAITING_CONFIRM">Awaiting confirm</option>
            <option value="HANDOFF">Needs human</option>
            <option value="RESOLVED">Resolved</option>
            <option value="RTO_CONFIRMED">RTO confirmed</option>
            <option value="OPTED_OUT">Opted out</option>
            <option value="CLOSED_POLITELY">Closed politely</option>
          </select>

          <select
            value={reasonFilter}
            onChange={(e) => setReasonFilter(e.target.value)}
            className="text-xs border border-[#d0d5dd] rounded px-2.5 py-1.5 bg-white text-[#344054]"
          >
            <option value="all">All reasons</option>
            <option value="CUSTOMER_NOT_REACHABLE">Not reachable</option>
            <option value="ADDRESS_ISSUE">Address issue</option>
            <option value="FUTURE_DELIVERY_REQUESTED">Future slot</option>
            <option value="COD_NOT_READY">COD not ready</option>
            <option value="CUSTOMER_REFUSED">Refused</option>
          </select>

          <select
            value={brandFilter}
            onChange={(e) => setBrandFilter(e.target.value)}
            className="text-xs border border-[#d0d5dd] rounded px-2.5 py-1.5 bg-white text-[#344054]"
          >
            <option value="all">All brands</option>
            {DEFAULT_BRAND_POLICIES.map((b) => (
              <option key={b.brand} value={b.brand}>
                {b.brand}
              </option>
            ))}
          </select>

          <select
            value={langFilter}
            onChange={(e) => setLangFilter(e.target.value)}
            className="text-xs border border-[#d0d5dd] rounded px-2.5 py-1.5 bg-white text-[#344054]"
          >
            <option value="all">All languages</option>
            <option value="en">English</option>
            <option value="hinglish">Hinglish</option>
            <option value="hi">Hindi</option>
            <option value="ta">Tamil</option>
          </select>

          <select
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
            className="text-xs border border-[#d0d5dd] rounded px-2.5 py-1.5 bg-white text-[#344054]"
          >
            <option value="all">Ops + Eval</option>
            <option value="ops">Ops only</option>
            <option value="eval">Eval hook only</option>
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#e4e7ec] bg-[#f9fafb] text-[11px] font-medium text-[#667085] uppercase tracking-wider">
                <th className="py-2.5 px-4">AWB / Brand</th>
                <th className="py-2.5 px-3">Customer</th>
                <th className="py-2.5 px-3">Reason</th>
                <th className="py-2.5 px-3">Language</th>
                <th className="py-2.5 px-3">COD</th>
                <th className="py-2.5 px-3">Status</th>
                <th className="py-2.5 px-3">Outcome</th>
                <th className="py-2.5 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e4e7ec] text-xs">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-[#667085]">
                    Loading queue...
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-[#667085]">
                    <p className="font-medium text-[#344054]">No NDR conversations yet.</p>
                    <p className="mt-1">
                      Click <span className="font-medium">Sync TMS</span> to pull open failed deliveries or{" "}
                      <span className="font-medium">New Test NDR</span> to spawn a fresh shipment for testing.
                    </p>
                  </td>
                </tr>
              ) : (
                rows.map((r) => (
                  <tr
                    key={r.id}
                    className="hover:bg-[#f9fafb] transition-colors"
                  >
                    <td className="py-3 px-4">
                      <div className="font-mono-data font-medium text-[#101828]">{r.awb}</div>
                      <div className="text-[11px] text-[#667085]">
                        {r.brand} · {r.addressCity}
                        {r.source === "eval" ? (
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px]">
                            eval
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="text-[#101828]">{r.customerName}</div>
                      <div className="font-mono-data text-[11px] text-[#667085]">
                        {r.customerPhoneMasked}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-[#344054]">
                      {REASON_LABELS[r.reasonCode] || r.reasonCode}
                      <div className="text-[11px] text-[#667085]">Attempt {r.attemptNo}</div>
                    </td>
                    <td className="py-3 px-3 text-[#344054]">
                      {LANG_LABELS[r.language] || r.language}
                    </td>
                    <td className="py-3 px-3 font-mono-data text-[#101828]">
                      ₹{r.codAmount}
                    </td>
                    <td className="py-3 px-3">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-medium ${
                          STATE_BADGE[r.state] || "bg-slate-50 text-slate-700 border-slate-200"
                        }`}
                      >
                        {r.humanTakeover && r.state !== "OPTED_OUT" ? "HUMAN" : r.state}
                      </span>
                    </td>
                    <td className="py-3 px-3 font-mono-data text-[11px] text-[#475467]">
                      {r.outcomeAction || "—"}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <Link
                        href={`/conversations/${r.id}`}
                        className="inline-flex items-center gap-1 text-xs font-medium text-[#1e3a5f] hover:underline"
                      >
                        Open
                        <ArrowRight className="w-3 h-3" />
                      </Link>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </AppShell>
  );
}

function MetricCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="bg-white border border-[#e4e7ec] rounded-md px-3.5 py-3">
      <div className="text-[11px] font-medium text-[#667085]">{label}</div>
      <div className="text-xl font-semibold text-[#101828] mt-1 tabular-nums">{value}</div>
      {sub ? <div className="text-[11px] text-[#667085] mt-0.5">{sub}</div> : null}
    </div>
  );
}
