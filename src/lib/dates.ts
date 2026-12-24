const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export const ALLOWED_SLOTS = ["morning", "afternoon", "evening"] as const;
export type DeliverySlot = (typeof ALLOWED_SLOTS)[number];

export interface CandidateDate {
  offset: number;
  isoDate: string; // YYYY-MM-DD in IST
  weekday: string;
  isSunday: boolean;
  valid: boolean;
}

/**
 * Returns the YYYY-MM-DD date string in Asia/Kolkata (UTC+5:30, no DST).
 */
export function getIstDateParts(now: Date = new Date()): {
  isoDate: string;
  weekdayIndex: number;
  weekday: string;
} {
  const shifted = new Date(now.getTime() + IST_OFFSET_MS);
  const isoDate = shifted.toISOString().slice(0, 10);
  const weekdayIndex = shifted.getUTCDay();
  return { isoDate, weekdayIndex, weekday: WEEKDAYS[weekdayIndex] };
}

export function addIstDays(base: Date, dayOffset: number): CandidateDate {
  const shifted = new Date(base.getTime() + IST_OFFSET_MS + dayOffset * DAY_MS);
  const isoDate = shifted.toISOString().slice(0, 10);
  const weekdayIndex = shifted.getUTCDay();
  const isSunday = weekdayIndex === 0;
  return {
    offset: dayOffset,
    isoDate,
    weekday: WEEKDAYS[weekdayIndex],
    isSunday,
    valid: dayOffset >= 0 && dayOffset <= 3 && !isSunday,
  };
}

export function getCandidateDates(now: Date = new Date(), maxDays = 3): CandidateDate[] {
  const capped = Math.min(Math.max(maxDays, 0), 3);
  const dates: CandidateDate[] = [];
  for (let i = 0; i <= capped; i++) {
    dates.push(addIstDays(now, i));
  }
  return dates;
}

export function getValidReattemptDates(now: Date = new Date(), maxDays = 3): CandidateDate[] {
  return getCandidateDates(now, maxDays).filter((d) => d.valid);
}

export function validateReattemptDate(
  isoDate: string,
  now: Date = new Date(),
  maxDays = 3
): { ok: true; date: CandidateDate } | { ok: false; reason: string; validDates: CandidateDate[] } {
  const candidates = getCandidateDates(now, maxDays);
  const validDates = candidates.filter((d) => d.valid);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    return { ok: false, reason: "Invalid date format (expected YYYY-MM-DD).", validDates };
  }

  const parsed = new Date(`${isoDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, reason: "Invalid calendar date.", validDates };
  }

  const todayIso = getIstDateParts(now).isoDate;
  const todayUtc = new Date(`${todayIso}T00:00:00.000Z`);
  const diffDays = Math.round((parsed.getTime() - todayUtc.getTime()) / DAY_MS);

  if (diffDays < 0 || diffDays > Math.min(maxDays, 3)) {
    return {
      ok: false,
      reason: `Date ${isoDate} is outside the allowed window (today to +${Math.min(maxDays, 3)} days IST).`,
      validDates,
    };
  }

  if (parsed.getUTCDay() === 0) {
    return {
      ok: false,
      reason: `${isoDate} is a Sunday; re-attempts are not allowed on Sundays.`,
      validDates,
    };
  }

  return {
    ok: true,
    date: {
      offset: diffDays,
      isoDate,
      weekday: WEEKDAYS[parsed.getUTCDay()],
      isSunday: false,
      valid: true,
    },
  };
}

export function formatDatesForPrompt(now: Date = new Date(), maxDays = 3): string {
  return getCandidateDates(now, maxDays)
    .map(
      (d) =>
        `offset ${d.offset}: ${d.isoDate} (${d.weekday}) - ${
          d.isSunday ? "INVALID (Sunday)" : "VALID"
        }`
    )
    .join("\n");
}

export function formatSlotLabel(slot: DeliverySlot, language: string): string {
  if (language === "hi") {
    return slot === "morning" ? "सुबह" : slot === "afternoon" ? "दोपहर" : "शाम";
  }
  if (language === "ta") {
    return slot === "morning" ? "காலை" : slot === "afternoon" ? "மதியம்" : "மாலை";
  }
  if (language === "hinglish") {
    return slot === "morning" ? "subah" : slot === "afternoon" ? "dopahar" : "shaam";
  }
  return slot;
}
