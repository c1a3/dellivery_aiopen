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

export interface LlmTurnMessage {
  role: "customer" | "agent";
  text: string;
}

// Conservative production list-price estimates (USD per 1M tokens) converted to INR @ ₹85/USD.
// Free tiers cost ₹0 during prototyping; we still report estimated production unit cost for Ritu's <₹10 budget check.
const USD_TO_INR = 85;
const COST_RATES_USD_PER_M = {
  gemini: { input: 0.15, output: 0.6 },
  groq: { input: 0.59, output: 0.79 },
};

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

async function callGemini(
  systemPrompt: string,
  userPrompt: string,
  apiKey: string,
  model: string
): Promise<LlmCallResult> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Gemini HTTP ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    const parsed = AgentLlmOutputSchema.parse(extractJsonObject(text));
    const inputTokens = data.usageMetadata?.promptTokenCount ?? 300;
    const outputTokens = data.usageMetadata?.candidatesTokenCount ?? 90;

    return {
      output: parsed,
      provider: "gemini",
      model,
      inputTokens,
      outputTokens,
      estimatedCostInr: estimateCostInr("gemini", inputTokens, outputTokens),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function callGroq(
  systemPrompt: string,
  userPrompt: string,
  apiKey: string,
  model: string
): Promise<LlmCallResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Groq HTTP ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = data.choices?.[0]?.message?.content ?? "";
    const parsed = AgentLlmOutputSchema.parse(extractJsonObject(text));
    const inputTokens = data.usage?.prompt_tokens ?? 300;
    const outputTokens = data.usage?.completion_tokens ?? 90;

    return {
      output: parsed,
      provider: "groq",
      model,
      inputTokens,
      outputTokens,
      estimatedCostInr: estimateCostInr("groq", inputTokens, outputTokens),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function callStructuredLlm(params: {
  systemPrompt: string;
  userPrompt: string;
  fallbackLanguage: SupportedLanguage;
  preferredProvider?: "gemini" | "groq";
}): Promise<LlmCallResult> {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const groqKey = process.env.GROQ_API_KEY?.trim();

  // Live benchmark (2026-12-24): Groq qwen3.8-27b responded in ~138ms and gpt-oss-120b in ~276ms,
  // while gemini-3.5-flash-lite took ~3.3s and gemini-flash-latest spiked 503.
  // Defaulting to Groq primary -> Gemini fallback gives fast eval responses + cross-provider resilience.
  const groqCandidates = [
    ...new Set(
      [
        process.env.GROQ_MODEL?.trim(),
        "qwen/qwen3.8-27b",
        "openai/gpt-oss-120b",
        "openai/gpt-oss-20b",
      ].filter((m): m is string => Boolean(m))
    ),
  ];

  const geminiCandidates = [
    ...new Set(
      [
        process.env.GEMINI_MODEL?.trim(),
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
      ].filter((m): m is string => Boolean(m))
    ),
  ];

  const order: Array<"groq" | "gemini"> =
    params.preferredProvider === "gemini" ? ["gemini", "groq"] : ["groq", "gemini"];

  const errors: string[] = [];
  const maxPasses = 2;

  for (let pass = 1; pass <= maxPasses; pass++) {
    let sawTransient = false;

    for (const provider of order) {
      if (provider === "groq" && groqKey) {
        for (const model of groqCandidates) {
          try {
            return await callGroq(params.systemPrompt, params.userPrompt, groqKey, model);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`pass${pass} groq:${model} -> ${msg}`);
            // Groq rate limits are org-wide; jump straight to Gemini instead of burning more 429s.
            if (/HTTP 429/.test(msg)) {
              sawTransient = true;
              break;
            }
            if (/HTTP 5\d\d|aborted|timeout/i.test(msg)) sawTransient = true;
          }
        }
      }
      if (provider === "gemini" && geminiKey) {
        for (const model of geminiCandidates) {
          try {
            return await callGemini(params.systemPrompt, params.userPrompt, geminiKey, model);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`pass${pass} gemini:${model} -> ${msg}`);
            if (/HTTP 429|HTTP 5\d\d|aborted|timeout/i.test(msg)) sawTransient = true;
          }
        }
      }
    }

    if (!sawTransient || pass === maxPasses) break;
    await new Promise((resolve) => setTimeout(resolve, 900));
  }

  return {
    output: {
      intent: "clarify",
      language: params.fallbackLanguage,
      reply:
        params.fallbackLanguage === "hi"
          ? "माफ़ कीजिए, मैं अभी आपकी मदद हमारी टीम को सौंप रहा हूँ।"
          : params.fallbackLanguage === "ta"
            ? "மன்னிக்கவும், இதை எங்கள் குழுவிடம் ஒப்படைக்கிறேன்."
            : "Sorry, I am handing this over to our operations team so someone can assist you right away.",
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
