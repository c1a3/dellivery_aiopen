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

const BRAND_TONES: Record<string, BrandPolicy["tone"]> = {
  Wakefit: "formal",
  Bewakoof: "friendly_casual",
  "The Souled Store": "friendly_casual",
  boAt: "warm_concise",
  "Lenskart Lite": "formal",
  Plum: "warm_concise",
  Mamaearth: "warm_concise",
  "Sugar Cosmetics": "friendly_casual",
  Snitch: "friendly_casual",
  "Bombay Shaving Co": "warm_concise",
};

function makePolicy(brand: string, tone: BrandPolicy["tone"]): BrandPolicy {
  return {
    brand,
    tone,
    allowedActions: [...DEFAULT_ACTIONS],
    languages: [...DEFAULT_LANGUAGES],
    allowPrepaid: true,
    maxReattemptDays: 3,
  };
}

export const DEFAULT_BRAND_POLICIES: BrandPolicy[] = Object.entries(BRAND_TONES).map(
  ([brand, tone]) => makePolicy(brand, tone)
);

export function getDefaultBrandPolicy(brand: string): BrandPolicy {
  const key = brand.trim().toLowerCase();
  return (
    DEFAULT_BRAND_POLICIES.find((b) => b.brand.toLowerCase() === key) ??
    makePolicy(brand, "warm_concise")
  );
}

export function describeTone(tone: BrandPolicy["tone"]): string {
  if (tone === "formal") return "polite, respectful, concise, no slang";
  if (tone === "friendly_casual") return "warm, approachable, crisp (still professional)";
  return "warm, helpful, and concise";
}
