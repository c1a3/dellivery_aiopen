import { z } from "zod";
import type { SupportedLanguage } from "./safety";

export const AgentLlmOutputSchema = z.object({
  intent: z.enum([
    "reattempt",
    "address_update",
    "prepaid",
    "rto",
    "confirm",
    "cancel_pending",
    "no_promise",
    "close_politely",
    "redirect",
    "opt_out",
    "clarify",
  ]),
  language: z.enum(["en", "hinglish", "hi", "ta"]),
  day_offset: z.number().int().nullable().optional(),
  slot: z.enum(["morning", "afternoon", "evening"]).nullable().optional(),
  address_line1: z.string().nullable().optional(),
  landmark: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  pincode: z.string().nullable().optional(),
  rto_reason: z.string().nullable().optional(),
  reply: z.string().min(1),
  needs_human: z.boolean().optional().default(false),
});

export type AgentLlmOutput = z.infer<typeof AgentLlmOutputSchema>;

export interface LlmCallResult {
  output: AgentLlmOutput;
  provider: "gemini" | "groq" | "fallback";
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostInr: number;
  error?: string;
}

// Conservative production list-price estimates (USD per 1M tokens) converted to INR @ ₹85/USD.
const USD_TO_INR = 85;
const COST_RATES_USD_PER_M = {
  gemini: { input: 0.15, output: 0.6 },
  groq: { input: 0.59, output: 0.79 },
};

class ProviderHttpError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(message: string, status: number, retryAfterMs: number | null) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function estimateCostInr(
  provider: "gemini" | "groq",
  inputTokens: number,
  outputTokens: number
): number {
  const rate = COST_RATES_USD_PER_M[provider];
  const usd = (inputTokens / 1_000_000) * rate.input + (outputTokens / 1_000_000) * rate.output;
  return Number((usd * USD_TO_INR).toFixed(6));
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error("No JSON object found in LLM output");
  }
  return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const sec = Number(headerVal.trim());
  if (Number.isFinite(sec) && sec >= 0) return Math.min(sec * 1000, 5_000);
  const dateMs = Date.parse(headerVal.trim());
  return Number.isNaN(dateMs) ? null : Math.min(Math.max(dateMs - Date.now(), 0), 5_000);
}

async function requestProvider(params: {
  provider: "groq" | "gemini";
  model: string;
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
}): Promise<LlmCallResult> {
  const { provider, model, apiKey, systemPrompt, userPrompt } = params;
  const isGemini = provider === "gemini";
  const url = isGemini
    ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`
    : "https://api.groq.com/openai/v1/chat/completions";

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (!isGemini) headers.Authorization = `Bearer ${apiKey}`;

  const body = isGemini
    ? {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.1, responseMimeType: "application/json" },
      }
    : {
        model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errBody = await res.text();
      const label = isGemini ? "Gemini" : "Groq";
      throw new ProviderHttpError(
        `${label} HTTP ${res.status}: ${errBody.slice(0, 200)}`,
        res.status,
        parseRetryAfterMs(res.headers.get("retry-after"))
      );
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const text = isGemini
      ? (data.candidates?.[0]?.content?.parts?.[0]?.text ?? "")
      : (data.choices?.[0]?.message?.content ?? "");
    const inputTokens = isGemini
      ? (data.usageMetadata?.promptTokenCount ?? 300)
      : (data.usage?.prompt_tokens ?? 300);
    const outputTokens = isGemini
      ? (data.usageMetadata?.candidatesTokenCount ?? 90)
      : (data.usage?.completion_tokens ?? 90);

    return {
      output: AgentLlmOutputSchema.parse(extractJsonObject(text)),
      provider,
      model,
      inputTokens,
      outputTokens,
      estimatedCostInr: estimateCostInr(provider, inputTokens, outputTokens),
    };
  } finally {
    clearTimeout(timer);
  }
}

const FALLBACK_REPLIES: Record<SupportedLanguage, string> = {
  en: "Sorry, I am handing this over to our operations team so someone can assist you right away.",
  hinglish: "Maaf kijiye, main yeh chat hamari operations team ko hand over kar raha hoon.",
  hi: "माफ़ कीजिए, मैं अभी आपकी मदद हमारी टीम को सौंप रहा हूँ।",
  ta: "மன்னிக்கவும், இதை எங்கள் குழுவிடம் ஒப்படைக்கிறேன்.",
};

export async function callStructuredLlm(params: {
  systemPrompt: string;
  userPrompt: string;
  fallbackLanguage: SupportedLanguage;
  preferredProvider?: "gemini" | "groq";
}): Promise<LlmCallResult> {
  const keys = {
    groq: process.env.GROQ_API_KEY?.trim(),
    gemini: process.env.GEMINI_API_KEY?.trim(),
  };

  const candidates: Record<"groq" | "gemini", string[]> = {
    groq: [
      ...new Set(
        [
          process.env.GROQ_MODEL?.trim(),
          "qwen/qwen3.8-27b",
          "openai/gpt-oss-120b",
          "openai/gpt-oss-20b",
        ].filter((m): m is string => Boolean(m))
      ),
    ],
    gemini: [
      ...new Set(
        [
          process.env.GEMINI_MODEL?.trim(),
          "gemini-3.5-flash-lite",
          "gemini-3.1-flash-lite",
        ].filter((m): m is string => Boolean(m))
      ),
    ],
  };

  const order: Array<"groq" | "gemini"> =
    params.preferredProvider === "gemini" ? ["gemini", "groq"] : ["groq", "gemini"];

  const errors: string[] = [];
  const rateLimitedProviders = new Set<"groq" | "gemini">();
  let nextRetryWaitMs = 900;

  for (let pass = 1; pass <= 2; pass++) {
    let sawTransient = false;

    for (const provider of order) {
      const apiKey = keys[provider];
      if (!apiKey || (pass > 1 && rateLimitedProviders.has(provider))) continue;

      for (const model of candidates[provider]) {
        try {
          return await requestProvider({
            provider,
            model,
            apiKey,
            systemPrompt: params.systemPrompt,
            userPrompt: params.userPrompt,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`pass${pass} ${provider}:${model} -> ${msg}`);

          if (err instanceof ProviderHttpError && err.status === 429) {
            sawTransient = true;
            if (err.retryAfterMs !== null) {
              nextRetryWaitMs = Math.max(nextRetryWaitMs, err.retryAfterMs);
            }
            if (provider === "groq") {
              rateLimitedProviders.add("groq");
              break;
            }
          } else if (/HTTP 5\d\d|aborted|timeout/i.test(msg)) {
            sawTransient = true;
          }
        }
      }
    }

    if (!sawTransient || pass === 2) break;
    await new Promise((resolve) => setTimeout(resolve, nextRetryWaitMs));
  }

  return {
    output: {
      intent: "clarify",
      language: params.fallbackLanguage,
      reply: FALLBACK_REPLIES[params.fallbackLanguage],
      needs_human: true,
    },
    provider: "fallback",
    model: "none",
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostInr: 0,
    error: errors.join(" | ") || "No LLM API keys configured",
  };
}
