import assert from "node:assert/strict";
import test from "node:test";
import {
  localDateAt,
  localDateTimeToUtc,
  nextScheduleOccurrence,
} from "../src/lib/scheduled-time";

test("converts a local schedule time using its IANA timezone", () => {
  const instant = localDateTimeToUtc("2026-11-27", "09:15", "Asia/Jerusalem");
  assert.equal(localDateAt(instant, "Asia/Jerusalem"), "2026-11-27");
  assert.equal(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Jerusalem",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(instant),
    "09:15",
  );
});

test("daily recurrence schedules the next local day after today's time passed", () => {
  const next = nextScheduleOccurrence(
    {
      scheduleType: "daily",
      timezone: "UTC",
      startDate: "2026-11-20",
      localTime: "08:30",
      repeatDays: [],
      endsOn: null,
    },
    new Date("2026-11-26T10:00:00.000Z"),
  );
  assert.equal(next?.toISOString(), "2026-11-27T08:30:00.000Z");
});

test("weekly recurrence picks the next selected weekday", () => {
  const next = nextScheduleOccurrence(
    {
      scheduleType: "weekly",
      timezone: "UTC",
      startDate: "2026-11-01",
      localTime: "08:15",
      repeatDays: [1, 3],
      endsOn: null,
    },
    new Date("2026-11-26T12:00:00.000Z"),
  );
  assert.equal(next?.toISOString(), "2026-11-30T08:15:00.000Z");
});

test("weekly recurrence respects its end date", () => {
  const next = nextScheduleOccurrence(
    {
      scheduleType: "weekly",
      timezone: "UTC",
      startDate: "2026-11-01",
      localTime: "08:15",
      repeatDays: [1],
      endsOn: "2026-11-29",
    },
    new Date("2026-11-30T08:15:00.000Z"),
  );
  assert.equal(next, null);
});

test("rejects a nonexistent local time during the spring DST transition", () => {
  assert.throws(
    () => localDateTimeToUtc("2025-03-09", "02:30", "America/New_York"),
    /غير موجود/,
  );
});
