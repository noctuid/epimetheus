/**
 * Behavior tests for temporal derivation: `start`/`end` at the finest form the
 * source supports become `when`/`occurred_*`/`possible_*`. Cases mirror the
 * worked cases in docs/architecture/live-extraction.md#temporal-derivation.
 */

import { describe, expect, it } from "bun:test";
import { MemoryValidationError } from "../src/extraction/errors";
import { deriveTemporal } from "../src/extraction/temporal";

const OFFSET = "-04:00";
const WINTER = "-05:00";

describe("deriveTemporal", () => {
  it("derives day anchors and the day range for a day point", () => {
    expect(
      deriveTemporal({ start: "2026-04-04", end: "2026-04-04", defaultOffset: OFFSET })
    ).toEqual({
      start: "2026-04-04",
      end: "2026-04-04",
      when: "April 4, 2026",
      occurred_start: "2026-04-04T00:00:00-04:00",
      occurred_end: "2026-04-04T00:00:00-04:00",
      possible_earliest: "2026-04-04T00:00:00-04:00",
      possible_latest: "2026-04-04T23:59:59-04:00",
    });
  });

  it("keeps a day start with an exact message-time end", () => {
    expect(
      deriveTemporal({
        start: "2026-04-04",
        end: "2026-04-04T21:14:48-04:00",
        defaultOffset: OFFSET,
      })
    ).toEqual({
      start: "2026-04-04",
      end: "2026-04-04T21:14:48-04:00",
      when: "April 4, 2026, until 9:14:48pm",
      occurred_start: "2026-04-04T00:00:00-04:00",
      occurred_end: "2026-04-04T21:14:48-04:00",
      possible_earliest: "2026-04-04T00:00:00-04:00",
      possible_latest: null,
    });
  });

  it("reads equal or equivalent bounds as one point and one day as one date", () => {
    // Equivalent instants in different forms: the coarser wording wins.
    expect(
      deriveTemporal({
        start: "2026-04-04",
        end: "2026-04-04T00:00:00",
        defaultOffset: OFFSET,
      })
    ).toMatchObject({
      when: "April 4, 2026",
      occurred_start: "2026-04-04T00:00:00-04:00",
      occurred_end: "2026-04-04T00:00:00-04:00",
    });
    // One calendar day: the date once, then the clocks.
    expect(
      deriveTemporal({
        start: "2026-04-04T15:20",
        end: "2026-04-04T18:00:00",
        defaultOffset: OFFSET,
      })
    ).toMatchObject({ when: "April 4, 2026, 3:20pm to 6:00pm" });
  });

  it("windows the named unit and keeps the qualifier in when", () => {
    expect(
      deriveTemporal({
        start: "evening of 2026-04-04",
        end: "evening of 2026-04-04",
        defaultOffset: OFFSET,
      })
    ).toEqual({
      start: "evening of 2026-04-04",
      end: "evening of 2026-04-04",
      when: "evening of April 4, 2026",
      occurred_start: "2026-04-04T00:00:00-04:00",
      occurred_end: "2026-04-04T00:00:00-04:00",
      possible_earliest: "2026-04-04T00:00:00-04:00",
      possible_latest: "2026-04-04T23:59:59-04:00",
    });
  });

  it("windows the hour for an hour value and keeps the hedge in when", () => {
    expect(
      deriveTemporal({
        start: "around 2026-04-04T15",
        end: "around 2026-04-04T15",
        defaultOffset: OFFSET,
      })
    ).toEqual({
      start: "around 2026-04-04T15",
      end: "around 2026-04-04T15",
      when: "around April 4, 2026 at 3pm",
      occurred_start: "2026-04-04T15:00:00-04:00",
      occurred_end: "2026-04-04T15:00:00-04:00",
      possible_earliest: "2026-04-04T15:00:00-04:00",
      possible_latest: "2026-04-04T15:59:59-04:00",
    });
  });

  it("treats a minute value as a point with seconds defaulted to 0", () => {
    expect(
      deriveTemporal({ start: "2026-04-04T15:20", end: "2026-04-04T15:20", defaultOffset: OFFSET })
    ).toEqual({
      start: "2026-04-04T15:20",
      end: "2026-04-04T15:20",
      when: "April 4, 2026 at 3:20pm",
      occurred_start: "2026-04-04T15:20:00-04:00",
      occurred_end: "2026-04-04T15:20:00-04:00",
      possible_earliest: null,
      possible_latest: null,
    });
  });

  it("keeps stated seconds and ignores a written offset (local wall-clock wins)", () => {
    expect(
      deriveTemporal({
        start: "2026-11-11T20:30:45-05:00",
        end: "2026-11-11T20:30:45-05:00",
        defaultOffset: OFFSET,
      })
    ).toMatchObject({
      when: "November 11, 2026 at 8:30:45pm",
      occurred_start: "2026-11-11T20:30:45-04:00",
      occurred_end: "2026-11-11T20:30:45-04:00",
      possible_earliest: null,
      possible_latest: null,
    });
    // The same wall-clock with a stray Z is also read as local time.
    expect(
      deriveTemporal({ start: "2026-04-04T15:20:00Z", end: null, defaultOffset: OFFSET })
    ).toMatchObject({ occurred_start: "2026-04-04T15:20:00-04:00" });
  });

  it("opens a coarse start at its period boundary", () => {
    expect(deriveTemporal({ start: "2026-04", end: null, defaultOffset: OFFSET })).toMatchObject({
      when: "from April 2026",
      occurred_start: null,
      occurred_end: null,
      possible_earliest: "2026-04-01T00:00:00-04:00",
      possible_latest: null,
    });
    expect(deriveTemporal({ start: "2014", end: null, defaultOffset: WINTER })).toMatchObject({
      when: "from 2014",
      possible_earliest: "2014-01-01T00:00:00-05:00",
      possible_latest: null,
    });
  });

  it("gets a coarse range from equal coarse sides (in 2014)", () => {
    expect(deriveTemporal({ start: "2014", end: "2014", defaultOffset: WINTER })).toEqual({
      start: "2014",
      end: "2014",
      when: "2014",
      occurred_start: null,
      occurred_end: null,
      possible_earliest: "2014-01-01T00:00:00-05:00",
      possible_latest: "2014-12-31T23:59:59-05:00",
    });
  });

  it("sets only the stated side for an open-ended state (worked there until June 7)", () => {
    expect(deriveTemporal({ start: null, end: "2024-06-07", defaultOffset: OFFSET })).toEqual({
      start: null,
      end: "2024-06-07",
      when: "to June 7, 2024",
      occurred_start: null,
      occurred_end: "2024-06-07T00:00:00-04:00",
      possible_earliest: null,
      possible_latest: "2024-06-07T23:59:59-04:00",
    });
    expect(deriveTemporal({ start: "2014", end: null, defaultOffset: WINTER })).toMatchObject({
      when: "from 2014",
      occurred_start: null,
      occurred_end: null,
    });
  });

  it("derives real bounds for a stated duration (May 3 to Aug 12, 2024)", () => {
    expect(
      deriveTemporal({ start: "2024-05-03", end: "2024-08-12", defaultOffset: OFFSET })
    ).toEqual({
      start: "2024-05-03",
      end: "2024-08-12",
      when: "from May 3, 2024 to August 12, 2024",
      occurred_start: "2024-05-03T00:00:00-04:00",
      occurred_end: "2024-08-12T00:00:00-04:00",
      possible_earliest: "2024-05-03T00:00:00-04:00",
      possible_latest: "2024-08-12T23:59:59-04:00",
    });
  });

  it("caps possible_latest at the citing message time (always the minimum)", () => {
    const derived = deriveTemporal({
      start: "2026-04-04",
      end: "2026-04-04",
      defaultOffset: OFFSET,
      citedAt: "2026-04-04T14:00:00-04:00",
    });
    expect(derived.possible_latest).toBe("2026-04-04T14:00:00-04:00");
    expect(derived.occurred_end).toBe("2026-04-04T00:00:00-04:00");

    // A past window is unaffected.
    const past = deriveTemporal({
      start: null,
      end: "2024-06-07",
      defaultOffset: OFFSET,
      citedAt: "2026-11-11T20:30:45-05:00",
    });
    expect(past.possible_latest).toBe("2024-06-07T23:59:59-04:00");
  });

  it("never caps a future window into an inversion", () => {
    // A future point: the message predates the occurrence, so no cap.
    const future = deriveTemporal({
      start: "2027-01-01",
      end: "2027-01-01",
      defaultOffset: WINTER,
      citedAt: "2026-11-11T20:30:45-05:00",
    });
    expect(future.possible_earliest).toBe("2027-01-01T00:00:00-05:00");
    expect(future.possible_latest).toBe("2027-01-01T23:59:59-05:00");

    // A future hour stated earlier the same day is not capped either.
    const futureHour = deriveTemporal({
      start: "2026-04-04T15",
      end: "2026-04-04T15",
      defaultOffset: OFFSET,
      citedAt: "2026-04-04T14:00:00-04:00",
    });
    expect(futureHour.possible_earliest).toBe("2026-04-04T15:00:00-04:00");
    expect(futureHour.possible_latest).toBe("2026-04-04T15:59:59-04:00");
  });

  it("snaps a minute-precision value to the cited message's seconds", () => {
    const cited = ["2026-11-15T20:51:23-05:00"];
    expect(
      deriveTemporal({
        start: "2026-11-15T20:51",
        end: "2026-11-15T20:51",
        defaultOffset: WINTER,
        citedTimestamps: cited,
      })
    ).toMatchObject({
      start: "2026-11-15T20:51:23",
      end: "2026-11-15T20:51:23",
      when: "November 15, 2026 at 8:51:23pm",
      occurred_start: "2026-11-15T20:51:23-05:00",
      occurred_end: "2026-11-15T20:51:23-05:00",
    });

    // Real seconds are never rewritten, and no minute match means no snap.
    expect(
      deriveTemporal({
        start: "2026-04-04T15:20:07",
        end: null,
        defaultOffset: OFFSET,
        citedTimestamps: ["2026-04-04T15:20:07-04:00"],
      })
    ).toMatchObject({ occurred_start: "2026-04-04T15:20:07-04:00" });
    expect(
      deriveTemporal({
        start: "2026-04-04T15:20",
        end: null,
        defaultOffset: OFFSET,
        citedTimestamps: ["2026-04-04T15:21:05-04:00"],
      })
    ).toMatchObject({ occurred_start: "2026-04-04T15:20:00-04:00" });
  });

  it("stamps the machine's local offset when no default is given", () => {
    const derived = deriveTemporal({
      start: "2026-04-04",
      end: "2026-04-04",
      citedAt: "2026-04-04T21:14:48-04:00",
    });
    expect(derived.occurred_start).toMatch(/^2026-04-04T00:00:00(Z|[+-]\d{2}:\d{2})$/);
    // A window reaching past the message closes at it, in any machine tz.
    const capped = deriveTemporal({
      start: "2026",
      end: "2026",
      citedAt: "2026-04-04T21:14:48-04:00",
    });
    expect(capped.possible_latest).toBe("2026-04-04T21:14:48-04:00");
  });

  it("round-trips a natural day date", () => {
    expect(
      deriveTemporal({ start: "June 10, 2024", end: "June 10, 2024", defaultOffset: OFFSET })
    ).toMatchObject({
      when: "June 10, 2024",
      occurred_start: "2024-06-10T00:00:00-04:00",
      occurred_end: "2024-06-10T00:00:00-04:00",
      possible_earliest: "2024-06-10T00:00:00-04:00",
      possible_latest: "2024-06-10T23:59:59-04:00",
    });
  });

  it("leaves unresolvable wording in when with all bounds null", () => {
    expect(deriveTemporal({ start: "in my childhood", end: null, defaultOffset: OFFSET })).toEqual({
      start: "in my childhood",
      end: null,
      when: "in my childhood",
      occurred_start: null,
      occurred_end: null,
      possible_earliest: null,
      possible_latest: null,
    });
    expect(
      deriveTemporal({ start: "every Monday", end: null, defaultOffset: OFFSET })
    ).toMatchObject({ when: "every Monday", occurred_start: null, possible_earliest: null });
  });

  it("accepts any words-only qualifier prefix", () => {
    expect(deriveTemporal({ start: "circa 2014", end: null, defaultOffset: WINTER })).toMatchObject(
      {
        when: "from circa 2014",
        possible_earliest: "2014-01-01T00:00:00-05:00",
        occurred_start: null,
      }
    );
    expect(
      deriveTemporal({ start: "the first week of May 2026", end: null, defaultOffset: OFFSET })
    ).toMatchObject({
      when: "from the first week of May 2026",
      possible_earliest: "2026-05-01T00:00:00-04:00",
    });
    // No special forms: "May of 2026" is a qualified year like any other,
    expect(
      deriveTemporal({ start: "May of 2026", end: null, defaultOffset: OFFSET })
    ).toMatchObject({
      when: "from May of 2026",
      possible_earliest: "2026-01-01T00:00:00-04:00",
    });
  });

  it("does not read a span in one value as a date", () => {
    const derived = deriveTemporal({
      start: "May 3 to Aug 12, 2024",
      end: null,
      defaultOffset: OFFSET,
    });
    expect(derived.when).toBe("May 3 to Aug 12, 2024");
    expect(derived.occurred_start).toBeNull();
    expect(derived.possible_earliest).toBeNull();
  });

  it("derives nothing when no timing is given", () => {
    expect(deriveTemporal({ defaultOffset: OFFSET })).toEqual({
      start: null,
      end: null,
      when: null,
      occurred_start: null,
      occurred_end: null,
      possible_earliest: null,
      possible_latest: null,
    });
  });

  it("rejects an impossible date", () => {
    expect(() => deriveTemporal({ start: "2026-13-05", defaultOffset: OFFSET })).toThrow(
      MemoryValidationError
    );
  });

  it("rejects a start later than the end", () => {
    expect(() =>
      deriveTemporal({ start: "2026-05-01", end: "2026-04-01", defaultOffset: OFFSET })
    ).toThrow(/start must not be later than end/);
    expect(() =>
      deriveTemporal({ start: "2026-05", end: "2026-04", defaultOffset: OFFSET })
    ).toThrow(/start must not be later than end/);
  });
});
