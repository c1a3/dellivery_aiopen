import type { SupportedLanguage } from "./safety";

export interface BrandPolicy {
  brand: string;
  tone: "warm_concise" | "formal" | "friendly_casual";
  allowedActions: string[];
  languages: SupportedLanguage[];
  allowPrepaid: boolean;
  maxReattemptDays: number;
}

const DEFAULT_ACTIONS = ["reattempt", "address_update", "prepaid", "rto", "opt_out"];
const DEFAULT_LANGUAGES: SupportedLanguage[] = ["en", "hinglish", "hi", "ta"];

// Initial per-brand overrides (G2) for the 10 brands in Dellivery's pilot feed.
export const DEFAULT_BRAND_POLICIES: BrandPolicy[] = [
  {
    brand: "Wakefit",
    tone: "formal",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
  {
    brand: "Bewakoof",
    tone: "friendly_casual",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
  {
    brand: "The Souled Store",
    tone: "friendly_casual",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
  {
    brand: "boAt",
    tone: "warm_concise",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
  {
    brand: "Lenskart Lite",
    tone: "formal",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
  {
    brand: "Plum",
    tone: "warm_concise",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
  {
    brand: "Mamaearth",
    tone: "warm_concise",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
  {
    brand: "Sugar Cosmetics",
    tone: "friendly_casual",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
  {
    brand: "Snitch",
    tone: "friendly_casual",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
  {
    brand: "Bombay Shaving Co",
    tone: "warm_concise",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  },
];

export function getDefaultBrandPolicy(brand: string): BrandPolicy {
  const found = DEFAULT_BRAND_POLICIES.find(
    (b) => b.brand.toLowerCase() === brand.trim().toLowerCase()
  );
  if (found) return found;
  return {
    brand,
    tone: "warm_concise",
    allowedActions: DEFAULT_ACTIONS,
    languages: DEFAULT_LANGUAGES,
    allowPrepaid: true,
    maxReattemptDays: 3,
  };
}

export function describeTone(tone: BrandPolicy["tone"]): string {
  if (tone === "formal") return "polite, respectful, concise, no slang";
  if (tone === "friendly_casual") return "warm, approachable, crisp (still professional)";
  return "warm, helpful, and concise";
}
