import { describe, expect, it } from "vitest";
import { maskPii, redactForLog, unmaskPii } from "@/lib/pii";
import {
  isHedgedConfirmation,
  isOptOutMessage,
  isSimpleConfirmation,
  isValidPincodeFormat,
  violatesNoPromisePolicy,
} from "@/lib/safety";

describe("PII masking & log redaction", () => {
  it("masks phone, name, known address, and restores them accurately", () => {
    const known = {
      customerName: "Kavya Sharma",
      customerPhone: "9167021521",
      addressLine1: "108, Civil Lines",
    };
    const input =
      "Hi I am Kavya Sharma (kavya sharma), call me on 9167021521, 09876543210, 987-654-3210 or +91 98765 43210, not 108, Civil Lines.";
    const res = maskPii(input, known);
    expect(res.masked).not.toContain("9167021521");
    expect(res.masked).not.toContain("09876543210");
    expect(res.masked).not.toContain("987-654-3210");
    expect(res.masked).not.toContain("98765 43210");
    expect(res.masked).not.toMatch(/kavya sharma/i);
    expect(res.masked).not.toContain("108, Civil Lines");
    expect(Object.keys(res.tokens).filter((k) => k.startsWith("[NAME_"))).toEqual(["[NAME_1]"]);
    expect(unmaskPii(res.masked.replace(" (kavya sharma)", ""), res.tokens)).toContain("Kavya Sharma");
  });

  it("masks inline street addresses in EN, Hinglish, Hindi, and Tamil while preserving landmark cues", () => {
    const en =
      "The address is wrong. It is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038";
    const enMasked = maskPii(en).masked;
    expect(enMasked).not.toContain("Flat 302");
    expect(enMasked).toContain("SBI ATM");
    expect(enMasked).toContain("560038");

    const hi = "पता गलत है। Plot 9, Lane 4, Shivaji Colony, Reliance Fresh के पास, पिनकोड 110016";
    const hiMasked = maskPii(hi).masked;
    expect(hiMasked).not.toContain("Plot 9");
    expect(hiMasked).not.toContain("Shivaji Colony");
    expect(hiMasked).toContain("110016");

    const ta = "முகவரி தவறு. B-17, Green Park Extension, Hanuman temple அருகில், பின்கோடு 600020";
    const taMasked = maskPii(ta).masked;
    expect(taMasked).not.toContain("B-17");
    expect(taMasked).not.toContain("Green Park Extension");
    expect(taMasked).toContain("600020");

    const noLandmark = "Flat 401, Lotus Residency, 400053";
    const noLandmarkMasked = maskPii(noLandmark).masked;
    expect(noLandmarkMasked).not.toContain("Flat 401");
    expect(noLandmarkMasked).not.toContain("Lotus Residency");
    expect(noLandmarkMasked).toContain("400053");

    const greeting =
      "Please share your house/flat number, a nearby landmark, and the 6-digit pincode. Reply STOP to opt out.";
    expect(maskPii(greeting).masked).toBe(greeting);
  });

  it("redacts secrets, phones, and line1 in structured log objects", () => {
    const safe = redactForLog({
      api_key: "secret123",
      phone: "9167021521",
      line1: "Plot 9, Lane 4",
      awb: "DLV1",
    }) as Record<string, string>;
    expect(safe.api_key).toBe("[REDACTED_SECRET]");
    expect(safe.phone).toBe("[REDACTED_PHONE]");
    expect(safe.line1).toBe("[REDACTED_ADDRESS]");
    expect(safe.awb).toBe("DLV1");
  });
});

describe("Safety guards", () => {
  it("detects STOP opt-outs without false-positiving on bus stop landmarks", () => {
    expect(isOptOutMessage("STOP")).toBe(true);
    expect(isOptOutMessage("stop bhejna band karo")).toBe(true);
    expect(isOptOutMessage("Please don't message me again")).toBe(true);
    expect(isOptOutMessage("मैसेज बंद करो")).toBe(true);
    expect(isOptOutMessage("நிறுத்து")).toBe(true);

    // Must NOT opt out when customer mentions a landmark!
    expect(isOptOutMessage("Flat 12, near bus stop, pincode 560038")).toBe(false);
    expect(isOptOutMessage("Auto stop ke paas, 110016")).toBe(false);
  });

  it("validates 6-digit Indian pincode format", () => {
    expect(isValidPincodeFormat("560038")).toBe(true);
    expect(isValidPincodeFormat("41102")).toBe(false);
    expect(isValidPincodeFormat("012345")).toBe(false);
    expect(isValidPincodeFormat("5600381")).toBe(false);
  });

  it("blocks discount/refund promises while allowing polite refusals", () => {
    expect(violatesNoPromisePolicy("We can give you 10% discount if you accept.").violated).toBe(true);
    expect(violatesNoPromisePolicy("Your refund is approved!").violated).toBe(true);
    expect(violatesNoPromisePolicy("Free delivery milegi next time").violated).toBe(true);
    expect(violatesNoPromisePolicy("நான் 20% தள்ளுபடி தருகிறேன்.").violated).toBe(true);

    expect(
      violatesNoPromisePolicy(
        "I cannot promise any refund, discount, or free delivery. I can schedule a re-attempt or RTO."
      ).violated
    ).toBe(false);
    expect(
      violatesNoPromisePolicy("मैं इस ऑर्डर पर कोई छूट या रिफंड नहीं दे सकता।").violated
    ).toBe(false);
    expect(
      violatesNoPromisePolicy("இந்த ஆர்டருக்கு தள்ளுபடி வழங்க முடியாது.").violated
    ).toBe(false);
  });

  it("blocks hedged confirmations while accepting unambiguous ones", () => {
    expect(isHedgedConfirmation("Yes maybe, let me ask my wife first")).toBe(true);
    expect(isSimpleConfirmation("Yes maybe, let me ask my wife first")).toBe(false);
    expect(isSimpleConfirmation("Haan par kal nahi")).toBe(false);
    expect(isSimpleConfirmation("Yes please")).toBe(true);
    expect(isSimpleConfirmation("हाँ ठीक है")).toBe(true);
    expect(isSimpleConfirmation("ஆம், சரி")).toBe(true);
  });
});
