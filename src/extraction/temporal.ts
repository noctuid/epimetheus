/**
 * Temporal derivation: the extractor gives `start`/`end` at the finest form
 * the source supports, and this module derives `when`, `occurred_*`, and
 * `possible_*`. A qualifier ("evening of", "around") stays in `when` and never
 * narrows a window. Day/month/year boundaries use the citing offset;
 * `possible_latest` is capped at the citing message time.
 */

import { MemoryValidationError } from "./errors";

/** One parsed `start`/`end` value. */
export type TemporalValue =
  | { kind: "exact"; iso: string; qualifier: string | null }
  | { kind: "hour"; date: string; hour: number; qualifier: string | null }
  | { kind: "day"; date: string; qualifier: string | null }
  | { kind: "month"; month: string; qualifier: string | null }
  | { kind: "year"; year: number; qualifier: string | null }
  | { kind: "text"; text: string };

/** A value's core form without free text. */
export type CoreTemporalValue = Exclude<TemporalValue, { kind: "text" }>;

/** The record's derived temporal fields. `start`/`end` stay the source of truth. */
export interface DerivedTemporal {
  start: string | null;
  end: string | null;
  when: string | null;
  occurred_start: string | null;
  occurred_end: string | null;
  possible_earliest: string | null;
  possible_latest: string | null;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const EXACT_SHAPE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;
const HOUR_SHAPE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/;
const DAY_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_SHAPE = /^(\d{4})-(\d{2})$/;
const YEAR_SHAPE = /^(\d{4})$/;
const NATURAL_DAY = /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/;
const NATURAL_MONTH = /^([A-Za-z]+)\s+(\d{4})$/;
// Any words-only prefix qualifies ("evening of", "circa", "the first week of").
// A prefix carrying its own date content ("May 3 to") is not a qualifier.
const QUALIFIER_WORDS = /^\D+$/u;

function isCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function monthNumber(name: string): number | null {
  return MONTHS[name.slice(0, 3).toLowerCase()] ?? null;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/**
 * Parse one core form (no qualifier): exact timestamp with minutes, hour, day,
 * month, or year. Returns "invalid" for a core-shaped but impossible value.
 */
function parseCore(text: string): CoreTemporalValue | "invalid" | null {
  const exact = EXACT_SHAPE.exec(text);
  if (exact) {
    const [, y, mo, d, h, mi, s] = exact;
    const year = Number(y);
    const month = Number(mo);
    const day = Number(d);
    const hour = Number(h);
    const minute = Number(mi);
    const second = s === undefined ? 0 : Number(s);
    if (!isCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return "invalid";
    }
    // Values are the user's local wall-clock: any offset written here is
    // ignored and stamped back on at derivation time.
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${pad(second)}`;
    return { kind: "exact", iso, qualifier: null };
  }
  const hour = HOUR_SHAPE.exec(text);
  if (hour) {
    const [, y, mo, d, h] = hour;
    if (!isCalendarDate(Number(y), Number(mo), Number(d)) || Number(h) > 23) {
      return "invalid";
    }
    return { kind: "hour", date: `${y}-${mo}-${d}`, hour: Number(h), qualifier: null };
  }
  const day = DAY_SHAPE.exec(text);
  if (day) {
    const [, y, mo, d] = day;
    if (!isCalendarDate(Number(y), Number(mo), Number(d))) return "invalid";
    return { kind: "day", date: `${y}-${mo}-${d}`, qualifier: null };
  }
  const month = MONTH_SHAPE.exec(text);
  if (month) {
    const [, y, mo] = month;
    if (Number(mo) < 1 || Number(mo) > 12) return "invalid";
    return { kind: "month", month: `${y}-${mo}`, qualifier: null };
  }
  const year = YEAR_SHAPE.exec(text);
  if (year) {
    return { kind: "year", year: Number(year[1]), qualifier: null };
  }
  const naturalDay = NATURAL_DAY.exec(text);
  if (naturalDay) {
    const monthIndex = monthNumber(naturalDay[1] ?? "");
    const year = Number(naturalDay[3] ?? 0);
    const day = Number(naturalDay[2] ?? 0);
    if (monthIndex === null) return null;
    if (!isCalendarDate(year, monthIndex, day)) return "invalid";
    return {
      kind: "day",
      date: `${year}-${pad(monthIndex)}-${pad(day)}`,
      qualifier: null,
    };
  }
  const naturalMonth = NATURAL_MONTH.exec(text);
  if (naturalMonth) {
    const monthIndex = monthNumber(naturalMonth[1] ?? "");
    if (monthIndex === null) return null;
    return { kind: "month", month: `${naturalMonth[2] ?? ""}-${pad(monthIndex)}`, qualifier: null };
  }
  return null;
}

/**
 * Parse one `start`/`end` value: a core form, optionally under a qualifier
 * ("evening of 2026-04-04", "around 2026-04-04T15"), or free text.
 */
export function parseTemporalValue(value: unknown, path: string): TemporalValue | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new MemoryValidationError(
      "start/end must be null or a string: an ISO date or datetime, or free text",
      path
    );
  }
  const text = value.trim();
  if (text.length === 0) return null;

  const whole = parseCore(text);
  if (whole === "invalid") {
    throw new MemoryValidationError(`"${text}" is not a real date or time`, path);
  }
  if (whole !== null) return whole;

  // A qualifier wraps a core form: the longest core suffix wins, and only a
  // qualifier-like ending ("evening of", "around") introduces it. Anything
  // else is free text.
  for (let split = text.indexOf(" "); split >= 0; split = text.indexOf(" ", split + 1)) {
    const prefix = text.slice(0, split).trim();
    const suffix = text.slice(split + 1).trim();
    if (!QUALIFIER_WORDS.test(prefix)) continue;
    const core = parseCore(suffix);
    if (core === "invalid") continue;
    if (core !== null) return { ...core, qualifier: prefix };
  }
  return { kind: "text", text };
}

/** Local UTC-offset string (`-04:00`, `Z`) for a local Date. */
function offsetOf(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  if (minutes === 0) return "Z";
  const sign = minutes >= 0 ? "+" : "-";
  const absolute = Math.abs(minutes);
  return `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

/** The user's local UTC offset at a date (noon avoids DST-transition edges). */
function localOffsetAt(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return offsetOf(new Date(year ?? 0, (month ?? 1) - 1, day ?? 1, 12));
}

function lastDayOfMonth(month: string): number {
  const [year, mo] = month.split("-").map(Number);
  // Day 0 of the 1-based month is that month's last day.
  return new Date(Date.UTC(year ?? 0, mo ?? 1, 0)).getUTCDate();
}

/** One side's occurred point and possible-window boundary. */
function sideBounds(
  value: TemporalValue | null,
  side: "start" | "end",
  defaultOffset: string | null
): { occurred: string | null; possible: string | null } {
  if (value === null || value.kind === "text") return { occurred: null, possible: null };
  // Every derived timestamp carries the user's local UTC offset at the
  // boundary's own date (DST-correct), or the injected default.
  const at = (date: string, time: string) =>
    `${date}T${time}${defaultOffset ?? localOffsetAt(date)}`;
  if (value.kind === "exact") {
    return { occurred: at(value.iso.slice(0, 10), value.iso.slice(11)), possible: null };
  }
  if (value.kind === "hour") {
    const anchor = at(value.date, `${pad(value.hour)}:00:00`);
    return {
      occurred: anchor,
      possible: side === "start" ? anchor : at(value.date, `${pad(value.hour)}:59:59`),
    };
  }
  if (value.kind === "day") {
    const anchor = at(value.date, "00:00:00");
    return {
      occurred: anchor,
      possible: side === "start" ? anchor : at(value.date, "23:59:59"),
    };
  }
  if (value.kind === "month") {
    const last = `${value.month}-${pad(lastDayOfMonth(value.month))}`;
    return {
      occurred: null,
      possible: side === "start" ? at(`${value.month}-01`, "00:00:00") : at(last, "23:59:59"),
    };
  }
  return {
    occurred: null,
    possible:
      side === "start"
        ? at(`${value.year}-01-01`, "00:00:00")
        : at(`${value.year}-12-31`, "23:59:59"),
  };
}

/** One value's natural `when` form ("April 4, 2026 at 3pm"), qualifier preserved. */
function dateTextOf(value: TemporalValue): string {
  if (value.kind === "text") return value.text;
  const [year, month, day] =
    value.kind === "exact"
      ? value.iso.slice(0, 10).split("-").map(Number)
      : value.kind === "hour" || value.kind === "day"
        ? value.date.split("-").map(Number)
        : value.kind === "month"
          ? [...value.month.split("-").map(Number), 1]
          : [value.year, 1, 1];
  const monthName = MONTH_NAMES[(month ?? 1) - 1];
  if (value.kind === "month") return `${monthName} ${year}`;
  if (value.kind === "year") return String(year);
  return `${monthName} ${day}, ${year}`;
}

/** The clock text ("3:20:41pm", "3pm") of a time-granular value; else null. */
function clockTextOf(value: TemporalValue): string | null {
  if (value.kind === "exact") {
    const hour24 = Number(value.iso.slice(11, 13));
    const minute = value.iso.slice(14, 16);
    const second = value.iso.slice(17, 19);
    const suffix = hour24 < 12 ? "am" : "pm";
    const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
    // Seconds show only when they are real (non-zero).
    return `${hour12}:${second === "00" ? minute : `${minute}:${second}`}${suffix}`;
  }
  if (value.kind === "hour") {
    const suffix = value.hour < 12 ? "am" : "pm";
    const hour12 = value.hour % 12 === 0 ? 12 : value.hour % 12;
    return `${hour12}${suffix}`;
  }
  return null;
}

function formatWhen(value: TemporalValue): string {
  if (value.kind === "text") return value.text;
  const clock = clockTextOf(value);
  const core = clock === null ? dateTextOf(value) : `${dateTextOf(value)} at ${clock}`;
  return value.qualifier === null ? core : `${value.qualifier} ${core}`;
}

/** The calendar day ("2026-04-04") of a day-or-finer value; else null. */
function dayTextOf(value: TemporalValue): string | null {
  return value.kind === "exact"
    ? value.iso.slice(0, 10)
    : value.kind === "hour" || value.kind === "day"
      ? value.date
      : null;
}

function combineWhen(
  startValue: TemporalValue | null,
  endValue: TemporalValue | null,
  startOccurred: string | null,
  endOccurred: string | null
): string | null {
  if (startValue === null && endValue === null) return null;
  const startText = startValue === null ? null : formatWhen(startValue);
  const endText = endValue === null ? null : formatWhen(endValue);
  if (startValue !== null && endValue !== null && startText !== null && endText !== null) {
    // One occurrence reads as a point, never "from … to …". When the sides are
    // the same instant in different forms, the coarser wording wins.
    if (startText === endText) return startText;
    if (startOccurred !== null && startOccurred === endOccurred) {
      return startText.includes(" at ") && !endText.includes(" at ") ? endText : startText;
    }
    // One calendar day states the date once and ranges the clocks:
    // "April 4, 2026, 3:20pm to 6:00pm" / "April 4, 2026, until 9:14:48pm".
    const startDay = dayTextOf(startValue);
    const startClock = clockTextOf(startValue);
    const endClock = clockTextOf(endValue);
    if (
      startValue.kind !== "text" &&
      endValue.kind !== "text" &&
      startValue.qualifier === null &&
      endValue.qualifier === null &&
      startDay !== null &&
      startDay === dayTextOf(endValue) &&
      (startClock !== null || endClock !== null)
    ) {
      const date = dateTextOf(startValue);
      if (startClock !== null && endClock !== null) return `${date}, ${startClock} to ${endClock}`;
      return endClock !== null ? `${date}, until ${endClock}` : `${date}, from ${startClock}`;
    }
    return `from ${startText} to ${endText}`;
  }
  if (startText !== null) {
    return startValue?.kind === "text" ? startText : `from ${startText}`;
  }
  return endValue?.kind === "text" ? (endText as string) : `to ${endText}`;
}

/**
 * A minute-precision value (seconds absent or `00`) that matches a cited
 * message timestamp to the minute takes that message's seconds: the fact's
 * time is the message time. Real seconds and qualified values are left alone.
 */
function snapToCited(value: TemporalValue | null, cited: readonly string[]): TemporalValue | null {
  if (value === null || value.kind !== "exact" || value.qualifier !== null) return value;
  if (value.iso.slice(17, 19) !== "00") return value;
  const minutePrefix = value.iso.slice(0, 16);
  const match = cited.find((ts) => ts.slice(0, 16) === minutePrefix);
  return match === undefined ? value : { ...value, iso: match.slice(0, 19) };
}

/**
 * Derive `when`/`occurred_*`/`possible_*` from `start`/`end` and the cited
 * message timestamps. `defaultOffset` (the citing messages' offset) anchors
 * day/month/year boundaries; `citedAt` (their latest timestamp) caps
 * `possible_latest` — always the minimum, a no-op for past dates.
 * `citedTimestamps` powers the minute-to-message snap.
 */
export function deriveTemporal(input: {
  start?: unknown;
  end?: unknown;
  defaultOffset?: string | null;
  citedAt?: string | null;
  citedTimestamps?: readonly string[];
  path?: string;
}): DerivedTemporal {
  const path = input.path ?? "memory";
  const startRaw =
    input.start === undefined || input.start === null ? null : String(input.start).trim();
  const endRaw = input.end === undefined || input.end === null ? null : String(input.end).trim();
  const startValue = parseTemporalValue(
    startRaw === null || startRaw === "" ? null : startRaw,
    `${path}.start`
  );
  const endValue = parseTemporalValue(
    endRaw === null || endRaw === "" ? null : endRaw,
    `${path}.end`
  );
  const defaultOffset = input.defaultOffset ?? null;
  const cited = input.citedTimestamps ?? [];
  const startSnap = snapToCited(startValue, cited);
  const endSnap = snapToCited(endValue, cited);

  const start = sideBounds(startSnap, "start", defaultOffset);
  const end = sideBounds(endSnap, "end", defaultOffset);

  const possibleEarliest = start.possible;
  let possibleLatest = end.possible;
  if (
    start.occurred !== null &&
    end.occurred !== null &&
    Date.parse(start.occurred) > Date.parse(end.occurred)
  ) {
    throw new MemoryValidationError("start must not be later than end", path);
  }
  if (
    possibleEarliest !== null &&
    possibleLatest !== null &&
    Date.parse(possibleEarliest) > Date.parse(possibleLatest)
  ) {
    throw new MemoryValidationError("start must not be later than end", path);
  }
  // Something that finished had finished before the message that says so — but
  // only then: a future window (or a future hour stated earlier the same day)
  // is not capped, so the window never inverts.
  if (possibleLatest !== null && input.citedAt !== undefined && input.citedAt !== null) {
    const cited = Date.parse(input.citedAt);
    const latest = Date.parse(possibleLatest);
    const earliest = possibleEarliest === null ? null : Date.parse(possibleEarliest);
    const capped = Math.min(latest, cited);
    const endOffset = /(Z|[+-]\d{2}:\d{2})$/.exec(possibleLatest)?.[1] ?? "";
    const endDayStart = Date.parse(`${possibleLatest.slice(0, 10)}T00:00:00${endOffset}`);
    const endDayNotFuture = Number.isNaN(endDayStart) ? true : cited >= endDayStart;
    // An open start can only be a stated end: future ends are scheduled, not
    // finished. With a window start, never cap below it (no inversions).
    const staysOpen = earliest === null ? endDayNotFuture : capped >= earliest;
    if (capped < latest && staysOpen) {
      possibleLatest = input.citedAt;
    }
  }

  // A snapped value is stored as the message's time: `start`/`end` stay the
  // source of truth, so corrections re-derive from the snapped form.
  const stored = (
    raw: string | null,
    value: TemporalValue | null,
    snapped: TemporalValue | null
  ): string | null => {
    if (raw === null || raw === "") return null;
    return snapped !== null && snapped !== value && snapped.kind === "exact" ? snapped.iso : raw;
  };
  return {
    start: stored(startRaw, startValue, startSnap),
    end: stored(endRaw, endValue, endSnap),
    when: combineWhen(startSnap, endSnap, start.occurred, end.occurred),
    occurred_start: start.occurred,
    occurred_end: end.occurred,
    possible_earliest: possibleEarliest,
    possible_latest: possibleLatest,
  };
}
