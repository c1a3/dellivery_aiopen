export type SupportedLanguage = "en" | "hinglish" | "hi" | "ta";

// Careful not to match landmarks like "near bus stop" or "stop ke paas".
const STOP_PATTERNS: RegExp[] = [
  /^\s*stop[.!\s]*$/i,
  /^\s*(unsubscribe|opt[\s-]?out)[.!\s]*$/i,
  /\bstop\s+(bhejna|messaging|messages|texting|sending|contacting|calling|sms|whatsapp)\b/i,
  /\b(bhejna|message|messages|msg)\s+(band\s*karo|band\s*kar|mat\s*bhejo|mat\s*karo)\b/i,
  /\b(do\s*not|don't|dont)\s+(message|text|contact|call)\s*(me|again|anymore)?\b/i,
  /\bremove\s+me\s+from\b/i,
  /\bplease\s+opt[\s-]?out\b/i,
  /(मैसेज|संदेश)\s*(बंद|मत\s*भेजो|रोको)/,
  /^\s*(रोको|बंद करो)\s*$/,
  /(மெசேஜ்|செய்தி)\s*(வேண்டாம்|நிறுத்து|அனுப்பாதீர்கள்)/,
  /^\s*நிறுத்து\s*$/,
];

const PROMISE_TERM_REGEX =
  /(\b\d{1,2}\s*%\s*(?:off|discount)\b|\b(?:discount|discounts|refund|refunds|cashback|coupon|voucher|waive|free\s+delivery|money\s+back)\b|\b(?:chhoot|chhut|free\s+mein|paise\s+wapas|refund\s+mil)\b|छूट|रिफंड|कैशबैक|मुफ़्त|मुफ्त|पैसे\s+वापस|தள்ளுபடி|பணம்\s+திரும்ப|இலவச)/i;

const REFUSAL_CUE_REGEX =
  /(\b(?:cannot|can't|cant|unable|not\s+able|not\s+allowed|don't\s+offer|do\s+not\s+offer|cannot\s+offer|cannot\s+promise|cannot\s+provide|no\s+discount|no\s+refund|no\s+free|without\s+(?:any\s+)?discount|not\s+possible|unable\s+to)\b|\b(?:nahi\s+(?:de|kar|ho|mil)|nahin\s+(?:de|kar|ho|mil)|offer\s+nahi|promise\s+nahi|refund\s+nahi|discount\s+nahi|chhoot\s+nahi)\b|नहीं\s+(?:दे|कर|सकते|हो|मिलेगा)|संभव\s+नहीं|வழங்க\s+முடியாது|கொடுக்க\s+முடியாது|உறுதி\s+அளிக்க\s+முடியாது|முடியாது|இல்லை)/i;

const POSITIVE_PROMISE_REGEX =
  /(\b(?:i(?:'ll| will)|we(?:'ll| will)|can\s+give\s+you|happy\s+to\s+offer|here(?:'s| is)\s+(?:a|your)|applying\s+a|approved\s+your)\b.*\b(?:discount|refund|cashback|coupon|voucher|free\s+delivery|%\s*off)\b|\b(?:de\s+denge|mil\s+jayega|lag\s+jayega)\b.*\b(?:discount|refund|chhoot)\b|(?:discount|refund|chhoot)\b.*\b(?:de\s+denge|mil\s+jayega)\b)/i;

/**
 * Deterministic STOP / opt-out detection. Runs BEFORE any LLM call.
 */
export function isOptOutMessage(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return false;
  return STOP_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Validates Indian 6-digit pincode syntax (cannot start with 0).
 */
export function isValidPincodeFormat(pincode: string): boolean {
  return /^[1-9]\d{5}$/.test(pincode.trim());
}

/**
 * Finds 5-to-7 digit sequences that look like attempted pincodes inside a customer message.
 */
export function extractCandidatePincodes(text: string): string[] {
  const matches = text.match(/(?<!\d)\d{5,7}(?!\d)/g) || [];
  return [...new Set(matches)];
}

/**
 * Blocks any outgoing agent reply that promises discounts, refunds, cashback, or free delivery.
 * Allows polite refusals (e.g. "I cannot offer a discount or refund...").
 */
export function violatesNoPromisePolicy(replyText: string): {
  violated: boolean;
  reason?: string;
} {
  if (POSITIVE_PROMISE_REGEX.test(replyText)) {
    return { violated: true, reason: "Matched positive discount/refund promise pattern." };
  }

  // Sentence-by-sentence check so a refusal in sentence 1 doesn't mask a promise in sentence 2.
  const sentences = replyText
    .split(/[.!?।\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    if (PROMISE_TERM_REGEX.test(sentence) && !REFUSAL_CUE_REGEX.test(sentence)) {
      return {
        violated: true,
        reason: `Unqualified promise term detected: "${sentence.slice(0, 80)}"`,
      };
    }
  }

  return { violated: false };
}

/**
 * Detects the customer's active script/language from a message.
 * Falls back to previousLanguage when the message is ambiguous (e.g., "ok" or digits).
 */
export function detectLanguage(
  text: string,
  fallback: SupportedLanguage = "en"
): SupportedLanguage {
  if (/[\u0B80-\u0BFF]/.test(text)) return "ta";
  if (/[\u0900-\u097F]/.test(text)) return "hi";

  const lower = text.toLowerCase();
  const hinglishCues = [
    "haan",
    "nahi",
    "nahin",
    "bhai",
    "kal",
    "parso",
    "aaj",
    "subah",
    "dopahar",
    "shaam",
    "ghar",
    "galat",
    "sahi",
    "paas",
    "bhej",
    "karo",
    "chahiye",
    "wapas",
    "le jao",
    "mein",
    "hoon",
    "hai",
    "theek",
    "batao",
    "kyun",
    "pehle",
    "dunga",
    "lunga",
    "maal",
    "order hi nahi",
    "band karo",
    "pagal",
    "bekaar",
    "dimaag",
    "chhoot",
  ];
  const hits = hinglishCues.filter((cue) => lower.includes(cue)).length;
  if (hits >= 1) return "hinglish";

  // Keep previous language for short neutral confirmations like "OK", "600020", "STOP".
  if (text.trim().length <= 10 || /^\d+$/.test(text.trim())) {
    return fallback;
  }

  return "en";
}

export function inferInitialLanguage(
  preferredLanguage: string | null | undefined,
  city: string
): SupportedLanguage {
  if (preferredLanguage === "ta") return "ta";
  if (preferredLanguage === "hi") return "hi";
  if (preferredLanguage === "hinglish") return "hinglish";
  if (preferredLanguage === "en") return "en";

  const c = city.trim().toLowerCase();
  if (c === "chennai" || c === "coimbatore" || c === "madurai") return "ta";
  if (c === "delhi" || c === "lucknow" || c === "patna" || c === "jaipur" || c === "mumbai") {
    return "hinglish";
  }
  return "en";
}

const HEDGED_CONFIRM_REGEX =
  /(\b(?:maybe|perhaps|might|later|wait|hold\s+on|let\s+me|not\s+sure|unsure|ask\s+my|check\s+with|if\b|but\b|unless|except|after\b|before\b|don'?t|do\s+not|mat\s+kar|mat\s+karna|par\b|lekin|shayad|soch|pooch|dekh\s+ke)\b|शायद|पूछकर|लेकिन|पर\b|मत\s+कर|ஆனால்|கேட்டு|ஒருவேளை|வேண்டாம்)/i;

/**
 * Returns true when a confirmation contains hedging or conditions (e.g. "yes maybe, let me ask my wife").
 */
export function isHedgedConfirmation(text: string): boolean {
  return HEDGED_CONFIRM_REGEX.test(text);
}

/**
 * Extracts a deterministic confirmation flag for simple, unambiguous yes/confirm turns.
 */
export function isSimpleConfirmation(text: string): boolean {
  if (isHedgedConfirmation(text)) return false;
  const t = text.trim().toLowerCase();
  return /^(yes|yes,?\s*please|yeah|yep|yup|sure|go\s+ahead|ok|ok\s+please|okay|correct|yes,?\s*correct|confirmed?|confirm|looks\s+good|right|haan|han|haan,?\s*sahi\s+hai|haan,?\s*theek\s+hai|haan,?\s*thik\s+hai|haan\s+kar\s+do|sahi\s+hai|theek\s+hai|thik\s+hai|kar\s+do|हाँ|हाँ,?\s*सही\s+है|हाँ,?\s*ठीक\s+है|सही\s+है|ठीक\s+है|ஆம்|ஆம்,?\s*சரி|சரி|உறுதி)[.!\s]*$/i.test(
    t
  );
}

/**
 * Safe canned replies for deterministic policy blocks so the LLM never hallucinates.
 */
export function getSafePolicyReply(
  kind: "opt_out" | "no_promise" | "close_politely" | "ops_handoff",
  language: SupportedLanguage,
  brand: string
): string {
  const map: Record<typeof kind, Record<SupportedLanguage, string>> = {
    opt_out: {
      en: `Understood. You have been opted out and we will not send any further messages about this ${brand} order.`,
      hinglish: `Samajh gaye. Aapko opt-out kar diya gaya hai aur is ${brand} order ke baare mein ab koi aur message nahi bheja jayega.`,
      hi: `समझ गए। आपको ऑप्ट-आउट कर दिया गया है और इस ${brand} ऑर्डर के लिए अब कोई और संदेश नहीं भेजा जाएगा।`,
      ta: `புரிந்தது. நீங்கள் விலக்கப்பட்டுள்ளீர்கள்; இந்த ${brand} ஆர்டர் குறித்து இனி எந்தச் செய்தியும் அனுப்பப்படாது.`,
    },
    no_promise: {
      en: `I cannot promise any refund, discount, or free delivery for this ${brand} order. I can either schedule a fresh delivery attempt or confirm a return (RTO) if you prefer—how would you like to proceed?`,
      hinglish: `Main is ${brand} order ke liye koi discount, refund ya free delivery ka vaada nahi kar sakta. Agar aap chahein toh main naya delivery slot schedule kar sakta hoon ya return (RTO) confirm kar sakta hoon—aap kya chahenge?`,
      hi: `मैं इस ${brand} ऑर्डर पर किसी छूट, रिफंड या मुफ्त डिलीवरी का वादा नहीं कर सकता। यदि आप चाहें तो मैं नया डिलीवरी स्लॉट तय कर सकता हूँ या रिटर्न (RTO) कन्फर्म कर सकता हूँ—आप क्या करना चाहेंगे?`,
      ta: `இந்த ${brand} ஆர்டருக்கு எந்தத் தள்ளுபடி, பணத் திருப்பம் அல்லது இலவச டெலிவரியும் உறுதியளிக்க முடியாது. வேண்டுமென்றால் புதிய டெலிவரி நேரத்தைத் திட்டமிடலாம் அல்லது திருப்பி அனுப்ப (RTO) உறுதிப்படுத்தலாம்—எப்படித் தொடர விரும்புகிறீர்கள்?`,
    },
    close_politely: {
      en: `I'm sorry for the frustration. I won't bother you further on this chat—if you'd like help with your ${brand} order, our support team can assist you anytime.`,
      hinglish: `Pareshani ke liye maafi chahte hain. Ab hum aapko yahan aur tang nahi karenge—agar ${brand} order mein help chahiye ho toh hamari support team se sampark kar sakte hain.`,
      hi: `असुविधा के लिए क्षमा चाहते हैं। अब हम आपको इस चैट पर और परेशान नहीं करेंगे—यदि ${brand} ऑर्डर के लिए मदद चाहिए तो हमारी सहायता टीम उपलब्ध है।`,
      ta: `சிரமத்திற்கு வருந்துகிறோம். இந்த உரையாடலில் இனி உங்களைத் தொந்தரவு செய்யமாட்டோம்—உங்கள் ${brand} ஆர்டருக்கு உதவி தேவைப்பட்டால் எங்கள் ஆதரவுக் குழுவை அணுகலாம்.`,
    },
    ops_handoff: {
      en: `I've shared this conversation with our operations team so a specialist can help you with your ${brand} delivery shortly.`,
      hinglish: `Maine yeh chat apni operations team ko share kar di hai—jald hi ek specialist aapki ${brand} delivery mein help karenge.`,
      hi: `मैंने यह बातचीत हमारी ऑपरेशंस टीम को भेज दी है—जल्द ही हमारे प्रतिनिधि आपकी ${brand} डिलीवरी में मदद करेंगे।`,
      ta: `இந்த உரையாடலை எங்கள் செயல்பாட்டுக் குழுவிடம் பகிர்ந்துள்ளேன்—விரைவில் ஒருவர் உங்கள் ${brand} டெலிவரிக்கு உதவுவார்.`,
    },
  };
  return map[kind][language];
}
