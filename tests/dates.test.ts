import { describe, expect, it } from "vitest";
import { getCandidateDates, getIstDateParts, validateReattemptDate } from "@/lib/dates";

describe("IST date rules (today..+3, no Sundays)", () => {
  // Thu Dec 24, 2026 15:00 UTC = Thu Dec 24, 2026 20:30 IST.
  const thuNightUtc = new Date("2026-12-24T15:00:00.000Z");

  it("computes IST date correctly across UTC midnight boundary", () => {
    // 20:00 UTC on Dec 24 is already 01:30 AM IST on Dec 25!
    const afterMidnightIst = new Date("2026-12-24T20:00:00.000Z");
    expect(getIstDateParts(afterMidnightIst).isoDate).toBe("2026-12-25");
  });

  it("flags Sunday Dec 27 as invalid when today is Thu Dec 24 IST", () => {
    const candidates = getCandidateDates(thuNightUtc, 3);
    expect(candidates.map((c) => c.isoDate)).toEqual([
      "2026-12-24",
      "2026-12-25",
      "2026-12-26",
      "2026-12-27",
    ]);
    expect(candidates[3].isSunday).toBe(true);
    expect(candidates[3].valid).toBe(false);

    const checkSun = validateReattemptDate("2026-12-27", thuNightUtc);
    expect(checkSun.ok).toBe(false);
    if (!checkSun.ok) {
      expect(checkSun.reason.toLowerCase()).toContain("sunday");
    }
  });

  it("rejects dates beyond +3 days or in the past", () => {
    expect(validateReattemptDate("2026-12-23", thuNightUtc).ok).toBe(false);
    expect(validateReattemptDate("2026-12-28", thuNightUtc).ok).toBe(false);
    expect(validateReattemptDate("2026-12-26", thuNightUtc).ok).toBe(true);
  });
});
