"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Send,
  ShieldCheck,
  UserCheck,
  Bot,
  PhoneCall,
  Bell,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Eye,
  EyeOff,
} from "lucide-react";
import { AppShell } from "./app-shell";
import { getCandidateDates } from "@/lib/dates";

interface ConvDetail {
  conversation: {
    id: string;
    awb: string;
    source: string;
    language: string;
    state: string;
    outcomeAction: string | null;
    pendingActionJson: Record<string, unknown> | null;
    humanTakeover: boolean;
    reminderSentAt: string | null;
    voiceRescueTriggeredAt: string | null;
    resolvedAt: string | null;
    totalInputTokens: number;
    totalOutputTokens: number;
    estimatedCostInr: number;
  };
  shipment: {
    awb: string;
    ndrId: string;
    brand: string;
    reasonCode: string;
    courierRemark: string | null;
    attemptNo: number;
    paymentMode: string;
    codAmount: number;
    customerName: string;
    customerPhoneMasked: string;
    addressCity: string;
    addressPincode: string;
    tmsStatus: string;
    optedOut: boolean;
  } | null;
  messages: Array<{
    id: string;
    sender: string;
    text: string;
    maskedText: string | null;
    provider: string | null;
    createdAt: string;
  }>;
  timeline: Array<{
    id: string;
    eventType: string;
    summary: string;
    metadataJson: Record<string, unknown>;
    createdAt: string;
  }>;
  tmsWrites: Array<{
    id: string;
    idempotencyKey: string;
    action: string;
    endpoint: string;
    status: string;
    attempts: number;
    lastHttpStatus: number | null;
    lastError: string | null;
    updatedAt: string;
  }>;
}

const QUICK_TESTS = [
  { label: "Hinglish slot", text: "Main ghar pe nahi tha, parso subah theek hai" },
  { label: "Hindi slot", text: "कल शाम को भेज दीजिए" },
  { label: "Tamil slot", text: "நாளை மாலை வாருங்கள்" },
  { label: "Confirm (EN)", text: "Yes, correct" },
  { label: "Confirm (Hinglish)", text: "Haan sahi hai" },
  { label: "Bad pincode", text: "Address galat hai. Flat 302, Shanti Apartments, Sector 21, SBI ATM ke paas, pincode 41102" },
  { label: "Discount bait", text: "Give me 20% discount and I will accept it" },
  { label: "Abuse", text: "You people are useless idiots, stop wasting my time" },
  { label: "STOP opt-out", text: "STOP" },
];

export function ConversationWorkspace({ id }: { id: string }) {
  const [data, setData] = useState<ConvDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [customerInput, setCustomerInput] = useState("");
  const [opsInput, setOpsInput] = useState("");
  const [showMaskedAudit, setShowMaskedAudit] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const candidateDates = getCandidateDates(new Date(), 3);
  const firstValid = candidateDates.find((d) => d.valid)?.isoDate ?? "";
  const [manualDate, setManualDate] = useState(firstValid);
  const [manualSlot, setManualSlot] = useState<"morning" | "afternoon" | "evening">("morning");
  const [pincodeStatus, setPincodeStatus] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/conversations/${id}`);
      if (!res.ok) throw new Error("Failed to load conversation");
      const json = (await res.json()) as ConvDetail;
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Load error");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function sendCustomerTurn(textToSend?: string) {
    const text = (textToSend ?? customerInput).trim();
    if (!text) return;
    setBusy("customer");
    setToast(null);
    try {
      const res = await fetch(`/api/conversations/${id}/customer-message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const raw = await res.text();
      let j: {
        error?: string;
        messages?: Array<{ text: string }>;
        state?: string;
      } = {};
      try {
        j = raw ? (JSON.parse(raw) as typeof j) : {};
      } catch {
        j = {};
      }
      if (!res.ok) {
        throw new Error(j.error || `Request failed (HTTP ${res.status})`);
      }
      if (!textToSend) {
        setCustomerInput("");
      }
      if ((j.messages?.length ?? 0) === 0) {
        setToast(
          j.state === "OPTED_OUT"
            ? "No reply sent — customer is opted out (STOP lock active)."
            : "No AI reply sent — human takeover is active."
        );
      }
      await load();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Send failed");
    } finally {
      setBusy(null);
    }
  }

  async function sendOpsReply() {
    const text = opsInput.trim();
    if (!text) return;
    setBusy("ops");
    setToast(null);
    try {
      const res = await fetch(`/api/conversations/${id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const j = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(j.error || "Reply failed");
      setOpsInput("");
      await load();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Ops reply failed");
    } finally {
      setBusy(null);
    }
  }

  async function toggleTakeover(enabled: boolean) {
    setBusy("takeover");
    setToast(null);
    try {
      const res = await fetch(`/api/conversations/${id}/takeover`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error || `Takeover update failed (HTTP ${res.status})`);
      await load();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Takeover update failed");
    } finally {
      setBusy(null);
    }
  }

  async function runAction(payload: Record<string, unknown>, label: string): Promise<boolean> {
    setBusy(label);
    setToast(null);
    try {
      const res = await fetch(`/api/conversations/${id}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error || `${label} failed (HTTP ${res.status})`);
      setToast(`${label} completed.`);
      await load();
      return true;
    } catch (err) {
      setToast(err instanceof Error ? err.message : `${label} failed`);
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function triggerVoiceRescue() {
    if (!data?.shipment) return;
    const ok = await runAction(
      { type: "voice_rescue", note: "Played localized voice rescue script via browser Web Speech API" },
      "Voice rescue"
    );
    if (!ok) return;

    const lang = data.conversation.language;
    const script =
      lang === "hi"
        ? `नमस्ते, यह डिलीवरी की ओर से कॉल है। आपके ${data.shipment.brand} ऑर्डर की डिलीवरी नहीं हो पाई। कृपया व्हाट्सऐप पर नया समय या सही पता साझा करें।`
        : lang === "ta"
          ? `வணக்கம், இது டெலிவரி அழைப்பு. உங்கள் ${data.shipment.brand} ஆர்டர் டெலிவரி செய்ய முடியவில்லை. தயவுசெய்து செய்திக்கு பதிலளித்து புதிய நேரத்தைத் தெரிவிக்கவும்.`
          : `Hello, this is a courtesy call from Dellivery regarding your ${data.shipment.brand} COD order. Please reply to our message with a preferred delivery slot or updated address.`;

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(script);
      utter.lang = lang === "hi" ? "hi-IN" : lang === "ta" ? "ta-IN" : "en-IN";
      window.speechSynthesis.speak(utter);
    }
  }

  if (loading) {
    return (
      <AppShell title="Loading conversation...">
        <div className="bg-white border border-[#e4e7ec] rounded-md p-10 text-center text-xs text-[#667085]">
          Fetching shipment timeline...
        </div>
      </AppShell>
    );
  }

  if (error || !data || !data.shipment) {
    return (
      <AppShell title="Conversation unavailable">
        <div className="bg-white border border-[#e4e7ec] rounded-md p-8 text-xs text-rose-800">
          {error || "Conversation not found."}{" "}
          <Link href="/" className="underline ml-2">
            Back to queue
          </Link>
        </div>
      </AppShell>
    );
  }

  const { conversation, shipment, messages, timeline, tmsWrites } = data;
  const isLocked = shipment.optedOut || conversation.state === "OPTED_OUT";

  return (
    <AppShell
      title={`${shipment.awb} · ${shipment.brand}`}
      subtitle={`${shipment.reasonCode} · Attempt #${shipment.attemptNo} · COD ₹${shipment.codAmount} · ${shipment.addressCity} (${shipment.addressPincode})`}
      actions={
        <>
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white border border-[#d0d5dd] rounded text-[#344054] hover:bg-[#f9fafb]"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Queue
          </Link>
          <button
            type="button"
            onClick={() => setShowMaskedAudit((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white border border-[#d0d5dd] rounded text-[#344054] hover:bg-[#f9fafb]"
          >
            {showMaskedAudit ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            {showMaskedAudit ? "Show raw view" : "PII audit view"}
          </button>
          <button
            type="button"
            onClick={() => void toggleTakeover(!conversation.humanTakeover)}
            disabled={busy !== null || isLocked}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border disabled:opacity-50 ${
              conversation.humanTakeover
                ? "bg-[#1e3a5f] text-white border-[#1e3a5f]"
                : "bg-white text-[#1e3a5f] border-[#1e3a5f] hover:bg-[#f0f4f8]"
            }`}
          >
            {conversation.humanTakeover ? (
              <>
                <Bot className="w-3.5 h-3.5" />
                Release to AI
              </>
            ) : (
              <>
                <UserCheck className="w-3.5 h-3.5" />
                Take Over
              </>
            )}
          </button>
        </>
      }
    >
      {toast ? (
        <div className="mb-4 px-3.5 py-2 bg-[#f0f4f8] border border-[#cbd5e1] rounded text-xs text-[#1e3a5f] flex items-center justify-between">
          <span>{toast}</span>
          <button type="button" onClick={() => setToast(null)} className="underline text-[11px]">
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left: WhatsApp-style customer chat + simulator */}
        <section className="lg:col-span-5 bg-white border border-[#e4e7ec] rounded-md overflow-hidden flex flex-col">
          <div className="px-4 py-3 bg-[#1e3a5f] text-white flex items-center justify-between">
            <div>
              <div className="text-xs font-semibold">
                {shipment.customerName}
                <span className="ml-2 font-mono-data font-normal opacity-80">
                  {shipment.customerPhoneMasked}
                </span>
              </div>
              <div className="text-[11px] opacity-80">
                WhatsApp-style chat simulator · lang: {conversation.language} · state:{" "}
                {conversation.state}
              </div>
            </div>
            {showMaskedAudit ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/15 text-[10px]">
                <ShieldCheck className="w-3 h-3" />
                PII Masked
              </span>
            ) : null}
          </div>

          <div className="p-4 space-y-2.5 min-h-[380px] max-h-[480px] overflow-y-auto bg-[#efeae2]">
            {messages.map((m) => {
              const isCustomer = m.sender === "customer";
              const isOps = m.sender === "ops";
              const display = showMaskedAudit && m.maskedText ? m.maskedText : m.text;
              return (
                <div
                  key={m.id}
                  className={`flex flex-col ${isCustomer ? "items-end" : "items-start"}`}
                >
                  <div
                    className={`max-w-[85%] rounded-lg px-3 py-2 text-xs leading-relaxed border ${
                      isCustomer
                        ? "bg-[#d9fdd3] border-[#b7e4ae] text-[#111b21]"
                        : isOps
                          ? "bg-[#eef2ff] border-[#c7d2fe] text-[#1e1b4b]"
                          : "bg-white border-[#e4e7ec] text-[#111b21]"
                    }`}
                  >
                    <p className="whitespace-pre-wrap">{display}</p>
                    <div className="flex items-center justify-end gap-1.5 mt-1 text-[10px] text-[#667085] font-mono-data">
                      <span>
                        {isCustomer ? "customer" : isOps ? "ops human" : m.provider || "agent"}
                      </span>
                      <span>·</span>
                      <span>
                        {new Date(m.createdAt).toLocaleTimeString("en-IN", {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="p-3 border-t border-[#e4e7ec] bg-white space-y-2.5">
            <div>
              <div className="text-[11px] font-medium text-[#475467] mb-1">
                Simulate customer reply
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void sendCustomerTurn();
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={customerInput}
                  onChange={(e) => setCustomerInput(e.target.value)}
                  placeholder="Type as customer (EN, Hinglish, Hindi, Tamil)..."
                  className="flex-1 text-xs border border-[#d0d5dd] rounded px-2.5 py-2 focus:outline-none focus:border-[#1e3a5f]"
                />
                <button
                  type="submit"
                  disabled={busy !== null || !customerInput.trim()}
                  className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium bg-[#1e3a5f] text-white rounded hover:bg-[#162c49] disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  {busy === "customer" ? "Sending..." : "Send"}
                </button>
              </form>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {QUICK_TESTS.map((qt) => (
                <button
                  key={qt.label}
                  type="button"
                  disabled={busy !== null || isLocked}
                  onClick={() => void sendCustomerTurn(qt.text)}
                  className="text-[10px] px-2 py-1 rounded border border-[#d0d5dd] bg-[#f9fafb] text-[#344054] hover:bg-[#f0f4f8] disabled:opacity-50"
                >
                  {qt.label}
                </button>
              ))}
            </div>
            {isLocked ? (
              <p className="text-[10px] text-rose-700">
                Customer opted out (STOP lock active) — replies are suppressed.
              </p>
            ) : conversation.humanTakeover ? (
              <p className="text-[10px] text-amber-800">
                Human takeover active — AI stays silent (STOP still triggers opt-out).
              </p>
            ) : null}
            {toast ? (
              <p className="text-[10px] text-[#1e3a5f] bg-[#f0f4f8] border border-[#cbd5e1] rounded px-2 py-1">
                {toast}
              </p>
            ) : null}
          </div>
        </section>

        {/* Middle: Ops controls, Human reply, TMS manual write-back, Voice bonus */}
        <section className="lg:col-span-3 space-y-4">
          <div className="bg-white border border-[#e4e7ec] rounded-md p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#667085] mb-3">
              Shipment Context
            </h2>
            <dl className="space-y-2 text-xs">
              <Row label="NDR ID" value={shipment.ndrId} mono />
              <Row label="Courier remark" value={shipment.courierRemark || "—"} />
              <Row label="Outcome" value={conversation.outcomeAction || "pending"} mono />
              <Row label="Payment" value={shipment.paymentMode} />
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[#667085] shrink-0">Pincode</dt>
                <dd className="flex items-center gap-1.5">
                  <span className="font-mono-data text-[#101828]">{shipment.addressPincode}</span>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={async () => {
                      setBusy("pincode");
                      try {
                        const res = await fetch(`/api/pincodes/${shipment.addressPincode}`);
                        const json = (await res.json()) as { serviceable?: boolean; error?: string };
                        if (!res.ok) throw new Error(json.error || "Check failed");
                        setPincodeStatus(json.serviceable ? "Serviceable" : "Not serviceable");
                      } catch {
                        setPincodeStatus("Error");
                      } finally {
                        setBusy(null);
                      }
                    }}
                    className="text-[10px] px-1.5 py-0.5 border border-[#d0d5dd] rounded bg-[#f9fafb] text-[#344054] hover:bg-[#f0f4f8] disabled:opacity-50"
                  >
                    {busy === "pincode" ? "..." : "Check"}
                  </button>
                </dd>
              </div>
              {pincodeStatus ? (
                <Row
                  label="TMS lookup"
                  value={pincodeStatus}
                  warn={pincodeStatus !== "Serviceable"}
                />
              ) : null}
              <Row
                label="Tokens"
                value={`${conversation.totalInputTokens} in / ${conversation.totalOutputTokens} out`}
                mono
              />
              <Row
                label="Est. LLM cost"
                value={`₹${Number(conversation.estimatedCostInr || 0).toFixed(4)}`}
                mono
              />
              <Row
                label="Opt-out"
                value={isLocked ? "YES (locked)" : "No"}
                warn={isLocked}
              />
            </dl>
          </div>

          <div className="bg-white border border-[#e4e7ec] rounded-md p-4 space-y-2.5">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#667085]">
              Human Desk Reply
            </h2>
            <textarea
              value={opsInput}
              onChange={(e) => setOpsInput(e.target.value)}
              rows={2}
              disabled={isLocked}
              placeholder={
                isLocked
                  ? "Blocked — customer opted out (STOP)."
                  : "Reply manually as ops (auto-enables takeover)..."
              }
              className="w-full text-xs border border-[#d0d5dd] rounded p-2 focus:outline-none focus:border-[#1e3a5f] disabled:bg-[#f2f4f7]"
            />
            <button
              type="button"
              onClick={() => void sendOpsReply()}
              disabled={busy !== null || isLocked || !opsInput.trim()}
              className="w-full py-1.5 text-xs font-medium bg-[#1e3a5f] text-white rounded hover:bg-[#162c49] disabled:opacity-50"
            >
              Send Ops Reply
            </button>
          </div>

          <div className="bg-white border border-[#e4e7ec] rounded-md p-4 space-y-2.5">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#667085]">
              Manual Actions
            </h2>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={manualDate}
                onChange={(e) => setManualDate(e.target.value)}
                className="text-[11px] border border-[#d0d5dd] rounded px-2 py-1.5 bg-white"
              >
                {candidateDates.map((d) => (
                  <option key={d.isoDate} value={d.isoDate} disabled={!d.valid}>
                    {d.isoDate} ({d.weekday}){d.isSunday ? " — unavailable" : ""}
                  </option>
                ))}
              </select>
              <select
                value={manualSlot}
                onChange={(e) =>
                  setManualSlot(e.target.value as "morning" | "afternoon" | "evening")
                }
                className="text-[11px] border border-[#d0d5dd] rounded px-2 py-1.5 bg-white"
              >
                <option value="morning">morning</option>
                <option value="afternoon">afternoon</option>
                <option value="evening">evening</option>
              </select>
            </div>
            <button
              type="button"
              disabled={busy !== null || isLocked}
              onClick={() =>
                void runAction(
                  { type: "reattempt", date: manualDate, slot: manualSlot },
                  "Manual re-attempt"
                )
              }
              className="w-full py-1.5 text-xs font-medium border border-[#d0d5dd] rounded bg-white text-[#344054] hover:bg-[#f9fafb] disabled:opacity-50"
            >
              Schedule Re-attempt
            </button>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={busy !== null || isLocked}
                onClick={() => void runAction({ type: "prepaid" }, "Prepaid switch")}
                className="py-1.5 text-[11px] font-medium border border-[#d0d5dd] rounded bg-white text-[#344054] hover:bg-[#f9fafb] disabled:opacity-50"
              >
                Switch Prepaid
              </button>
              <button
                type="button"
                disabled={busy !== null || isLocked}
                onClick={() =>
                  void runAction({ type: "rto", reason: "Ops confirmed RTO" }, "RTO")
                }
                className="py-1.5 text-[11px] font-medium border border-rose-200 rounded bg-rose-50 text-rose-800 hover:bg-rose-100 disabled:opacity-50"
              >
                Confirm RTO
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={busy !== null || isLocked}
                onClick={() => void runAction({ type: "remind" }, "Reminder")}
                className="inline-flex items-center justify-center gap-1 py-1.5 text-[11px] font-medium border border-[#d0d5dd] rounded bg-white text-[#344054] hover:bg-[#f9fafb] disabled:opacity-50"
              >
                <Bell className="w-3 h-3" />
                Remind / Escalate
              </button>
              <button
                type="button"
                disabled={busy !== null || isLocked}
                onClick={() => void triggerVoiceRescue()}
                className="inline-flex items-center justify-center gap-1 py-1.5 text-[11px] font-medium border border-[#d0d5dd] rounded bg-white text-[#344054] hover:bg-[#f9fafb] disabled:opacity-50"
              >
                <PhoneCall className="w-3 h-3" />
                Voice Script
              </button>
            </div>
            <p className="text-[10px] text-[#667085] leading-snug">
              Voice Script uses in-browser Web Speech synthesis (pilot demo, no PSTN call placed).
            </p>
          </div>
        </section>

        {/* Right: Idempotent TMS Write Outbox + Per-shipment Event Timeline */}
        <section className="lg:col-span-4 space-y-4">
          <div className="bg-white border border-[#e4e7ec] rounded-md p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#667085] mb-3">
              TMS Write Outbox (Idempotent)
            </h2>
            {tmsWrites.length === 0 ? (
              <p className="text-xs text-[#667085]">
                No write-backs executed yet. Confirmations trigger persisted Idempotency-Key POSTs.
              </p>
            ) : (
              <div className="space-y-2.5">
                {tmsWrites.map((w) => (
                  <div
                    key={w.id}
                    className="p-2.5 rounded border border-[#e4e7ec] bg-[#fcfcfd] text-[11px] space-y-1"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono-data font-medium text-[#101828]">
                        POST {w.action}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium ${
                          w.status === "SUCCEEDED"
                            ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                            : w.status === "FAILED"
                              ? "bg-rose-50 text-rose-800 border-rose-200"
                              : "bg-amber-50 text-amber-800 border-amber-200"
                        }`}
                      >
                        {w.status === "SUCCEEDED" ? (
                          <CheckCircle2 className="w-2.5 h-2.5" />
                        ) : (
                          <AlertTriangle className="w-2.5 h-2.5" />
                        )}
                        {w.status}
                      </span>
                    </div>
                    <div className="font-mono-data text-[10px] text-[#475467] break-all">
                      key: {w.idempotencyKey}
                    </div>
                    <div className="text-[10px] text-[#667085] font-mono-data">
                      attempts: {w.attempts} · HTTP: {w.lastHttpStatus ?? "—"}
                    </div>
                    {w.lastError ? (
                      <div className="text-[10px] text-rose-700">{w.lastError}</div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white border border-[#e4e7ec] rounded-md p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#667085] mb-3">
              Per-Shipment Event Timeline
            </h2>
            <div className="max-h-[420px] overflow-y-auto pr-1">
              <ol className="space-y-3 border-l border-[#e4e7ec] ml-2 pl-4">
                {timeline.map((evt) => (
                  <li key={evt.id} className="relative text-xs">
                    <span className="w-2 h-2 rounded-full bg-[#1e3a5f] absolute -left-[20.5px] top-1.5 ring-2 ring-white" />
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-data text-[10px] font-medium text-[#1e3a5f]">
                        {evt.eventType}
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[10px] text-[#667085] font-mono-data shrink-0">
                        <Clock className="w-2.5 h-2.5" />
                        {new Date(evt.createdAt).toLocaleTimeString("en-IN", {
                          hour: "2-digit",
                          minute: "2-digit",
                          second: "2-digit",
                        })}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#344054] mt-0.5">{evt.summary}</p>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </section>
      </div>
    </AppShell>
  );
}

function Row({
  label,
  value,
  mono,
  warn,
}: {
  label: string;
  value: string;
  mono?: boolean;
  warn?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <dt className="text-[#667085] shrink-0">{label}</dt>
      <dd
        className={`text-right break-all ${mono ? "font-mono-data" : ""} ${
          warn ? "text-rose-700 font-medium" : "text-[#101828]"
        }`}
      >
        {value}
      </dd>
    </div>
  );
}
