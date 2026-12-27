export interface KnownPiiContext {
  customerName?: string;
  customerPhone?: string;
  addressLine1?: string;
}

export interface PiiMaskResult {
  masked: string;
  tokens: Record<string, string>;
}

const PHONE_REGEX =
  /(?<!\d)(?:\+91[\s-]?|0)?(?:[6-9]\d{2}[\s-]?\d{3}[\s-]?\d{4}|[6-9]\d{4}[\s-]?\d{5})(?!\d)/g;
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

// Matches common Indian street-address segments inside customer replies.
// Avoids \b on Devanagari/Tamil cues since JS \b only recognizes ASCII boundaries.
const INLINE_STREET_ADDRESS_REGEX =
  /\b((?:flat|h\.?\s*no\.?|house|plot|apt|apartment|block|villa|room|shop|floor|sector|[A-Z]-\d{1,4})[^,\n]*(?:,[^,\n]*){0,2}?)(?=\s*,\s*(?:(?:near|opp\.?|opposite|behind|beside|landmark\b)|[^,।\n]+\s+(?:ke\s+paas\b|के\s+पास|அருகில்)))/gi;

const INLINE_ADDRESS_NO_LANDMARK_REGEX =
  /\b((?:(?:flat|h\.?\s*no\.?|house|plot|apt|apartment|block|villa|room|shop|floor)\s+(?:no\.?\s*|#\s*)?(?:[A-Z]{0,2}-?)?\d[A-Za-z0-9/-]*|[A-Z]-\d{1,4})(?:[,\s]+[^।\n,0-9\s][^।\n,]*){0,3})(?=\s*(?:,\s*(?:pincode|pin\s*code|\bpin\b|पिनकोड|பின்கோடு|\d{5,7})|$))/gi;

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countPrefix(tokens: Record<string, string>, prefix: string): number {
  let max = 0;
  const re = new RegExp(`^\\[${prefix}_(\\d+)\\]$`);
  for (const key of Object.keys(tokens)) {
    const m = key.match(re);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

export function maskPhoneDisplay(phone: string): string {
  return phone.length >= 4
    ? `${"•".repeat(Math.max(phone.length - 4, 4))}${phone.slice(-4)}`
    : "••••";
}

/**
 * Replaces sensitive PII (phones, emails, known customer name, known & inline street addresses)
 * with opaque placeholders before any prompt hits a third-party LLM or server logs.
 */
export function maskPii(
  input: string,
  known: KnownPiiContext = {},
  existingTokens: Record<string, string> = {}
): PiiMaskResult {
  const tokens: Record<string, string> = { ...existingTokens };
  const reverse = new Map<string, string>();
  for (const [k, v] of Object.entries(tokens)) {
    reverse.set(v.toLowerCase(), k);
  }

  let masked = input;
  let phoneIdx = countPrefix(tokens, "PHONE");
  let emailIdx = countPrefix(tokens, "EMAIL");
  let addrIdx = countPrefix(tokens, "ADDRESS");
  let nameIdx = countPrefix(tokens, "NAME");

  const putToken = (prefix: string, raw: string, nextIndex: () => number): string => {
    const existing = reverse.get(raw.toLowerCase());
    if (existing) return existing;
    const key = `[${prefix}_${nextIndex()}]`;
    tokens[key] = raw;
    reverse.set(raw.toLowerCase(), key);
    return key;
  };

  if (known.customerPhone && known.customerPhone.trim().length >= 6) {
    const re = new RegExp(escapeRegex(known.customerPhone.trim()), "gi");
    masked = masked.replace(re, (m) => putToken("PHONE", m, () => ++phoneIdx));
  }
  if (known.addressLine1 && known.addressLine1.trim().length >= 5) {
    const re = new RegExp(escapeRegex(known.addressLine1.trim()), "gi");
    masked = masked.replace(re, (m) => putToken("ADDRESS", m, () => ++addrIdx));
  }
  if (known.customerName && known.customerName.trim().length >= 3) {
    const re = new RegExp(`\\b${escapeRegex(known.customerName.trim())}\\b`, "gi");
    masked = masked.replace(re, (m) => putToken("NAME", m, () => ++nameIdx));
  }

  masked = masked.replace(PHONE_REGEX, (m) => putToken("PHONE", m, () => ++phoneIdx));
  masked = masked.replace(EMAIL_REGEX, (m) => putToken("EMAIL", m, () => ++emailIdx));

  const maskAddr = (match: string, minLen: number) => {
    const clean = match.trim().replace(/,$/, "");
    if (clean.length < minLen || clean.includes("[ADDRESS_")) return match;
    return putToken("ADDRESS", clean, () => ++addrIdx);
  };
  masked = masked.replace(INLINE_STREET_ADDRESS_REGEX, (m) => maskAddr(m, 4));
  masked = masked.replace(INLINE_ADDRESS_NO_LANDMARK_REGEX, (m) => maskAddr(m, 5));

  return { masked, tokens };
}

export function unmaskPii(text: string, tokens: Record<string, string>): string {
  let out = text;
  for (const [token, raw] of Object.entries(tokens)) {
    out = out.split(token).join(raw);
  }
  return out;
}

export function redactForLog(value: unknown, known: KnownPiiContext = {}): unknown {
  if (typeof value === "string") return maskPii(value, known).masked;
  if (Array.isArray(value)) return value.map((item) => redactForLog(item, known));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (
        lower.includes("api_key") ||
        lower.includes("apikey") ||
        lower.includes("authorization") ||
        lower.includes("secret")
      ) {
        out[k] = "[REDACTED_SECRET]";
      } else if (lower.includes("phone")) {
        out[k] = "[REDACTED_PHONE]";
      } else if (lower === "line1" || lower === "addressline1" || lower === "address_line1") {
        out[k] = "[REDACTED_ADDRESS]";
      } else {
        out[k] = redactForLog(v, known);
      }
    }
    return out;
  }
  return value;
}
