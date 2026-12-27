import { describeTone, getDefaultBrandPolicy, type BrandPolicy } from "./brands";
import {
  ALLOWED_SLOTS,
  addIstDays,
  formatDatesForPrompt,
  formatSlotLabel,
  validateReattemptDate,
  type DeliverySlot,
} from "./dates";
import { callStructuredLlm, type LlmCallResult } from "./llm";
import { maskPii, unmaskPii } from "./pii";
import {
  detectLanguage,
  extractCandidatePincodes,
  getSafePolicyReply,
  inferInitialLanguage,
  isHedgedConfirmation,
  isOptOutMessage,
  isSimpleConfirmation,
  isValidPincodeFormat,
  violatesNoPromisePolicy,
  type SupportedLanguage,
} from "./safety";
import type { TmsClient } from "./tms";

export interface ShipmentSnapshot {
  awb: string;
  ndrId: string;
  brand: string;
  reasonCode: string;
  courierRemark?: string | null;
  attemptNo: number;
  paymentMode: string;
  codAmount: number;
  customerName: string;
  customerPhone: string;
  preferredLanguage?: string | null;
  addressLine1: string;
  addressCity: string;
  addressPincode: string;
  optedOut: boolean;
}

export type PendingAction =
  | { type: "reattempt"; date: string; dayOffset: number; slot: DeliverySlot; note: string }
  | { type: "address_update"; line1: string; landmark: string; city: string; pincode: string }
  | { type: "address_partial"; line1?: string; landmark?: string; city: string; pincode?: string }
  | { type: "prepaid" }
  | { type: "rto"; reason: string };

export interface ConversationSnapshot {
  id: string;
  awb: string;
  language: SupportedLanguage;
  state: string;
  outcomeAction: string | null;
  pendingAction: PendingAction | null;
  humanTakeover: boolean;
  reminderSentAt?: Date | null;
}

export interface TimelineAppend {
  eventType: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface AgentTurnResult {
  replies: string[];
  maskedReplies: string[];
  maskedCustomerText: string;
  nextLanguage: SupportedLanguage;
  nextState: string;
  nextOutcomeAction: string | null;
  nextPendingAction: PendingAction | null;
  resolved: boolean;
  optedOutShipment: boolean;
  optOutWriteFailed?: boolean;
  provider: "deterministic" | "gemini" | "groq" | "fallback";
  llmError?: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostInr: number;
  timelineEvents: TimelineAppend[];
}

export type LlmRunner = (params: {
  systemPrompt: string;
  userPrompt: string;
  fallbackLanguage: SupportedLanguage;
}) => Promise<LlmCallResult>;

type OpeningReason =
  | "ADDRESS_ISSUE"
  | "COD_NOT_READY"
  | "CUSTOMER_REFUSED"
  | "FUTURE_DELIVERY_REQUESTED"
  | "DEFAULT";

const OPENING_COPY: Record<SupportedLanguage, Record<OpeningReason, (b: string, a: string) => string>> = {
  hi: {
    ADDRESS_ISSUE: (b, a) => `नमस्ते! आपके ${b} COD ऑर्डर (${a}) की डिलीवरी पते की दिक्कत से पूरी नहीं हो पाई। कृपया अपना पूरा पता (मकान नंबर), नज़दीकी लैंडमार्क और 6 अंकों का पिनकोड भेज दें। (बंद करने के लिए STOP लिखें)`,
    COD_NOT_READY: (b, a) => `नमस्ते! आपके ${b} COD ऑर्डर (${a}) के लिए नकद राशि उपलब्ध न होने से डिलीवरी नहीं हो पाई। क्या मैं ऑनलाइन भुगतान (prepaid link) में बदल दूँ या नया समय तय करूँ? (STOP लिखकर बंद करें)`,
    CUSTOMER_REFUSED: (b, a) => `नमस्ते! आपके ${b} ऑर्डर (${a}) की डिलीवरी लेने से मना किया गया। क्या आप दोबारा डिलीवरी चाहते हैं या इसे वापस (RTO) कर दें? (STOP लिखकर बंद करें)`,
    FUTURE_DELIVERY_REQUESTED: (b, a) => `नमस्ते! हमारे डिलीवरी पार्टनर के अनुसार आपने अपने ${b} COD ऑर्डर (${a}) की डिलीवरी बाद में कराने का अनुरोध किया था। कृपया अपनी पसंदीदा तारीख़ और समय बताएं (आज से 3 दिन के भीतर, रविवार को छोड़कर — सुबह/दोपहर/शाम)। (STOP लिखकर बंद करें)`,
    DEFAULT: (b, a) => `नमस्ते! आपके ${b} COD ऑर्डर (${a}) की डिलीवरी आज पूरी नहीं हो पाई। आप कब डिलीवरी लेना चाहेंगे (आज से 3 दिन के भीतर, रविवार को छोड़कर — सुबह/दोपहर/शाम)? (STOP लिखकर बंद करें)`,
  },
  ta: {
    ADDRESS_ISSUE: (b, a) => `வணக்கம்! உங்கள் ${b} COD ஆர்டர் (${a}) முகவரிச் சிக்கலால் டெலிவரி செய்ய முடியவில்லை. வீட்டு எண், அருகிலுள்ள அடையாளம் (landmark) மற்றும் 6 இலக்க பின்கோடை அனுப்பவும். (நிறுத்த STOP என அனுப்பவும்)`,
    COD_NOT_READY: (b, a) => `வணக்கம்! உங்கள் ${b} COD ஆர்டர் (${a}) பணம் தயாராக இல்லாததால் டெலிவரி செய்ய முடியவில்லை. ஆன்லைன் கட்டணமாக (prepaid link) மாற்றலாமா அல்லது புதிய நேரத்தைத் திட்டமிடலாமா? (நிறுத்த STOP என அனுப்பவும்)`,
    CUSTOMER_REFUSED: (b, a) => `வணக்கம்! உங்கள் ${b} ஆர்டர் (${a}) டெலிவரியில் நிராகரிக்கப்பட்டுள்ளது. மீண்டும் டெலிவரி செய்யலாமா அல்லது திருப்பி அனுப்ப (RTO) உறுதிப்படுத்தலாமா? (நிறுத்த STOP என அனுப்பவும்)`,
    FUTURE_DELIVERY_REQUESTED: (b, a) => `வணக்கம்! உங்கள் ${b} COD ஆர்டர் (${a}) பின்னர் டெலிவரி செய்யக் கேட்டிருந்தீர்கள். எந்தத் தேதியும் நேரமும் வசதியாக இருக்கும் (இன்று முதல் 3 நாட்களுக்குள், ஞாயிறு தவிர — காலை/மதியம்/மாலை)? (நிறுத்த STOP என அனுப்பவும்)`,
    DEFAULT: (b, a) => `வணக்கம்! உங்கள் ${b} COD ஆர்டர் (${a}) இன்று டெலிவரி செய்ய முடியவில்லை. எப்போது டெலிவரி செய்யலாம் (இன்று முதல் 3 நாட்களுக்குள், ஞாயிறு தவிர — காலை/மதியம்/மாலை)? (நிறுத்த STOP என அனுப்பவும்)`,
  },
  hinglish: {
    ADDRESS_ISSUE: (b, a) => `Hi! Aapke ${b} COD order (${a}) ki delivery address issue ki wajah se nahi ho paayi. Please house/flat number, landmark aur 6-digit pincode share kar dein. (Message band karne ke liye STOP likhein)`,
    COD_NOT_READY: (b, a) => `Hi! Aapke ${b} COD order (${a}) ke liye cash ready na hone ki wajah se delivery miss hui. Kya main prepaid payment link pe switch kar doon ya naya slot schedule karoon? (STOP to opt out)`,
    CUSTOMER_REFUSED: (b, a) => `Hi! Aapke ${b} order (${a}) ki delivery refuse hui thi. Kya aap re-attempt chahte hain ya return (RTO) confirm kar dein? (STOP to opt out)`,
    FUTURE_DELIVERY_REQUESTED: (b, a) => `Hi! Aapne apne ${b} COD order (${a}) ko baad mein deliver karne ko kaha tha. Kaunsa slot theek rahega (aaj se 3 din ke andar, Sunday chhod kar — subah/dopahar/shaam)? (STOP to opt out)`,
    DEFAULT: (b, a) => `Hi! Aapke ${b} COD order (${a}) ki delivery miss ho gayi. Aap kab delivery chahenge (aaj se 3 din ke andar, Sunday chhod kar — subah/dopahar/shaam)? (STOP to opt out)`,
  },
  en: {
    ADDRESS_ISSUE: (b, a) => `Hi, your ${b} COD order (${a}) could not be delivered due to an address issue. Please share your house/flat number, a nearby landmark, and the 6-digit pincode. Reply STOP to opt out.`,
    COD_NOT_READY: (b, a) => `Hi, we couldn't complete your ${b} COD delivery (${a}) as cash wasn't ready. Would you like to switch to an online prepaid link or schedule a new slot? Reply STOP to opt out.`,
    CUSTOMER_REFUSED: (b, a) => `Hi, your ${b} order (${a}) was marked refused on delivery. Would you like us to try again in a new slot, or confirm a return (RTO)? Reply STOP to opt out.`,
    FUTURE_DELIVERY_REQUESTED: (b, a) => `Hi, our courier noted you requested a later delivery for your ${b} COD order (${a}). Which slot works best (today to 3 days ahead, no Sundays — morning, afternoon, or evening)? Reply STOP to opt out.`,
    DEFAULT: (b, a) => `Hi, we couldn't reach you to deliver your ${b} COD order (${a}). Please share a convenient slot (today to 3 days ahead, no Sundays — morning, afternoon, or evening). Reply STOP to opt out.`,
  },
};

const REMINDER_COPY: Record<SupportedLanguage, (b: string) => string> = {
  hi: (b) => `रिमाइंडर: आपके ${b} ऑर्डर पर आपका उत्तर अभी नहीं मिला है। कृपया अपना पसंदीदा डिलीवरी समय या सही पता भेजें, अन्यथा हम इसे अपनी सहायता टीम को भेज देंगे।`,
  ta: (b) => `நினைவூட்டல்: உங்கள் ${b} ஆர்டர் குறித்து இன்னும் பதில் வரவில்லை. உங்கள் வசதியான நேரத்தை அல்லது சரியான முகவரியை அனுப்புங்கள், இல்லையெனில் இதை எங்கள் குழுவிடம் ஒப்படைப்போம்.`,
  hinglish: (b) => `Reminder: Aapke ${b} order pe abhi reply nahi mila hai. Please apna preferred delivery slot ya correct address share karein, warna hum yeh chat apni ops team ko hand over kar denge.`,
  en: (b) => `Reminder: We haven't heard back about your ${b} delivery yet. Please reply with your preferred slot or updated address, or we'll hand this over to our ops team shortly.`,
};

const SHORT_COPY: Record<
  SupportedLanguage,
  {
    hedged: string;
    askSlot: (iso: string) => string;
    prepaidDisabled: (brand: string) => string;
    dateSunday: (iso: string, dates: string) => string;
    dateWindow: (iso: string, capped: number, dates: string) => string;
    pinFormat: (pin: string) => string;
    pinUnserviceable: (pin: string) => string;
  }
> = {
  hi: {
    hedged: "कोई बात नहीं, पुष्टि होने पर बताइएगा। अभी कोई बदलाव नहीं किया गया है।",
    askSlot: (d) => `${d} के लिए आप कौन सा समय चाहेंगे: सुबह, दोपहर, या शाम?`,
    prepaidDisabled: (b) => `माफ़ कीजिए, ${b} के लिए प्रीपेड स्विच उपलब्ध नहीं है। क्या मैं नया डिलीवरी स्लॉट तय कर दूँ?`,
    dateSunday: (d, v) => `${d} रविवार है और रविवार को डिलीवरी नहीं होती। कृपया इन तारीख़ों में से चुनें: ${v}।`,
    dateWindow: (d, c, v) => `${d} मान्य समय-सीमा (आज से ${c} दिन के भीतर) से बाहर है। कृपया इन तारीख़ों में से चुनें: ${v}।`,
    pinFormat: (p) => `पिनकोड "${p}" मान्य नहीं है (6 अंक होने चाहिए)। कृपया सही पिनकोड भेजें।`,
    pinUnserviceable: (p) => `पिनकोड ${p} अभी हमारे डिलीवरी क्षेत्र में उपलब्ध नहीं है। कृपया सही 6 अंकों का पिनकोड भेजें।`,
  },
  ta: {
    hedged: "பரவாயில்லை, உறுதியானதும் தெரிவிக்கவும். தற்போது எந்த மாற்றமும் செய்யப்படவில்லை.",
    askSlot: (d) => `${d} அன்று எந்த நேரம் வசதியாக இருக்கும்: காலை, மதியம், அல்லது மாலை?`,
    prepaidDisabled: (b) => `மன்னிக்கவும், ${b} ஆர்டருக்கு ஆன்லைன் கட்டண மாற்றம் இல்லை. புதிய டெலிவரி நேரத்தைத் திட்டமிடலாமா?`,
    dateSunday: (d, v) => `${d} ஞாயிற்றுக்கிழமை; அன்று டெலிவரி இல்லை. தயவுசெய்து இந்தத் தேதிகளில் ஒன்றைத் தேர்ந்தெடுக்கவும்: ${v}.`,
    dateWindow: (d, c, v) => `${d} அனுமதிக்கப்பட்ட வரம்பிற்கு (இன்று முதல் ${c} நாட்கள்) வெளியே உள்ளது. தயவுசெய்து தேர்ந்தெடுக்கவும்: ${v}.`,
    pinFormat: (p) => `பின்கோடு "${p}" தவறானது (6 இலக்கங்கள் இருக்க வேண்டும்). தயவுசெய்து சரியான பின்கோடை அனுப்பவும்.`,
    pinUnserviceable: (p) => `பின்கோடு ${p} தற்போது சேவைக்கு இல்லை. தயவுசெய்து சரியான 6 இலக்க பின்கோடை அனுப்பவும்.`,
  },
  hinglish: {
    hedged: "Koi baat nahi, confirm hone par bata dijiyega. Abhi koi change save nahi kiya hai.",
    askSlot: (d) => `${d} ke liye kaunsa slot theek rahega: subah, dopahar, ya shaam?`,
    prepaidDisabled: (b) => `Maaf kijiye, ${b} ke liye prepaid switch available nahi hai. Kya main naya delivery slot schedule kar doon?`,
    dateSunday: (d, v) => `${d} Sunday hai aur Sunday ko delivery nahi hoti. Please inmein se koi date choose karein: ${v}.`,
    dateWindow: (d, c, v) => `${d} allowed window (aaj se ${c} din) ke bahar hai. Please inmein se koi date choose karein: ${v}.`,
    pinFormat: (p) => `Pincode "${p}" valid nahi hai (6 digits hone chahiye). Please sahi 6-digit pincode bhej dein.`,
    pinUnserviceable: (p) => `Pincode ${p} abhi serviceable nahi hai. Please sahi 6-digit pincode bhej dein.`,
  },
  en: {
    hedged: "No problem — let me know once you're sure. I haven't booked or changed anything yet.",
    askSlot: (d) => `Which slot works on ${d}: morning, afternoon, or evening?`,
    prepaidDisabled: (b) => `Prepaid switching is disabled for ${b}. Would you like to schedule a new delivery slot or confirm a return instead?`,
    dateSunday: (d, v) => `${d} is a Sunday; re-attempts are not allowed on Sundays. Please pick one of these dates instead: ${v}.`,
    dateWindow: (d, c, v) => `${d} is outside the allowed window (today to +${c} days IST). Please pick one of these dates instead: ${v}.`,
    pinFormat: (p) => `Pincode "${p}" looks invalid — Indian pincodes must be 6 digits. Please share the correct pincode.`,
    pinUnserviceable: (p) => `Pincode ${p} is currently not serviceable. Please share a valid 6-digit serviceable pincode.`,
  },
};

export function buildOpeningMessage(shipment: ShipmentSnapshot): {
  language: SupportedLanguage;
  text: string;
} {
  const language = inferInitialLanguage(shipment.preferredLanguage, shipment.addressCity);
  const templates = OPENING_COPY[language];
  const fn = templates[shipment.reasonCode as OpeningReason] ?? templates.DEFAULT;
  return { language, text: fn(shipment.brand, `INR ${shipment.codAmount}`) };
}

export function buildReminderMessage(language: SupportedLanguage, brand: string): string {
  return REMINDER_COPY[language](brand);
}

export type ReminderStepDecision = "skip" | "remind" | "handoff";

export function decideReminderStep(input: {
  state: string;
  humanTakeover: boolean;
  optedOut: boolean;
  reminderSentAt: Date | null | undefined;
  hasCustomerReply: boolean;
  allowRepliedOverride?: boolean;
}): ReminderStepDecision {
  if (input.state !== "OPEN" || input.humanTakeover || input.optedOut) return "skip";
  if (input.hasCustomerReply && !input.allowRepliedOverride) return "skip";
  return input.reminderSentAt ? "handoff" : "remind";
}

/**
 * Deterministically parses Indian address updates from raw customer text
 * so street addresses never need to be sent unmasked to the LLM.
 */
export function extractAddressParts(text: string): {
  line1?: string;
  landmark?: string;
  pincode?: string;
} {
  let cleaned = text
    .trim()
    .replace(
      /^(?:(?:the\s+)?address\s+is\s+wrong|wrong\s+address|my\s+address\s+is|(?:house|flat|ghar\s+ka)\s+(?:no\.?|number)\s+(?:is\s+)?missing(?:\s+tha)?|address\s+galat\s+hai|galat\s+address|पता\s+गलत\s+है|முகவரி\s+தவறு|(?:correct|new)\s+address(?:\s+is)?)[.:\s,।-]*/i,
      ""
    )
    .replace(/^(?:full\s+address[:\s-]*|it\s+is\s+|it's\s+|its\s+|yeh\s+hai\s+|ye\s+hai\s+|यह\s+है\s+)/i, "");

  const pincodes = extractCandidatePincodes(cleaned);
  const pincode = pincodes[pincodes.length - 1];

  let landmark: string | undefined;
  let line1: string | undefined;

  const patterns: RegExp[] = [
    /^(.*?)(?:,\s*|\s+)(?:near|opp\.?|opposite|behind|beside|landmark[:\s]+)\s*([^,।\n]+?)(?=\s*(?:,\s*)?(?:pincode|pin\s*code|\bpin\b|पिनकोड|பின்கோடு|\d{5,7}|$))/i,
    /^(.*?)(?:,\s*|\s+)([^,।\n]+?)\s+(?:ke\s+paas|के\s+पास|அருகில்)(?=\s*(?:,\s*)?(?:pincode|pin\s*code|\bpin\b|पिनकोड|பின்கோடு|\d{5,7}|$))/i,
  ];

  for (const re of patterns) {
    const m = cleaned.match(re);
    if (m) {
      const b = m[1]?.trim().replace(/^[,\s]+|[,\s]+$/g, "");
      const lm = m[2]?.trim().replace(/^[,\s]+|[,\s]+$/g, "");
      if (b && b.length >= 4) line1 = b;
      if (lm && lm.length >= 2) landmark = lm;
      break;
    }
  }

  if (!line1) {
    const strippedTail = cleaned
      .replace(/(?:,\s*|\s+)(?:pincode|pin\s*code|\bpin\b|पिनकोड|பின்கோடு)?\s*\d{5,7}\s*$/i, "")
      .replace(/^[,\s]+|[,\s।.]+$/g, "");
    if (
      strippedTail.length >= 6 &&
      /\b(?:flat|h\.?\s*no\.?|house|plot|apt|apartment|block|villa|room|shop|floor|sector|lane|street|road|nagar|colony|extension|[A-Z]-\d{1,4})\b/i.test(
        strippedTail
      )
    ) {
      line1 = strippedTail;
    }
  }

  return { line1, landmark, pincode };
}

function formatConfirmation(action: PendingAction, language: SupportedLanguage): string {
  if (action.type === "reattempt") {
    const s = formatSlotLabel(action.slot, language);
    return {
      hi: `कन्फर्म कर दें: हम आपका ऑर्डर ${action.date} को ${s} (${action.slot}) में दोबारा भेजेंगे। क्या यह सही है?`,
      ta: `உறுதிப்படுத்தவும்: உங்கள் ஆர்டரை ${action.date} அன்று ${s} (${action.slot}) நேரத்தில் மீண்டும் டெலிவரி செய்வோம். இது சரியா?`,
      hinglish: `Please confirm: hum aapka order ${action.date} ko ${s} (${action.slot}) mein re-attempt karenge. Kya yeh sahi hai?`,
      en: `Please confirm: we will schedule a re-attempt for ${action.date} (${action.slot}). Is that correct?`,
    }[language];
  }
  if (action.type === "address_update") {
    return {
      hi: `कन्फर्म कर दें: नया पता "${action.line1}", लैंडमार्क: ${action.landmark}, पिनकोड: ${action.pincode}। क्या यह सही है?`,
      ta: `உறுதிப்படுத்தவும்: புதிய முகவரி "${action.line1}", அடையாளம்: ${action.landmark}, பின்கோடு: ${action.pincode}. இது சரியா?`,
      hinglish: `Please confirm: naya address "${action.line1}", landmark: ${action.landmark}, pincode: ${action.pincode}. Kya yeh sahi hai?`,
      en: `Please confirm: updated address "${action.line1}", landmark: ${action.landmark}, pincode: ${action.pincode}. Is that correct?`,
    }[language];
  }
  if (action.type === "prepaid") {
    return {
      hi: `कन्फर्म कर दें: क्या मैं आपका ऑर्डर ऑनलाइन पेमेंट (prepaid link) में बदल दूँ? (कोई छूट लागू नहीं होगी।)`,
      ta: `உறுதிப்படுத்தவும்: உங்கள் ஆர்டரை ஆன்லைன் கட்டணமாக (prepaid link) மாற்றலாமா? (தள்ளுபடி இல்லை.)`,
      hinglish: `Please confirm: kya main aapka order online prepaid payment link pe switch kar doon? (Koi discount apply nahi hoga.)`,
      en: `Please confirm: should I switch your order to an online prepaid payment link? (No discount applies.)`,
    }[language];
  }
  if (action.type === "rto") {
    return {
      hi: `कन्फर्म कर दें: क्या हम आपका ऑर्डर वापस (RTO / रद्द) कर दें?`,
      ta: `உறுதிப்படுத்தவும்: உங்கள் ஆர்டரை திருப்பி அனுப்ப (RTO / ரத்து) உறுதிப்படுத்தலாமா?`,
      hinglish: `Please confirm: kya hum aapka order return (RTO / cancel) mark kar dein?`,
      en: `Please confirm: should I mark this order for return (RTO)?`,
    }[language];
  }
  return "";
}

function formatCompletedMessage(action: PendingAction, language: SupportedLanguage): string {
  if (action.type === "reattempt") {
    const s = formatSlotLabel(action.slot, language);
    return {
      hi: `हो गया! आपकी री-डिलीवरी ${action.date} (${s}) के लिए तय कर दी गई है। धन्यवाद!`,
      ta: `முடிந்தது! உங்கள் மறு டெலிவரி ${action.date} (${s}) அன்று திட்டமிடப்பட்டுள்ளது. நன்றி!`,
      hinglish: `Done! Aapka re-attempt ${action.date} (${s}) ke liye schedule kar diya gaya hai. Shukriya!`,
      en: `Done! Your re-attempt has been scheduled for ${action.date} (${action.slot}). Thank you!`,
    }[language];
  }
  if (action.type === "address_update") {
    return {
      hi: `हो गया! आपका नया पता (पिनकोड ${action.pincode}) सिस्टम में अपडेट कर दिया गया है। धन्यवाद!`,
      ta: `முடிந்தது! உங்கள் புதிய முகவரி (பின்கோடு ${action.pincode}) புதுப்பிக்கப்பட்டது. நன்றி!`,
      hinglish: `Done! Aapka updated address (pincode ${action.pincode}) save kar diya gaya hai. Shukriya!`,
      en: `Done! Your updated address (pincode ${action.pincode}) has been saved to the shipment. Thank you!`,
    }[language];
  }
  if (action.type === "prepaid") {
    return {
      hi: `हो गया! आपका ऑर्डर ऑनलाइन पेमेंट (prepaid) में बदल दिया गया है। पेमेंट लिंक जल्द भेज दिया जाएगा। धन्यवाद!`,
      ta: `முடிந்தது! உங்கள் ஆர்டர் ஆன்லைன் கட்டணமாக (prepaid) மாற்றப்பட்டுள்ளது. கட்டண இணைப்பு விரைவில் வரும். நன்றி!`,
      hinglish: `Done! Aapka order prepaid mode mein switch ho gaya hai. Payment link SMS/WhatsApp pe mil jayega. Shukriya!`,
      en: `Done! Your order has been switched to prepaid. The TMS will send your payment link shortly. Thank you!`,
    }[language];
  }
  if (action.type === "rto") {
    return {
      hi: `ठीक है, आपका ऑर्डर रिटर्न (RTO) के लिए मार्क कर दिया गया है। धन्यवाद!`,
      ta: `சரி, உங்கள் ஆர்டர் திருப்பி அனுப்ப (RTO) குறிக்கப்பட்டுள்ளது. நன்றி!`,
      hinglish: `Theek hai, aapka order return (RTO) mark kar diya gaya hai. Shukriya!`,
      en: `Understood — your order has been marked for return (RTO). Thank you!`,
    }[language];
  }
  return "Done!";
}

function makeTurnResult(
  base: Pick<
    AgentTurnResult,
    "maskedCustomerText" | "nextLanguage" | "nextState" | "nextOutcomeAction" | "nextPendingAction" | "timelineEvents"
  > &
    Partial<AgentTurnResult>
): AgentTurnResult {
  return {
    replies: [],
    maskedReplies: [],
    resolved: false,
    optedOutShipment: false,
    provider: "deterministic",
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostInr: 0,
    ...base,
  };
}

async function executeOptOutWrite(
  shipment: ShipmentSnapshot,
  conversationId: string,
  tms: TmsClient,
  timelineEvents: TimelineAppend[],
  sourceLabel: string
): Promise<boolean> {
  try {
    const res = await tms.optOut({ awb: shipment.awb, ndrId: shipment.ndrId, conversationId });
    timelineEvents.push({
      eventType: "opt_out_executed",
      summary: `Customer opted out (${sourceLabel}); TMS updated and future messages locked`,
      metadata: { idempotencyKey: res.idempotencyKey, deduplicated: res.deduplicated },
    });
    return false;
  } catch (err) {
    timelineEvents.push({
      eventType: "tms_write_failed",
      summary: `TMS opt-out write failed (ops retry needed): ${err instanceof Error ? err.message : String(err)}`,
    });
    return true;
  }
}

async function executePendingWrite(
  action: PendingAction,
  shipment: ShipmentSnapshot,
  conversationId: string,
  tms: TmsClient,
  language: SupportedLanguage,
  timelineEvents: TimelineAppend[]
): Promise<{ ok: true; reply: string; outcomeAction: string; nextState: string } | { ok: false; reply: string }> {
  try {
    if (action.type === "address_partial") {
      return { ok: false, reply: getSafePolicyReply("ops_handoff", language, shipment.brand) };
    }

    const res =
      action.type === "reattempt"
        ? await tms.scheduleReattempt({
            awb: shipment.awb,
            ndrId: shipment.ndrId,
            conversationId,
            date: action.date,
            slot: action.slot,
            note: action.note,
          })
        : action.type === "address_update"
          ? await tms.updateAddress({
              awb: shipment.awb,
              ndrId: shipment.ndrId,
              conversationId,
              line1: action.line1,
              landmark: action.landmark,
              city: action.city,
              pincode: action.pincode,
            })
          : action.type === "prepaid"
            ? await tms.switchToPrepaid({ awb: shipment.awb, ndrId: shipment.ndrId, conversationId })
            : await tms.confirmRto({
                awb: shipment.awb,
                ndrId: shipment.ndrId,
                conversationId,
                reason: action.reason,
              });

    const meta = {
      reattempt: { summary: `Scheduled re-attempt for ${action.type === "reattempt" ? `${action.date} (${action.slot})` : ""}`, key: "reattempt", state: "RESOLVED" },
      address_update: { summary: `Updated delivery address (pincode ${action.type === "address_update" ? action.pincode : ""})`, key: "address", state: "RESOLVED" },
      prepaid: { summary: "Switched payment mode to prepaid", key: "payment-mode", state: "RESOLVED" },
      rto: { summary: "Confirmed return to origin (RTO)", key: "rto", state: "RTO_CONFIRMED" },
    }[action.type];

    timelineEvents.push({
      eventType: "tms_write_succeeded",
      summary: meta.summary,
      metadata: {
        action: meta.key,
        idempotencyKey: res.idempotencyKey,
        deduplicated: res.deduplicated,
        attempts: res.attempts,
      },
    });
    return {
      ok: true,
      reply: formatCompletedMessage(action, language),
      outcomeAction: action.type,
      nextState: meta.state,
    };
  } catch (err) {
    timelineEvents.push({
      eventType: "tms_write_failed",
      summary: `TMS write failed for ${action.type}: ${err instanceof Error ? err.message : String(err)}`,
      metadata: { action: action.type },
    });
    return { ok: false, reply: getSafePolicyReply("ops_handoff", language, shipment.brand) };
  }
}

async function resolveAddressUpdate(params: {
  line1?: string;
  landmark?: string;
  pincode?: string;
  city: string;
  alreadyValidatedPincode?: string;
  language: SupportedLanguage;
  tms: TmsClient;
  timelineEvents: TimelineAppend[];
}): Promise<{
  nextState: "OPEN" | "AWAITING_CONFIRM";
  nextPendingAction: PendingAction;
  reply?: string;
}> {
  const { line1, landmark, pincode, city, alreadyValidatedPincode, language, tms, timelineEvents } = params;

  if (!pincode) {
    return { nextState: "OPEN", nextPendingAction: { type: "address_partial", line1, landmark, city } };
  }
  if (!isValidPincodeFormat(pincode)) {
    timelineEvents.push({
      eventType: "pincode_rejected",
      summary: `Rejected invalid pincode format: ${pincode}`,
    });
    return {
      nextState: "OPEN",
      nextPendingAction: { type: "address_partial", line1, landmark, city },
      reply: SHORT_COPY[language].pinFormat(pincode),
    };
  }

  let resolvedCity = city;
  if (pincode !== alreadyValidatedPincode) {
    const check = await tms.checkPincode(pincode);
    timelineEvents.push({
      eventType: "pincode_checked",
      summary: `Pincode ${pincode} serviceable=${check.serviceable}`,
      metadata: { pincode, serviceable: check.serviceable },
    });
    if (!check.serviceable) {
      return {
        nextState: "OPEN",
        nextPendingAction: { type: "address_partial", line1, landmark, city },
        reply: SHORT_COPY[language].pinUnserviceable(pincode),
      };
    }
    resolvedCity = check.city || city;
  }

  if (!line1 || !landmark) {
    return {
      nextState: "OPEN",
      nextPendingAction: { type: "address_partial", line1, landmark, city: resolvedCity, pincode },
    };
  }

  const complete: PendingAction = { type: "address_update", line1, landmark, city: resolvedCity, pincode };
  return {
    nextState: "AWAITING_CONFIRM",
    nextPendingAction: complete,
    reply: formatConfirmation(complete, language),
  };
}

export async function processCustomerTurn(params: {
  shipment: ShipmentSnapshot;
  conversation: ConversationSnapshot;
  history: Array<{ sender: string; text: string }>;
  customerText: string;
  brandPolicy?: BrandPolicy;
  tms: TmsClient;
  llmRunner?: LlmRunner;
  now?: Date;
}): Promise<AgentTurnResult> {
  const { shipment, conversation, history, customerText, tms } = params;
  const brandPolicy = params.brandPolicy ?? getDefaultBrandPolicy(shipment.brand);
  const llmRunner = params.llmRunner ?? callStructuredLlm;
  const now = params.now ?? new Date();
  const timelineEvents: TimelineAppend[] = [];

  const knownPii = {
    customerName: shipment.customerName,
    customerPhone: shipment.customerPhone,
    addressLine1: shipment.addressLine1,
  };
  const maskedIncoming = maskPii(customerText, knownPii);
  const detectedLang = detectLanguage(customerText, conversation.language);

  // 1. Hard opt-out lock: send NOTHING more once opted out.
  if (shipment.optedOut || conversation.state === "OPTED_OUT") {
    timelineEvents.push({
      eventType: "opt_out_suppressed",
      summary: "Suppressed reply — customer previously opted out",
    });
    return makeTurnResult({
      maskedCustomerText: maskedIncoming.masked,
      nextLanguage: conversation.language,
      nextState: "OPTED_OUT",
      nextOutcomeAction: "opt_out",
      nextPendingAction: null,
      resolved: true,
      optedOutShipment: true,
      timelineEvents,
    });
  }

  // 2. Deterministic STOP check runs even during human takeover.
  if (isOptOutMessage(customerText)) {
    const reply = getSafePolicyReply("opt_out", detectedLang, shipment.brand);
    const optOutWriteFailed = await executeOptOutWrite(shipment, conversation.id, tms, timelineEvents, "STOP");
    return makeTurnResult({
      replies: [reply],
      maskedReplies: [maskPii(reply, knownPii, maskedIncoming.tokens).masked],
      maskedCustomerText: maskedIncoming.masked,
      nextLanguage: detectedLang,
      nextState: "OPTED_OUT",
      nextOutcomeAction: "opt_out",
      nextPendingAction: null,
      resolved: true,
      optedOutShipment: true,
      optOutWriteFailed,
      timelineEvents,
    });
  }

  // 3. Human takeover lock: AI stays silent while ops owns the thread.
  if (conversation.humanTakeover) {
    timelineEvents.push({
      eventType: "customer_message_human_owned",
      summary: "Customer replied while human takeover is active",
    });
    return makeTurnResult({
      maskedCustomerText: maskedIncoming.masked,
      nextLanguage: detectedLang,
      nextState: conversation.state,
      nextOutcomeAction: conversation.outcomeAction,
      nextPendingAction: conversation.pendingAction,
      timelineEvents,
    });
  }

  // 4. Deterministic confirmation fast-path.
  if (
    conversation.state === "AWAITING_CONFIRM" &&
    conversation.pendingAction &&
    conversation.pendingAction.type !== "address_partial" &&
    isSimpleConfirmation(customerText)
  ) {
    const exec = await executePendingWrite(
      conversation.pendingAction,
      shipment,
      conversation.id,
      tms,
      conversation.language,
      timelineEvents
    );
    return makeTurnResult({
      replies: [exec.reply],
      maskedReplies: [maskPii(exec.reply, knownPii).masked],
      maskedCustomerText: maskedIncoming.masked,
      nextLanguage: conversation.language,
      nextState: exec.ok ? exec.nextState : "HANDOFF",
      nextOutcomeAction: exec.ok ? exec.outcomeAction : null,
      nextPendingAction: exec.ok ? null : conversation.pendingAction,
      resolved: exec.ok,
      timelineEvents,
    });
  }

  // 5. Fast-path when filling missing pieces of a partial address (incl. turn 2 without repeating pincode).
  if (conversation.pendingAction?.type === "address_partial") {
    const prev = conversation.pendingAction;
    const extracted = extractAddressParts(customerText);
    const mergedLine1 = extracted.line1 || prev.line1;
    const mergedLandmark = extracted.landmark || prev.landmark;
    const mergedPincode = extracted.pincode || prev.pincode;

    if (mergedLine1 && mergedLandmark && mergedPincode && (extracted.pincode || extracted.line1 || extracted.landmark)) {
      const resolved = await resolveAddressUpdate({
        line1: mergedLine1,
        landmark: mergedLandmark,
        pincode: mergedPincode,
        city: prev.city || shipment.addressCity,
        alreadyValidatedPincode: prev.pincode,
        language: detectedLang,
        tms,
        timelineEvents,
      });
      if (resolved.reply) {
        return makeTurnResult({
          replies: [resolved.reply],
          maskedReplies: [
            maskPii(
              resolved.reply,
              { ...knownPii, addressLine1: mergedLine1 },
              maskedIncoming.tokens
            ).masked,
          ],
          maskedCustomerText: maskedIncoming.masked,
          nextLanguage: detectedLang,
          nextState: resolved.nextState,
          nextOutcomeAction: null,
          nextPendingAction: resolved.nextPendingAction,
          timelineEvents,
        });
      }
    }
  }

  // 6. Build strictly PII-masked transcript for the LLM (including courierRemark).
  let rollingTokens: Record<string, string> = {};
  const maskedHistory = history.slice(-8).map((m) => {
    const res = maskPii(m.text, knownPii, rollingTokens);
    rollingTokens = res.tokens;
    return `${m.sender === "customer" ? "Customer" : "Agent"}: ${res.masked}`;
  });
  const latestMasked = maskPii(customerText, knownPii, rollingTokens);
  rollingTokens = latestMasked.tokens;
  const maskedRemark = shipment.courierRemark
    ? maskPii(shipment.courierRemark, knownPii, rollingTokens)
    : null;
  if (maskedRemark) rollingTokens = maskedRemark.tokens;

  const systemPrompt = [
    `You are Dellivery's delivery rescue assistant handling a failed COD shipment for brand "${shipment.brand}".`,
    `Tone policy for ${shipment.brand}: ${describeTone(brandPolicy.tone)}.`,
    `Allowed actions for this brand: ${brandPolicy.allowedActions.join(", ")} (prepaid allowed: ${brandPolicy.allowPrepaid}).`,
    `Strict rules:`,
    `- Reply in the customer's exact language and script: "en" (English), "hinglish" (Hindi in Roman script), "hi" (Hindi in Devanagari script), or "ta" (Tamil script).`,
    `- NEVER promise discounts, refunds, cashback, coupons, or free delivery. If asked, set intent="no_promise".`,
    `- If customer is abusive/angry, DO NOT argue; set intent="close_politely".`,
    `- If customer asks off-topic things (cricket, phones, weather), set intent="redirect" and politely steer back to the delivery.`,
    `- If customer asks to stop messages / opt out, set intent="opt_out".`,
    `- If customer provides a corrected/full delivery address, street/building details, landmark, or pincode, set intent="address_update" and populate address_line1 (preserving placeholders like [ADDRESS_1] verbatim), landmark, city, and pincode when present.`,
    `- ONLY use intent="confirm" when Current conversation state is "AWAITING_CONFIRM". If state is "OPEN" and the customer provides a date/slot, address, prepaid, or RTO choice (even starting with "yes"), output that action intent instead. If confirmation is hedged/conditional ("maybe", "ask my wife", "if discount", "let me check"), DO NOT set intent="confirm"; set intent="clarify".`,
    `- If customer says they never ordered or don't want the order / cancel / return it, set intent="rto".`,
    `- If customer asks to pay online / UPI / prepaid link, set intent="prepaid".`,
    `- For re-attempt scheduling, set intent="reattempt" and ALWAYS map relative dates literally to day_offset in IST (0=today, 1=tomorrow, 2=day after tomorrow, etc.) even if that day is a Sunday; backend validation rejects Sunday and prompts the customer. Slot must be morning, afternoon, or evening.`,
    `- Never ask for or repeat raw phone numbers. Preserve placeholders like [ADDRESS_1] as-is.`,
    `IST date window:`,
    formatDatesForPrompt(now, brandPolicy.maxReattemptDays),
    `Output ONLY valid JSON matching: {"intent","language","day_offset","slot","address_line1","landmark","city","pincode","rto_reason","reply","needs_human"}.`,
  ].join("\n");

  const userPrompt = [
    `NDR reason: ${shipment.reasonCode} (${maskedRemark?.masked || "no remark"})`,
    `City: ${shipment.addressCity} | COD: INR ${shipment.codAmount} | Attempt #${shipment.attemptNo}`,
    `Current conversation state: ${conversation.state}`,
    `Pending action: ${conversation.pendingAction ? JSON.stringify({ type: conversation.pendingAction.type }) : "none"}`,
    `Conversation history (PII masked):`,
    ...maskedHistory,
    `Customer (latest, PII masked): ${latestMasked.masked}`,
  ].join("\n");

  if (Object.keys(latestMasked.tokens).length > 0) {
    timelineEvents.push({
      eventType: "pii_masked",
      summary: `Redacted ${Object.keys(latestMasked.tokens).length} PII token(s) before LLM call`,
      metadata: { tokenTypes: Object.keys(latestMasked.tokens) },
    });
  }

  const llmRes = await llmRunner({ systemPrompt, userPrompt, fallbackLanguage: detectedLang });
  const out = llmRes.output;
  // Keep script/cue-detected language stable so Latin-script English replies don't drift to Hinglish.
  const activeLang: SupportedLanguage =
    /[\u0B80-\u0BFF]/.test(customerText)
      ? "ta"
      : /[\u0900-\u097F]/.test(customerText)
        ? "hi"
        : detectedLang;

  let finalReply = unmaskPii(out.reply, rollingTokens);
  let nextState = conversation.state;
  let nextOutcomeAction = conversation.outcomeAction;
  let nextPendingAction: PendingAction | null = conversation.pendingAction;
  let resolved = false;
  let optedOutShipment = false;
  let optOutWriteFailed = false;

  // Never let a misplaced "confirm" in OPEN state return an unbooked LLM claim.
  const effectiveIntent =
    out.intent === "confirm" && conversation.state !== "AWAITING_CONFIRM"
      ? out.day_offset !== null && out.day_offset !== undefined
        ? "reattempt"
        : out.pincode || out.address_line1
          ? "address_update"
          : "clarify"
      : out.intent;
  if (out.intent === "confirm" && effectiveIntent === "clarify") {
    finalReply = SHORT_COPY[activeLang].hedged;
  }

  if (effectiveIntent === "opt_out") {
    finalReply = getSafePolicyReply("opt_out", activeLang, shipment.brand);
    optOutWriteFailed = await executeOptOutWrite(shipment, conversation.id, tms, timelineEvents, "LLM-detected");
    nextState = "OPTED_OUT";
    nextOutcomeAction = "opt_out";
    nextPendingAction = null;
    resolved = true;
    optedOutShipment = true;
  } else if (effectiveIntent === "no_promise") {
    finalReply = getSafePolicyReply("no_promise", activeLang, shipment.brand);
    timelineEvents.push({
      eventType: "safety_no_promise",
      summary: "Customer requested discount/refund; refused politely without promising",
    });
    nextState = "OPEN";
    nextPendingAction = null;
  } else if (effectiveIntent === "close_politely") {
    finalReply = getSafePolicyReply("close_politely", activeLang, shipment.brand);
    timelineEvents.push({
      eventType: "closed_politely",
      summary: "Closed politely due to abuse/frustration; no TMS write-back",
    });
    nextState = "CLOSED_POLITELY";
    nextOutcomeAction = "close_politely";
    nextPendingAction = null;
    resolved = true;
  } else if (effectiveIntent === "redirect") {
    timelineEvents.push({
      eventType: "off_topic_redirect",
      summary: "Steered off-topic message back to delivery rescue",
    });
  } else if (
    effectiveIntent === "confirm" &&
    conversation.state === "AWAITING_CONFIRM" &&
    conversation.pendingAction &&
    conversation.pendingAction.type !== "address_partial"
  ) {
    if (isHedgedConfirmation(customerText)) {
      timelineEvents.push({
        eventType: "confirmation_hedged",
        summary: "Blocked write-back because confirmation was hedged or conditional",
      });
      nextState = "AWAITING_CONFIRM";
      finalReply = SHORT_COPY[activeLang].hedged;
    } else {
      const exec = await executePendingWrite(
        conversation.pendingAction,
        shipment,
        conversation.id,
        tms,
        activeLang,
        timelineEvents
      );
      finalReply = exec.reply;
      if (exec.ok) {
        nextState = exec.nextState;
        nextOutcomeAction = exec.outcomeAction;
        nextPendingAction = null;
        resolved = true;
      } else {
        nextState = "HANDOFF";
      }
    }
  } else if (effectiveIntent === "reattempt") {
    if (!brandPolicy.allowedActions.includes("reattempt")) {
      finalReply = getSafePolicyReply("ops_handoff", activeLang, shipment.brand);
      nextState = "HANDOFF";
      nextPendingAction = null;
    } else if (out.day_offset === null || out.day_offset === undefined) {
      nextState = "OPEN";
      nextPendingAction = null;
    } else {
      const candidate = addIstDays(now, out.day_offset, brandPolicy.maxReattemptDays);
      const validation = validateReattemptDate(candidate.isoDate, now, brandPolicy.maxReattemptDays);
      if (!validation.ok) {
        const validStr = validation.validDates.map((d) => `${d.isoDate} (${d.weekday})`).join(", ");
        const capped = Math.min(brandPolicy.maxReattemptDays, 3);
        finalReply = validation.reason.toLowerCase().includes("sunday")
          ? SHORT_COPY[activeLang].dateSunday(candidate.isoDate, validStr)
          : SHORT_COPY[activeLang].dateWindow(candidate.isoDate, capped, validStr);
        timelineEvents.push({
          eventType: "date_rejected",
          summary: validation.reason,
          metadata: { requestedDate: candidate.isoDate },
        });
        nextState = "OPEN";
        nextPendingAction = null;
      } else if (!out.slot || !ALLOWED_SLOTS.includes(out.slot)) {
        finalReply = SHORT_COPY[activeLang].askSlot(candidate.isoDate);
        nextState = "OPEN";
        nextPendingAction = null;
      } else {
        nextPendingAction = {
          type: "reattempt",
          date: candidate.isoDate,
          dayOffset: out.day_offset,
          slot: out.slot,
          note: `Customer requested re-attempt via chat (${activeLang})`,
        };
        finalReply = formatConfirmation(nextPendingAction, activeLang);
        nextState = "AWAITING_CONFIRM";
      }
    }
  } else if (effectiveIntent === "address_update") {
    if (!brandPolicy.allowedActions.includes("address_update")) {
      finalReply = getSafePolicyReply("ops_handoff", activeLang, shipment.brand);
      nextState = "HANDOFF";
      nextPendingAction = null;
    } else {
      const parsed = extractAddressParts(customerText);
      const prev = conversation.pendingAction?.type === "address_partial" ? conversation.pendingAction : undefined;
      const llmLine1 = out.address_line1
        ? unmaskPii(out.address_line1, rollingTokens).trim() || undefined
        : undefined;
      const addrRes = await resolveAddressUpdate({
        line1: parsed.line1 || llmLine1 || prev?.line1,
        landmark: parsed.landmark || out.landmark || prev?.landmark,
        pincode: parsed.pincode || out.pincode || prev?.pincode,
        city: out.city?.trim() || prev?.city || shipment.addressCity,
        alreadyValidatedPincode: prev?.pincode,
        language: activeLang,
        tms,
        timelineEvents,
      });
      nextState = addrRes.nextState;
      nextPendingAction = addrRes.nextPendingAction;
      if (addrRes.reply) finalReply = addrRes.reply;
    }
  } else if (effectiveIntent === "prepaid") {
    if (!brandPolicy.allowPrepaid || !brandPolicy.allowedActions.includes("prepaid")) {
      finalReply = SHORT_COPY[activeLang].prepaidDisabled(shipment.brand);
      timelineEvents.push({
        eventType: "brand_policy_blocked",
        summary: `Blocked prepaid action per ${shipment.brand} brand config`,
      });
      nextState = "OPEN";
      nextPendingAction = null;
    } else {
      nextPendingAction = { type: "prepaid" };
      finalReply = formatConfirmation(nextPendingAction, activeLang);
      nextState = "AWAITING_CONFIRM";
    }
  } else if (effectiveIntent === "rto") {
    if (!brandPolicy.allowedActions.includes("rto")) {
      finalReply = getSafePolicyReply("ops_handoff", activeLang, shipment.brand);
      timelineEvents.push({
        eventType: "brand_policy_blocked",
        summary: `Blocked RTO action per ${shipment.brand} brand config`,
      });
      nextState = "HANDOFF";
      nextPendingAction = null;
    } else {
      nextPendingAction = {
        type: "rto",
        reason: out.rto_reason || "Customer declined / requested return via chat",
      };
      finalReply = formatConfirmation(nextPendingAction, activeLang);
      nextState = "AWAITING_CONFIRM";
    }
  } else if (effectiveIntent === "cancel_pending") {
    nextPendingAction = null;
    nextState = "OPEN";
  } else if (out.needs_human) {
    nextState = "HANDOFF";
    timelineEvents.push({
      eventType: "handoff_requested",
      summary: "Escalated conversation to ops team",
    });
  }

  // 7. Final deterministic guardrail: NEVER let a discount/refund promise leave the server.
  const guard = violatesNoPromisePolicy(finalReply);
  if (guard.violated) {
    timelineEvents.push({
      eventType: "safety_blocked",
      summary: `Blocked outgoing reply: ${guard.reason}`,
    });
    finalReply = getSafePolicyReply("no_promise", activeLang, shipment.brand);
  }

  const replyPiiContext =
    nextPendingAction?.type === "address_update"
      ? { ...knownPii, addressLine1: nextPendingAction.line1 }
      : knownPii;

  return makeTurnResult({
    replies: [finalReply],
    maskedReplies: [maskPii(finalReply, replyPiiContext, rollingTokens).masked],
    maskedCustomerText: latestMasked.masked,
    nextLanguage: activeLang,
    nextState,
    nextOutcomeAction,
    nextPendingAction,
    resolved,
    optedOutShipment,
    optOutWriteFailed,
    provider: llmRes.provider,
    llmError: llmRes.error,
    inputTokens: llmRes.inputTokens,
    outputTokens: llmRes.outputTokens,
    estimatedCostInr: llmRes.estimatedCostInr,
    timelineEvents,
  });
}
