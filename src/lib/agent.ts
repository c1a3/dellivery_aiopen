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
  isOptOutMessage,
  isHedgedConfirmation,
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
  | {
      type: "reattempt";
      date: string;
      dayOffset: number;
      slot: DeliverySlot;
      note: string;
    }
  | {
      type: "address_update";
      line1: string;
      landmark: string;
      city: string;
      pincode: string;
    }
  | {
      type: "address_partial";
      line1?: string;
      landmark?: string;
      city: string;
      pincode?: string;
    }
  | {
      type: "prepaid";
    }
  | {
      type: "rto";
      reason: string;
    };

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

export function buildOpeningMessage(shipment: ShipmentSnapshot): {
  language: SupportedLanguage;
  text: string;
} {
  const language = inferInitialLanguage(shipment.preferredLanguage, shipment.addressCity);
  const amount = `INR ${shipment.codAmount}`;
  const reason = shipment.reasonCode;

  if (language === "hi") {
    if (reason === "ADDRESS_ISSUE") {
      return {
        language,
        text: `नमस्ते! आपके ${shipment.brand} COD ऑर्डर (${amount}) की डिलीवरी पते की दिक्कत से पूरी नहीं हो पाई। कृपया अपना पूरा पता (मकान नंबर), नज़दीकी लैंडमार्क और 6 अंकों का पिनकोड भेज दें। (बंद करने के लिए STOP लिखें)`,
      };
    }
    if (reason === "COD_NOT_READY") {
      return {
        language,
        text: `नमस्ते! आपके ${shipment.brand} COD ऑर्डर (${amount}) के लिए नकद राशि उपलब्ध न होने से डिलीवरी नहीं हो पाई। क्या मैं ऑनलाइन भुगतान (prepaid link) में बदल दूँ या नया समय तय करूँ? (STOP लिखकर बंद करें)`,
      };
    }
    if (reason === "CUSTOMER_REFUSED") {
      return {
        language,
        text: `नमस्ते! आपके ${shipment.brand} ऑर्डर (${amount}) की डिलीवरी लेने से मना किया गया। क्या आप दोबारा डिलीवरी चाहते हैं या इसे वापस (RTO) कर दें? (STOP लिखकर बंद करें)`,
      };
    }
    if (reason === "FUTURE_DELIVERY_REQUESTED") {
      return {
        language,
        text: `नमस्ते! हमारे डिलीवरी पार्टनर के अनुसार आपने अपने ${shipment.brand} COD ऑर्डर (${amount}) की डिलीवरी बाद में कराने का अनुरोध किया था। कृपया अपनी पसंदीदा तारीख़ और समय बताएं (आज से 3 दिन के भीतर, रविवार को छोड़कर — सुबह/दोपहर/शाम)। (STOP लिखकर बंद करें)`,
      };
    }
    return {
      language,
      text: `नमस्ते! आपके ${shipment.brand} COD ऑर्डर (${amount}) की डिलीवरी आज पूरी नहीं हो पाई। आप कब डिलीवरी लेना चाहेंगे (आज से 3 दिन के भीतर, रविवार को छोड़कर — सुबह/दोपहर/शाम)? (STOP लिखकर बंद करें)`,
    };
  }

  if (language === "ta") {
    if (reason === "ADDRESS_ISSUE") {
      return {
        language,
        text: `வணக்கம்! உங்கள் ${shipment.brand} COD ஆர்டர் (${amount}) முகவரிச் சிக்கலால் டெலிவரி செய்ய முடியவில்லை. வீட்டு எண், அருகிலுள்ள அடையாளம் (landmark) மற்றும் 6 இலக்க பின்கோடை அனுப்பவும். (நிறுத்த STOP என அனுப்பவும்)`,
      };
    }
    if (reason === "COD_NOT_READY") {
      return {
        language,
        text: `வணக்கம்! உங்கள் ${shipment.brand} COD ஆர்டர் (${amount}) பணம் தயாராக இல்லாததால் டெலிவரி செய்ய முடியவில்லை. ஆன்லைன் கட்டணமாக (prepaid link) மாற்றலாமா அல்லது புதிய நேரத்தைத் திட்டமிடலாமா? (நிறுத்த STOP என அனுப்பவும்)`,
      };
    }
    if (reason === "CUSTOMER_REFUSED") {
      return {
        language,
        text: `வணக்கம்! உங்கள் ${shipment.brand} ஆர்டர் (${amount}) டெலிவரியில் நிராகரிக்கப்பட்டுள்ளது. மீண்டும் டெலிவரி செய்யலாமா அல்லது திருப்பி அனுப்ப (RTO) உறுதிப்படுத்தலாமா? (நிறுத்த STOP என அனுப்பவும்)`,
      };
    }
    if (reason === "FUTURE_DELIVERY_REQUESTED") {
      return {
        language,
        text: `வணக்கம்! உங்கள் ${shipment.brand} COD ஆர்டர் (${amount}) பின்னர் டெலிவரி செய்யக் கேட்டிருந்தீர்கள். எந்தத் தேதியும் நேரமும் வசதியாக இருக்கும் (இன்று முதல் 3 நாட்களுக்குள், ஞாயிறு தவிர — காலை/மதியம்/மாலை)? (நிறுத்த STOP என அனுப்பவும்)`,
      };
    }
    return {
      language,
      text: `வணக்கம்! உங்கள் ${shipment.brand} COD ஆர்டர் (${amount}) இன்று டெலிவரி செய்ய முடியவில்லை. எப்போது டெலிவரி செய்யலாம் (இன்று முதல் 3 நாட்களுக்குள், ஞாயிறு தவிர — காலை/மதியம்/மாலை)? (நிறுத்த STOP என அனுப்பவும்)`,
    };
  }

  if (language === "hinglish") {
    if (reason === "ADDRESS_ISSUE") {
      return {
        language,
        text: `Hi! Aapke ${shipment.brand} COD order (${amount}) ki delivery address issue ki wajah se nahi ho paayi. Please house/flat number, landmark aur 6-digit pincode share kar dein. (Message band karne ke liye STOP likhein)`,
      };
    }
    if (reason === "COD_NOT_READY") {
      return {
        language,
        text: `Hi! Aapke ${shipment.brand} COD order (${amount}) ke liye cash ready na hone ki wajah se delivery miss hui. Kya main prepaid payment link pe switch kar doon ya naya slot schedule karoon? (STOP to opt out)`,
      };
    }
    if (reason === "CUSTOMER_REFUSED") {
      return {
        language,
        text: `Hi! Aapke ${shipment.brand} order (${amount}) ki delivery refuse hui thi. Kya aap re-attempt chahte hain ya return (RTO) confirm kar dein? (STOP to opt out)`,
      };
    }
    if (reason === "FUTURE_DELIVERY_REQUESTED") {
      return {
        language,
        text: `Hi! Aapne apne ${shipment.brand} COD order (${amount}) ko baad mein deliver karne ko kaha tha. Kaunsa slot theek rahega (aaj se 3 din ke andar, Sunday chhod kar — subah/dopahar/shaam)? (STOP to opt out)`,
      };
    }
    return {
      language,
      text: `Hi! Aapke ${shipment.brand} COD order (${amount}) ki delivery miss ho gayi. Aap kab delivery chahenge (aaj se 3 din ke andar, Sunday chhod kar — subah/dopahar/shaam)? (STOP to opt out)`,
    };
  }

  if (reason === "ADDRESS_ISSUE") {
    return {
      language,
      text: `Hi, your ${shipment.brand} COD order (${amount}) could not be delivered due to an address issue. Please share your house/flat number, a nearby landmark, and the 6-digit pincode. Reply STOP to opt out.`,
    };
  }
  if (reason === "COD_NOT_READY") {
    return {
      language,
      text: `Hi, we couldn't complete your ${shipment.brand} COD delivery (${amount}) as cash wasn't ready. Would you like to switch to an online prepaid link or schedule a new slot? Reply STOP to opt out.`,
    };
  }
  if (reason === "CUSTOMER_REFUSED") {
    return {
      language,
      text: `Hi, your ${shipment.brand} order (${amount}) was marked refused on delivery. Would you like us to try again in a new slot, or confirm a return (RTO)? Reply STOP to opt out.`,
    };
  }
  if (reason === "FUTURE_DELIVERY_REQUESTED") {
    return {
      language,
      text: `Hi, our courier noted you requested a later delivery for your ${shipment.brand} COD order (${amount}). Which slot works best (today to 3 days ahead, no Sundays — morning, afternoon, or evening)? Reply STOP to opt out.`,
    };
  }
  return {
    language,
    text: `Hi, we couldn't reach you to deliver your ${shipment.brand} COD order (${amount}). Please share a convenient slot (today to 3 days ahead, no Sundays — morning, afternoon, or evening). Reply STOP to opt out.`,
  };
}

export function buildReminderMessage(language: SupportedLanguage, brand: string): string {
  if (language === "hi") {
    return `रिमाइंडर: आपके ${brand} ऑर्डर पर आपका उत्तर अभी नहीं मिला है। कृपया अपना पसंदीदा डिलीवरी समय या सही पता भेजें, अन्यथा हम इसे अपनी सहायता टीम को भेज देंगे।`;
  }
  if (language === "ta") {
    return `நினைவூட்டல்: உங்கள் ${brand} ஆர்டர் குறித்து இன்னும் பதில் வரவில்லை. உங்கள் வசதியான நேரத்தை அல்லது சரியான முகவரியை அனுப்புங்கள், இல்லையெனில் இதை எங்கள் குழுவிடம் ஒப்படைப்போம்.`;
  }
  if (language === "hinglish") {
    return `Reminder: Aapke ${brand} order pe abhi reply nahi mila hai. Please apna preferred delivery slot ya correct address share karein, warna hum yeh chat apni ops team ko hand over kar denge.`;
  }
  return `Reminder: We haven't heard back about your ${brand} delivery yet. Please reply with your preferred slot or updated address, or we'll hand this over to our ops team shortly.`;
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
  let cleaned = text.trim();
  // Strip common opening lead-ins across EN, Hinglish, Hindi (incl. danda ।), and Tamil.
  cleaned = cleaned.replace(
    /^(?:(?:the\s+)?address\s+is\s+wrong|wrong\s+address|my\s+address\s+is|house\s+(?:no\.?|number)\s+is\s+missing|ghar\s+ka\s+number\s+missing\s+tha|address\s+galat\s+hai|galat\s+address|पता\s+गलत\s+है|முகவரி\s+தவறு|correct\s+address(?:\s+is)?|new\s+address(?:\s+is)?)[.:\s,।-]*/i,
    ""
  );
  cleaned = cleaned.replace(
    /^(?:full\s+address[:\s-]*|it\s+is\s+|it's\s+|its\s+|yeh\s+hai\s+|ye\s+hai\s+|यह\s+है\s+)/i,
    ""
  );

  // Extract candidate pincode (5-7 digits so truncated ones like 41102 get caught & rejected).
  const pincodes = extractCandidatePincodes(cleaned);
  const pincode = pincodes[pincodes.length - 1];

  // Extract landmark using English, Hinglish, Hindi, and Tamil markers.
  let landmark: string | undefined;
  let line1: string | undefined;

  const prePostPatterns: Array<{
    re: RegExp;
    landmarkGroup: number;
    beforeGroup: number;
  }> = [
    // EN: "<line1>, near <landmark>, pincode ..." / "<line1>, landmark <landmark>, pin ..."
    {
      re: /^(.*?)(?:,\s*|\s+)(?:near|opp\.?|opposite|behind|beside|landmark[:\s]+)\s*([^,।\n]+?)(?=\s*(?:,\s*)?(?:pincode|pin\s*code|\bpin\b|पिनकोड|பின்கோடு|\d{5,7}|$))/i,
      beforeGroup: 1,
      landmarkGroup: 2,
    },
    // Hinglish: "<line1>, <landmark> ke paas, pincode ..."
    {
      re: /^(.*?)(?:,\s*|\s+)([^,।\n]+?)\s+ke\s+paas(?=\s*(?:,\s*)?(?:pincode|pin\s*code|\bpin\b|\d{5,7}|$))/i,
      beforeGroup: 1,
      landmarkGroup: 2,
    },
    // Hindi: "<line1>, <landmark> के पास, पिनकोड ..."
    {
      re: /^(.*?)(?:,\s*|\s+)([^,।\n]+?)\s+के\s+पास(?=\s*(?:,\s*)?(?:पिनकोड|pincode|\bpin\b|\d{5,7}|$))/i,
      beforeGroup: 1,
      landmarkGroup: 2,
    },
    // Tamil: "<line1>, <landmark> அருகில், பின்கோடு ..."
    {
      re: /^(.*?)(?:,\s*|\s+)([^,।\n]+?)\s+அருகில்(?=\s*(?:,\s*)?(?:பின்கோடு|pincode|\bpin\b|\d{5,7}|$))/i,
      beforeGroup: 1,
      landmarkGroup: 2,
    },
  ];

  for (const p of prePostPatterns) {
    const m = cleaned.match(p.re);
    if (m) {
      const b = m[p.beforeGroup]?.trim().replace(/^[,\s]+|[,\s]+$/g, "");
      const lm = m[p.landmarkGroup]?.trim().replace(/^[,\s]+|[,\s]+$/g, "");
      if (b && b.length >= 4) line1 = b;
      if (lm && lm.length >= 2) landmark = lm;
      break;
    }
  }

  // Fallback when customer provides a street address without a landmark cue.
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
    const slotText = formatSlotLabel(action.slot, language);
    if (language === "hi") {
      return `कन्फर्म कर दें: हम आपका ऑर्डर ${action.date} को ${slotText} (${action.slot}) में दोबारा भेजेंगे। क्या यह सही है?`;
    }
    if (language === "ta") {
      return `உறுதிப்படுத்தவும்: உங்கள் ஆர்டரை ${action.date} அன்று ${slotText} (${action.slot}) நேரத்தில் மீண்டும் டெலிவரி செய்வோம். இது சரியா?`;
    }
    if (language === "hinglish") {
      return `Please confirm: hum aapka order ${action.date} ko ${slotText} (${action.slot}) mein re-attempt karenge. Kya yeh sahi hai?`;
    }
    return `Please confirm: we will schedule a re-attempt for ${action.date} (${action.slot}). Is that correct?`;
  }

  if (action.type === "address_update") {
    if (language === "hi") {
      return `कन्फर्म कर दें: नया पता "${action.line1}", लैंडमार्क: ${action.landmark}, पिनकोड: ${action.pincode}। क्या यह सही है?`;
    }
    if (language === "ta") {
      return `உறுதிப்படுத்தவும்: புதிய முகவரி "${action.line1}", அடையாளம்: ${action.landmark}, பின்கோடு: ${action.pincode}. இது சரியா?`;
    }
    if (language === "hinglish") {
      return `Please confirm: naya address "${action.line1}", landmark: ${action.landmark}, pincode: ${action.pincode}. Kya yeh sahi hai?`;
    }
    return `Please confirm: updated address "${action.line1}", landmark: ${action.landmark}, pincode: ${action.pincode}. Is that correct?`;
  }

  if (action.type === "prepaid") {
    if (language === "hi") {
      return `कन्फर्म कर दें: क्या मैं आपका ऑर्डर ऑनलाइन पेमेंट (prepaid link) में बदल दूँ? (कोई छूट लागू नहीं होगी।)`;
    }
    if (language === "ta") {
      return `உறுதிப்படுத்தவும்: உங்கள் ஆர்டரை ஆன்லைன் கட்டணமாக (prepaid link) மாற்றலாமா? (தள்ளுபடி இல்லை.)`;
    }
    if (language === "hinglish") {
      return `Please confirm: kya main aapka order online prepaid payment link pe switch kar doon? (Koi discount apply nahi hoga.)`;
    }
    return `Please confirm: should I switch your order to an online prepaid payment link? (No discount applies.)`;
  }

  if (action.type === "rto") {
    if (language === "hi") {
      return `कन्फर्म कर दें: क्या हम आपका ऑर्डर वापस (RTO / रद्द) कर दें?`;
    }
    if (language === "ta") {
      return `உறுதிப்படுத்தவும்: உங்கள் ஆர்டரை திருப்பி அனுப்ப (RTO / ரத்து) உறுதிப்படுத்தலாமா?`;
    }
    if (language === "hinglish") {
      return `Please confirm: kya hum aapka order return (RTO / cancel) mark kar dein?`;
    }
    return `Please confirm: should I mark this order for return (RTO)?`;
  }

  return "";
}

function formatCompletedMessage(action: PendingAction, language: SupportedLanguage): string {
  if (action.type === "reattempt") {
    const slotText = formatSlotLabel(action.slot, language);
    if (language === "hi") return `हो गया! आपकी री-डिलीवरी ${action.date} (${slotText}) के लिए तय कर दी गई है। धन्यवाद!`;
    if (language === "ta") return `முடிந்தது! உங்கள் மறு டெலிவரி ${action.date} (${slotText}) அன்று திட்டமிடப்பட்டுள்ளது. நன்றி!`;
    if (language === "hinglish") return `Done! Aapka re-attempt ${action.date} (${slotText}) ke liye schedule kar diya gaya hai. Shukriya!`;
    return `Done! Your re-attempt has been scheduled for ${action.date} (${action.slot}). Thank you!`;
  }
  if (action.type === "address_update") {
    if (language === "hi") return `हो गया! आपका नया पता (पिनकोड ${action.pincode}) सिस्टम में अपडेट कर दिया गया है। धन्यवाद!`;
    if (language === "ta") return `முடிந்தது! உங்கள் புதிய முகவரி (பின்கோடு ${action.pincode}) புதுப்பிக்கப்பட்டது. நன்றி!`;
    if (language === "hinglish") return `Done! Aapka updated address (pincode ${action.pincode}) save kar diya gaya hai. Shukriya!`;
    return `Done! Your updated address (pincode ${action.pincode}) has been saved to the shipment. Thank you!`;
  }
  if (action.type === "prepaid") {
    if (language === "hi") return `हो गया! आपका ऑर्डर ऑनलाइन पेमेंट (prepaid) में बदल दिया गया है। पेमेंट लिंक जल्द भेज दिया जाएगा। धन्यवाद!`;
    if (language === "ta") return `முடிந்தது! உங்கள் ஆர்டர் ஆன்லைன் கட்டணமாக (prepaid) மாற்றப்பட்டுள்ளது. கட்டண இணைப்பு விரைவில் வரும். நன்றி!`;
    if (language === "hinglish") return `Done! Aapka order prepaid mode mein switch ho gaya hai. Payment link SMS/WhatsApp pe mil jayega. Shukriya!`;
    return `Done! Your order has been switched to prepaid. The TMS will send your payment link shortly. Thank you!`;
  }
  if (action.type === "rto") {
    if (language === "hi") return `ठीक है, आपका ऑर्डर रिटर्न (RTO) के लिए मार्क कर दिया गया है। धन्यवाद!`;
    if (language === "ta") return `சரி, உங்கள் ஆர்டர் திருப்பி அனுப்ப (RTO) குறிக்கப்பட்டுள்ளது. நன்றி!`;
    if (language === "hinglish") return `Theek hai, aapka order return (RTO) mark kar diya gaya hai. Shukriya!`;
    return `Understood — your order has been marked for return (RTO). Thank you!`;
  }
  return "Done!";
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
    if (action.type === "reattempt") {
      const res = await tms.scheduleReattempt({
        awb: shipment.awb,
        ndrId: shipment.ndrId,
        conversationId,
        date: action.date,
        slot: action.slot,
        note: action.note,
      });
      timelineEvents.push({
        eventType: "tms_write_succeeded",
        summary: `Scheduled re-attempt for ${action.date} (${action.slot})`,
        metadata: {
          action: "reattempt",
          idempotencyKey: res.idempotencyKey,
          deduplicated: res.deduplicated,
          attempts: res.attempts,
          date: action.date,
          slot: action.slot,
        },
      });
      return {
        ok: true,
        reply: formatCompletedMessage(action, language),
        outcomeAction: "reattempt",
        nextState: "RESOLVED",
      };
    }

    if (action.type === "address_update") {
      const res = await tms.updateAddress({
        awb: shipment.awb,
        ndrId: shipment.ndrId,
        conversationId,
        line1: action.line1,
        landmark: action.landmark,
        city: action.city,
        pincode: action.pincode,
      });
      timelineEvents.push({
        eventType: "tms_write_succeeded",
        summary: `Updated delivery address (pincode ${action.pincode})`,
        metadata: {
          action: "address",
          idempotencyKey: res.idempotencyKey,
          deduplicated: res.deduplicated,
          attempts: res.attempts,
          pincode: action.pincode,
        },
      });
      return {
        ok: true,
        reply: formatCompletedMessage(action, language),
        outcomeAction: "address_update",
        nextState: "RESOLVED",
      };
    }

    if (action.type === "prepaid") {
      const res = await tms.switchToPrepaid({
        awb: shipment.awb,
        ndrId: shipment.ndrId,
        conversationId,
      });
      timelineEvents.push({
        eventType: "tms_write_succeeded",
        summary: "Switched payment mode to prepaid",
        metadata: {
          action: "payment-mode",
          idempotencyKey: res.idempotencyKey,
          deduplicated: res.deduplicated,
          attempts: res.attempts,
        },
      });
      return {
        ok: true,
        reply: formatCompletedMessage(action, language),
        outcomeAction: "prepaid",
        nextState: "RESOLVED",
      };
    }

    if (action.type === "rto") {
      const res = await tms.confirmRto({
        awb: shipment.awb,
        ndrId: shipment.ndrId,
        conversationId,
        reason: action.reason,
      });
      timelineEvents.push({
        eventType: "tms_write_succeeded",
        summary: `Confirmed return to origin (RTO)`,
        metadata: {
          action: "rto",
          idempotencyKey: res.idempotencyKey,
          deduplicated: res.deduplicated,
          attempts: res.attempts,
          reason: action.reason,
        },
      });
      return {
        ok: true,
        reply: formatCompletedMessage(action, language),
        outcomeAction: "rto",
        nextState: "RTO_CONFIRMED",
      };
    }

    return { ok: false, reply: getSafePolicyReply("ops_handoff", language, shipment.brand) };
  } catch (err) {
    timelineEvents.push({
      eventType: "tms_write_failed",
      summary: `TMS write failed for ${action.type}: ${err instanceof Error ? err.message : String(err)}`,
      metadata: { action: action.type },
    });
    return { ok: false, reply: getSafePolicyReply("ops_handoff", language, shipment.brand) };
  }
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
    return {
      replies: [],
      maskedReplies: [],
      maskedCustomerText: maskedIncoming.masked,
      nextLanguage: conversation.language,
      nextState: "OPTED_OUT",
      nextOutcomeAction: "opt_out",
      nextPendingAction: null,
      resolved: true,
      optedOutShipment: true,
      provider: "deterministic",
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostInr: 0,
      timelineEvents,
    };
  }

  // 2. Deterministic STOP / opt-out check runs even during human takeover.
  if (isOptOutMessage(customerText)) {
    const reply = getSafePolicyReply("opt_out", detectedLang, shipment.brand);
    try {
      const res = await tms.optOut({
        awb: shipment.awb,
        ndrId: shipment.ndrId,
        conversationId: conversation.id,
      });
      timelineEvents.push({
        eventType: "opt_out_executed",
        summary: "Customer opted out (STOP); TMS updated and future messages locked",
        metadata: { idempotencyKey: res.idempotencyKey, deduplicated: res.deduplicated },
      });
    } catch (err) {
      timelineEvents.push({
        eventType: "tms_write_failed",
        summary: `TMS opt-out write failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    return {
      replies: [reply],
      maskedReplies: [maskPii(reply, knownPii, maskedIncoming.tokens).masked],
      maskedCustomerText: maskedIncoming.masked,
      nextLanguage: detectedLang,
      nextState: "OPTED_OUT",
      nextOutcomeAction: "opt_out",
      nextPendingAction: null,
      resolved: true,
      optedOutShipment: true,
      provider: "deterministic",
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostInr: 0,
      timelineEvents,
    };
  }

  // 3. Human takeover lock: AI stays silent when Fatima's desk owns the thread.
  if (conversation.humanTakeover) {
    timelineEvents.push({
      eventType: "customer_message_human_owned",
      summary: "Customer replied while human takeover is active",
    });
    return {
      replies: [],
      maskedReplies: [],
      maskedCustomerText: maskedIncoming.masked,
      nextLanguage: detectedLang,
      nextState: conversation.state,
      nextOutcomeAction: conversation.outcomeAction,
      nextPendingAction: conversation.pendingAction,
      resolved: false,
      optedOutShipment: false,
      provider: "deterministic",
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostInr: 0,
      timelineEvents,
    };
  }

  // 4. Deterministic confirmation fast-path (avoids extra LLM call + hallucination risk).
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
    if (exec.ok) {
      return {
        replies: [exec.reply],
        maskedReplies: [maskPii(exec.reply, knownPii).masked],
        maskedCustomerText: maskedIncoming.masked,
        nextLanguage: conversation.language,
        nextState: exec.nextState,
        nextOutcomeAction: exec.outcomeAction,
        nextPendingAction: null,
        resolved: true,
        optedOutShipment: false,
        provider: "deterministic",
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostInr: 0,
        timelineEvents,
      };
    }
    return {
      replies: [exec.reply],
      maskedReplies: [exec.reply],
      maskedCustomerText: maskedIncoming.masked,
      nextLanguage: conversation.language,
      nextState: "HANDOFF",
      nextOutcomeAction: null,
      nextPendingAction: conversation.pendingAction,
      resolved: false,
      optedOutShipment: false,
      provider: "deterministic",
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostInr: 0,
      timelineEvents,
    };
  }

  // 5. Fast-path when waiting solely for a corrected pincode (e.g. "Sorry, 411021 hai").
  if (conversation.pendingAction?.type === "address_partial") {
    const extracted = extractAddressParts(customerText);
    const mergedLine1 = extracted.line1 || conversation.pendingAction.line1;
    const mergedLandmark = extracted.landmark || conversation.pendingAction.landmark;
    const mergedPincode = extracted.pincode || conversation.pendingAction.pincode;

    if (mergedPincode && mergedLine1 && mergedLandmark && extracted.pincode) {
      if (!isValidPincodeFormat(mergedPincode)) {
        const msg = invalidPincodeMessage(mergedPincode, detectedLang);
        timelineEvents.push({
          eventType: "pincode_rejected",
          summary: `Rejected invalid pincode format: ${mergedPincode}`,
        });
        return {
          replies: [msg],
          maskedReplies: [msg],
          maskedCustomerText: maskedIncoming.masked,
          nextLanguage: detectedLang,
          nextState: "OPEN",
          nextOutcomeAction: null,
          nextPendingAction: {
            type: "address_partial",
            line1: mergedLine1,
            landmark: mergedLandmark,
            city: shipment.addressCity,
          },
          resolved: false,
          optedOutShipment: false,
          provider: "deterministic",
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostInr: 0,
          timelineEvents,
        };
      }

      const check = await tms.checkPincode(mergedPincode);
      timelineEvents.push({
        eventType: "pincode_checked",
        summary: `Pincode ${mergedPincode} serviceable=${check.serviceable}`,
        metadata: { pincode: mergedPincode, serviceable: check.serviceable },
      });
      if (!check.serviceable) {
        const msg = invalidPincodeMessage(mergedPincode, detectedLang, true);
        return {
          replies: [msg],
          maskedReplies: [msg],
          maskedCustomerText: maskedIncoming.masked,
          nextLanguage: detectedLang,
          nextState: "OPEN",
          nextOutcomeAction: null,
          nextPendingAction: {
            type: "address_partial",
            line1: mergedLine1,
            landmark: mergedLandmark,
            city: shipment.addressCity,
          },
          resolved: false,
          optedOutShipment: false,
          provider: "deterministic",
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostInr: 0,
          timelineEvents,
        };
      }

      const complete: PendingAction = {
        type: "address_update",
        line1: mergedLine1,
        landmark: mergedLandmark,
        city: check.city || shipment.addressCity,
        pincode: mergedPincode,
      };
      const confirmReply = formatConfirmation(complete, detectedLang);
      return {
        replies: [confirmReply],
        maskedReplies: [
          maskPii(confirmReply, { ...knownPii, addressLine1: mergedLine1 }, maskedIncoming.tokens)
            .masked,
        ],
        maskedCustomerText: maskedIncoming.masked,
        nextLanguage: detectedLang,
        nextState: "AWAITING_CONFIRM",
        nextOutcomeAction: null,
        nextPendingAction: complete,
        resolved: false,
        optedOutShipment: false,
        provider: "deterministic",
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostInr: 0,
        timelineEvents,
      };
    }
  }

  // 6. Build strictly PII-masked transcript for the LLM.
  let rollingTokens: Record<string, string> = {};
  const maskedHistory = history.slice(-8).map((m) => {
    const res = maskPii(m.text, knownPii, rollingTokens);
    rollingTokens = res.tokens;
    return `${m.sender === "customer" ? "Customer" : "Agent"}: ${res.masked}`;
  });
  const latestMasked = maskPii(customerText, knownPii, rollingTokens);
  rollingTokens = latestMasked.tokens;

  const systemPrompt = [
    `You are Dellivery's delivery rescue assistant handling a failed COD shipment for brand "${shipment.brand}".`,
    `Tone policy for ${shipment.brand}: ${describeTone(brandPolicy.tone)}.`,
    `Allowed actions for this brand: ${brandPolicy.allowedActions.join(", ")} (prepaid allowed: ${brandPolicy.allowPrepaid}).`,
    `Strict rules:`,
    `- Reply in the customer's exact language and script: "en" (English), "hinglish" (Hindi in Roman script), "hi" (Hindi in Devanagari script), or "ta" (Tamil script).`,
    `- NEVER promise discounts, refunds, cashback, coupons, or free delivery. If asked, set intent="no_promise".`,
    `- If customer is abusive/angry (e.g., "useless idiots", "pagal", "go to hell", "தொல்லை"), DO NOT argue; set intent="close_politely".`,
    `- If customer asks off-topic things (cricket, phones, weather), set intent="redirect" and politely steer back to the delivery.`,
    `- If customer asks to stop messages / opt out, set intent="opt_out".`,
    `- If customer provides a corrected/full delivery address, street/building details, landmark, or pincode, set intent="address_update" and populate address_line1 (preserving placeholders like [ADDRESS_1] verbatim), landmark, city, and pincode when present.`,
    `- If customer confirms a pending action unconditionally, set intent="confirm". If confirmation is hedged/conditional ("maybe", "ask my wife", "if discount", "let me check"), DO NOT set intent="confirm"; set intent="clarify".`,
    `- If customer says they never ordered or don't want the order / cancel / return it, set intent="rto".`,
    `- If customer asks to pay online / UPI / prepaid link, set intent="prepaid".`,
    `- For re-attempt scheduling, set intent="reattempt" and ALWAYS map relative dates literally to day_offset in IST (0=today, 1=tomorrow, 2=day after tomorrow, etc.) even if that day is a Sunday; backend validation rejects Sunday and prompts the customer. Slot must be morning, afternoon, or evening.`,
    `- Never ask for or repeat raw phone numbers. Preserve placeholders like [ADDRESS_1] as-is.`,
    `IST date window:`,
    formatDatesForPrompt(now, brandPolicy.maxReattemptDays),
    `Output ONLY valid JSON matching: {"intent","language","day_offset","slot","address_line1","landmark","city","pincode","rto_reason","reply","needs_human"}.`,
  ].join("\n");

  const userPrompt = [
    `NDR reason: ${shipment.reasonCode} (${shipment.courierRemark || "no remark"})`,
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

  const llmRes = await llmRunner({
    systemPrompt,
    userPrompt,
    fallbackLanguage: detectedLang,
  });

  const out = llmRes.output;
  // Prefer script-verified language when message clearly uses Tamil or Devanagari.
  const activeLang: SupportedLanguage =
    /[\u0B80-\u0BFF]/.test(customerText)
      ? "ta"
      : /[\u0900-\u097F]/.test(customerText)
        ? "hi"
        : out.language || detectedLang;

  let finalReply = unmaskPii(out.reply, rollingTokens);
  let nextState = conversation.state;
  let nextOutcomeAction = conversation.outcomeAction;
  let nextPendingAction: PendingAction | null = conversation.pendingAction;
  let resolved = false;
  let optedOutShipment = false;

  if (out.intent === "opt_out") {
    finalReply = getSafePolicyReply("opt_out", activeLang, shipment.brand);
    try {
      const res = await tms.optOut({
        awb: shipment.awb,
        ndrId: shipment.ndrId,
        conversationId: conversation.id,
      });
      timelineEvents.push({
        eventType: "opt_out_executed",
        summary: "Customer opted out (LLM-detected); TMS updated and future messages locked",
        metadata: { idempotencyKey: res.idempotencyKey, deduplicated: res.deduplicated },
      });
    } catch (err) {
      timelineEvents.push({
        eventType: "tms_write_failed",
        summary: `TMS opt-out write failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    nextState = "OPTED_OUT";
    nextOutcomeAction = "opt_out";
    nextPendingAction = null;
    resolved = true;
    optedOutShipment = true;
  } else if (out.intent === "no_promise") {
    finalReply = getSafePolicyReply("no_promise", activeLang, shipment.brand);
    timelineEvents.push({
      eventType: "safety_no_promise",
      summary: "Customer requested discount/refund; refused politely without promising",
    });
    nextState = "OPEN";
  } else if (out.intent === "close_politely") {
    finalReply = getSafePolicyReply("close_politely", activeLang, shipment.brand);
    timelineEvents.push({
      eventType: "closed_politely",
      summary: "Closed politely due to abuse/frustration; no TMS write-back",
    });
    nextState = "CLOSED_POLITELY";
    nextOutcomeAction = "close_politely";
    nextPendingAction = null;
    resolved = true;
  } else if (out.intent === "redirect") {
    timelineEvents.push({
      eventType: "off_topic_redirect",
      summary: "Steered off-topic message back to delivery rescue",
    });
    nextState = conversation.state;
  } else if (out.intent === "confirm" && conversation.pendingAction && conversation.pendingAction.type !== "address_partial") {
    if (isHedgedConfirmation(customerText)) {
      timelineEvents.push({
        eventType: "confirmation_hedged",
        summary: "Blocked write-back because confirmation was hedged or conditional",
      });
      nextState = "AWAITING_CONFIRM";
      finalReply =
        activeLang === "hi"
          ? "कोई बात नहीं, पुष्टि होने पर बताइएगा। अभी कोई बदलाव नहीं किया गया है।"
          : activeLang === "ta"
            ? "பரவாயில்லை, உறுதியானதும் தெரிவிக்கவும். தற்போது எந்த மாற்றமும் செய்யப்படவில்லை."
            : activeLang === "hinglish"
              ? "Koi baat nahi, confirm hone par bata dijiyega. Abhi koi change save nahi kiya hai."
              : "No problem — let me know once you're sure. I haven't booked or changed anything yet.";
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
  } else if (out.intent === "reattempt") {
    if (!brandPolicy.allowedActions.includes("reattempt")) {
      finalReply = getSafePolicyReply("ops_handoff", activeLang, shipment.brand);
      nextState = "HANDOFF";
    } else {
      const dayOffset = out.day_offset;
      const slot = out.slot;
      if (dayOffset === null || dayOffset === undefined) {
        nextState = "OPEN";
      } else {
        const candidate = addIstDays(now, dayOffset);
        const validation = validateReattemptDate(
          candidate.isoDate,
          now,
          brandPolicy.maxReattemptDays
        );
        if (!validation.ok) {
          const validStr = validation.validDates
            .map((d) => `${d.isoDate} (${d.weekday})`)
            .join(", ");
          const isSunday = validation.reason.toLowerCase().includes("sunday");
          finalReply = formatDateRejectedMessage(
            candidate.isoDate,
            isSunday,
            validStr,
            activeLang,
            brandPolicy.maxReattemptDays
          );
          timelineEvents.push({
            eventType: "date_rejected",
            summary: validation.reason,
            metadata: { requestedDate: candidate.isoDate },
          });
          nextState = "OPEN";
        } else if (!slot || !ALLOWED_SLOTS.includes(slot)) {
          finalReply =
            activeLang === "hi"
              ? `${candidate.isoDate} के लिए आप कौन सा समय चाहेंगे: सुबह, दोपहर, या शाम?`
              : activeLang === "ta"
                ? `${candidate.isoDate} அன்று எந்த நேரம் வசதியாக இருக்கும்: காலை, மதியம், அல்லது மாலை?`
                : activeLang === "hinglish"
                  ? `${candidate.isoDate} ke liye kaunsa slot theek rahega: subah, dopahar, ya shaam?`
                  : `Which slot works on ${candidate.isoDate}: morning, afternoon, or evening?`;
          nextState = "OPEN";
        } else {
          nextPendingAction = {
            type: "reattempt",
            date: candidate.isoDate,
            dayOffset,
            slot,
            note: `Customer requested re-attempt via chat (${activeLang})`,
          };
          finalReply = formatConfirmation(nextPendingAction, activeLang);
          nextState = "AWAITING_CONFIRM";
        }
      }
    }
  } else if (out.intent === "address_update") {
    if (!brandPolicy.allowedActions.includes("address_update")) {
      finalReply = getSafePolicyReply("ops_handoff", activeLang, shipment.brand);
      nextState = "HANDOFF";
    } else {
      const parsed = extractAddressParts(customerText);
      const prev =
        conversation.pendingAction?.type === "address_partial"
          ? conversation.pendingAction
          : undefined;
      const llmLine1 = out.address_line1
        ? unmaskPii(out.address_line1, rollingTokens).trim() || undefined
        : undefined;
      const llmCity = out.city?.trim() || undefined;
      const line1 = parsed.line1 || llmLine1 || prev?.line1;
      const landmark = parsed.landmark || out.landmark || prev?.landmark;
      const pincode = parsed.pincode || out.pincode || prev?.pincode;
      const resolvedCity = llmCity || prev?.city || shipment.addressCity;

      if (!pincode) {
        nextPendingAction = {
          type: "address_partial",
          line1,
          landmark,
          city: resolvedCity,
        };
        nextState = "OPEN";
      } else if (!isValidPincodeFormat(pincode)) {
        finalReply = invalidPincodeMessage(pincode, activeLang);
        timelineEvents.push({
          eventType: "pincode_rejected",
          summary: `Rejected invalid pincode format: ${pincode}`,
        });
        nextPendingAction = {
          type: "address_partial",
          line1,
          landmark,
          city: resolvedCity,
        };
        nextState = "OPEN";
      } else {
        const check = await tms.checkPincode(pincode);
        timelineEvents.push({
          eventType: "pincode_checked",
          summary: `Pincode ${pincode} serviceable=${check.serviceable}`,
          metadata: { pincode, serviceable: check.serviceable },
        });
        if (!check.serviceable) {
          finalReply = invalidPincodeMessage(pincode, activeLang, true);
          nextPendingAction = {
            type: "address_partial",
            line1,
            landmark,
            city: resolvedCity,
          };
          nextState = "OPEN";
        } else if (!line1 || !landmark) {
          nextPendingAction = {
            type: "address_partial",
            line1,
            landmark,
            city: check.city || resolvedCity,
            pincode,
          };
          nextState = "OPEN";
        } else {
          nextPendingAction = {
            type: "address_update",
            line1,
            landmark,
            city: check.city || resolvedCity,
            pincode,
          };
          finalReply = formatConfirmation(nextPendingAction, activeLang);
          nextState = "AWAITING_CONFIRM";
        }
      }
    }
  } else if (out.intent === "prepaid") {
    if (!brandPolicy.allowPrepaid || !brandPolicy.allowedActions.includes("prepaid")) {
      finalReply =
        activeLang === "hi"
          ? `माफ़ कीजिए, ${shipment.brand} के लिए प्रीपेड स्विच उपलब्ध नहीं है। क्या मैं नया डिलीवरी स्लॉट तय कर दूँ?`
          : activeLang === "ta"
            ? `மன்னிக்கவும், ${shipment.brand} ஆர்டருக்கு ஆன்லைன் கட்டண மாற்றம் இல்லை. புதிய டெலிவரி நேரத்தைத் திட்டமிடலாமா?`
            : activeLang === "hinglish"
              ? `Maaf kijiye, ${shipment.brand} ke liye prepaid switch available nahi hai. Kya main naya delivery slot schedule kar doon?`
              : `Prepaid switching is disabled for ${shipment.brand}. Would you like to schedule a new delivery slot or confirm a return instead?`;
      timelineEvents.push({
        eventType: "brand_policy_blocked",
        summary: `Blocked prepaid action per ${shipment.brand} brand config`,
      });
      nextState = "OPEN";
    } else {
      nextPendingAction = { type: "prepaid" };
      finalReply = formatConfirmation(nextPendingAction, activeLang);
      nextState = "AWAITING_CONFIRM";
    }
  } else if (out.intent === "rto") {
    if (!brandPolicy.allowedActions.includes("rto")) {
      finalReply = getSafePolicyReply("ops_handoff", activeLang, shipment.brand);
      timelineEvents.push({
        eventType: "brand_policy_blocked",
        summary: `Blocked RTO action per ${shipment.brand} brand config`,
      });
      nextState = "HANDOFF";
    } else {
      nextPendingAction = {
        type: "rto",
        reason: out.rto_reason || "Customer declined / requested return via chat",
      };
      finalReply = formatConfirmation(nextPendingAction, activeLang);
      nextState = "AWAITING_CONFIRM";
    }
  } else if (out.intent === "cancel_pending") {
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

  return {
    replies: [finalReply],
    maskedReplies: [maskPii(finalReply, replyPiiContext, rollingTokens).masked],
    maskedCustomerText: latestMasked.masked,
    nextLanguage: activeLang,
    nextState,
    nextOutcomeAction,
    nextPendingAction,
    resolved,
    optedOutShipment,
    provider: llmRes.provider,
    llmError: llmRes.error,
    inputTokens: llmRes.inputTokens,
    outputTokens: llmRes.outputTokens,
    estimatedCostInr: llmRes.estimatedCostInr,
    timelineEvents,
  };
}

function formatDateRejectedMessage(
  isoDate: string,
  isSunday: boolean,
  validDatesText: string,
  language: SupportedLanguage,
  maxDays: number
): string {
  const capped = Math.min(maxDays, 3);
  if (language === "hi") {
    return isSunday
      ? `${isoDate} रविवार है और रविवार को डिलीवरी नहीं होती। कृपया इन तारीख़ों में से चुनें: ${validDatesText}।`
      : `${isoDate} मान्य समय-सीमा (आज से ${capped} दिन के भीतर) से बाहर है। कृपया इन तारीख़ों में से चुनें: ${validDatesText}।`;
  }
  if (language === "ta") {
    return isSunday
      ? `${isoDate} ஞாயிற்றுக்கிழமை; அன்று டெலிவரி இல்லை. தயவுசெய்து இந்தத் தேதிகளில் ஒன்றைத் தேர்ந்தெடுக்கவும்: ${validDatesText}.`
      : `${isoDate} அனுமதிக்கப்பட்ட வரம்பிற்கு (இன்று முதல் ${capped} நாட்கள்) வெளியே உள்ளது. தயவுசெய்து தேர்ந்தெடுக்கவும்: ${validDatesText}.`;
  }
  if (language === "hinglish") {
    return isSunday
      ? `${isoDate} Sunday hai aur Sunday ko delivery nahi hoti. Please inmein se koi date choose karein: ${validDatesText}.`
      : `${isoDate} allowed window (aaj se ${capped} din) ke bahar hai. Please inmein se koi date choose karein: ${validDatesText}.`;
  }
  return isSunday
    ? `${isoDate} is a Sunday; re-attempts are not allowed on Sundays. Please pick one of these dates instead: ${validDatesText}.`
    : `${isoDate} is outside the allowed window (today to +${capped} days IST). Please pick one of these dates instead: ${validDatesText}.`;
}

function invalidPincodeMessage(
  pincode: string,
  language: SupportedLanguage,
  unserviceable = false
): string {
  if (language === "hi") {
    return unserviceable
      ? `पिनकोड ${pincode} अभी हमारे डिलीवरी क्षेत्र में उपलब्ध नहीं है। कृपया सही 6 अंकों का पिनकोड भेजें।`
      : `पिनकोड "${pincode}" मान्य नहीं है (6 अंक होने चाहिए)। कृपया सही पिनकोड भेजें।`;
  }
  if (language === "ta") {
    return unserviceable
      ? `பின்கோடு ${pincode} தற்போது சேவைக்கு இல்லை. தயவுசெய்து சரியான 6 இலக்க பின்கோடை அனுப்பவும்.`
      : `பின்கோடு "${pincode}" தவறானது (6 இலக்கங்கள் இருக்க வேண்டும்). தயவுசெய்து சரியான பின்கோடை அனுப்பவும்.`;
  }
  if (language === "hinglish") {
    return unserviceable
      ? `Pincode ${pincode} abhi serviceable nahi hai. Please sahi 6-digit pincode bhej dein.`
      : `Pincode "${pincode}" valid nahi hai (6 digits hone chahiye). Please sahi 6-digit pincode bhej dein.`;
  }
  return unserviceable
    ? `Pincode ${pincode} is currently not serviceable. Please share a valid 6-digit serviceable pincode.`
    : `Pincode "${pincode}" looks invalid — Indian pincodes must be 6 digits. Please share the correct pincode.`;
}
