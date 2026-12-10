import assert from "node:assert/strict";
import test from "node:test";
import {
  effectiveRecurrenceSettings,
  localDateAt,
  localDateTimeToUtc,
  nextScheduleOccurrence,
} from "../src/lib/scheduled-time";

test("converts a local schedule time using its IANA timezone", () => {
  const instant = localDateTimeToUtc("2026-11-27", "09:15", "Asia/Hebron");
  assert.equal(localDateAt(instant, "Asia/Hebron"), "2026-11-27");
  assert.equal(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Hebron",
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

test("legacy weekly schedules infer their saved weekday and local time without changing the row", () => {
  const legacy = effectiveRecurrenceSettings({
    scheduleType: "weekly",
    timezone: "Asia/Hebron",
    startDate: "2026-12-01",
    localTime: "00:00",
    repeatDays: [],
    scheduledAt: new Date("2026-12-12T07:30:00.000Z"),
  });
  assert.deepEqual(legacy, { localTime: "09:30", repeatDays: [6] });

  const next = nextScheduleOccurrence({
    scheduleType: "weekly",
    timezone: "Asia/Hebron",
    startDate: "2026-12-01",
    ...legacy,
    endsOn: null,
  }, new Date("2026-12-12T07:30:00.000Z"));
  assert.equal(next?.toISOString(), "2026-12-19T07:30:00.000Z");
});

test("legacy daily schedules retain their existing local delivery time", () => {
  const legacy = effectiveRecurrenceSettings({
    scheduleType: "daily",
    timezone: "Asia/Hebron",
    startDate: "2026-12-01",
    localTime: "00:00",
    repeatDays: [],
    scheduledAt: new Date("2026-12-10T07:30:00.000Z"),
  });
  assert.equal(legacy.localTime, "09:30");
  assert.deepEqual(legacy.repeatDays, []);
  const next = nextScheduleOccurrence({
    scheduleType: "daily",
    timezone: "Asia/Hebron",
    startDate: "2026-12-01",
    ...legacy,
    endsOn: null,
  }, new Date("2026-12-10T07:30:00.000Z"));
  assert.equal(next?.toISOString(), "2026-12-11T07:30:00.000Z");
});

test("legacy one-time schedules display and retain their saved local delivery time", () => {
  const legacy = effectiveRecurrenceSettings({
    scheduleType: "once",
    timezone: "Asia/Hebron",
    startDate: "2026-12-10",
    localTime: "00:00",
    repeatDays: [],
    scheduledAt: new Date("2026-12-10T07:30:00.000Z"),
  });
  assert.equal(legacy.localTime, "09:30");
  assert.deepEqual(legacy.repeatDays, []);
  const next = nextScheduleOccurrence({
    scheduleType: "once",
    timezone: "Asia/Hebron",
    startDate: "2026-12-10",
    ...legacy,
    endsOn: null,
  }, new Date("2026-12-10T07:29:00.000Z"));
  assert.equal(next?.toISOString(), "2026-12-10T07:30:00.000Z");
});

test("weekday schedules skip Saturday and Sunday when only Monday to Friday are selected", () => {
  const next = nextScheduleOccurrence(
    {
      scheduleType: "weekly",
      timezone: "UTC",
      startDate: "2026-11-01",
      localTime: "09:00",
      repeatDays: [1, 2, 3, 4, 5],
      endsOn: null,
    },
    new Date("2026-11-27T09:01:00.000Z"),
  );
  assert.equal(next?.toISOString(), "2026-11-30T09:00:00.000Z");
});

test("changing the selected weekdays changes the next occurrence", () => {
  const schedule = {
    scheduleType: "weekly" as const,
    timezone: "UTC",
    startDate: "2026-11-01",
    localTime: "10:00",
    repeatDays: [1],
    endsOn: null,
  };
  const after = new Date("2026-11-30T08:00:00.000Z");
  assert.equal(
    nextScheduleOccurrence(schedule, after)?.toISOString(),
    "2026-11-30T10:00:00.000Z",
  );
  assert.equal(
    nextScheduleOccurrence({ ...schedule, repeatDays: [2] }, after)?.toISOString(),
    "2026-12-01T10:00:00.000Z",
  );
});

test("a restart after a weekday occurrence does not schedule a second run that day", () => {
  const persistedPattern = JSON.parse(JSON.stringify({
    scheduleType: "weekly",
    timezone: "UTC",
    startDate: "2026-11-01",
    localTime: "10:00",
    repeatDays: [1, 3],
    endsOn: null,
  })) as Parameters<typeof nextScheduleOccurrence>[0];
  const nextAfterRestart = nextScheduleOccurrence(
    persistedPattern,
    new Date("2026-11-30T10:01:00.000Z"),
  );
  assert.equal(nextAfterRestart?.toISOString(), "2026-12-02T10:00:00.000Z");
});

test("a weekly schedule rejects an empty selected-day set", () => {
  assert.throws(
    () => nextScheduleOccurrence({
      scheduleType: "weekly",
      timezone: "UTC",
      startDate: "2026-11-01",
      localTime: "08:15",
      repeatDays: [],
      endsOn: null,
    }, new Date("2026-11-26T12:00:00.000Z")),
    /اختر يومًا واحدًا على الأقل/,
  );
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
