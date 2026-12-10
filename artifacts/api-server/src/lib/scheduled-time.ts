export type SchedulePattern = {
  scheduleType: "once" | "daily" | "weekly";
  timezone: string;
  startDate: string;
  localTime: string;
  repeatDays: number[];
  endsOn: string | null;
};

type LocalParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
};

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function dateParts(value: string): [number, number, number] {
  if (!datePattern.test(value)) throw new Error("التاريخ غير صالح");
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day!));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month! - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error("التاريخ غير صالح");
  }
  return [year!, month!, day!];
}

function formatDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addCalendarDays(value: string, days: number): string {
  const [year, month, day] = dateParts(value);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return formatDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

function formatter(timezone: string) {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw new Error("المنطقة الزمنية غير صالحة");
  }
}

function localParts(date: Date, timezone: string): LocalParts {
  const values = Object.fromEntries(
    formatter(timezone).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
  };
}

function weekdayForLocalDate(value: string): number {
  const [year, month, day] = dateParts(value);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function localTimeAt(date: Date, timezone: string): string {
  const parts = localParts(date, timezone);
  return `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
}

export function localDateAt(date: Date, timezone: string): string {
  const parts = localParts(date, timezone);
  return formatDate(parts.year, parts.month, parts.day);
}

export function effectiveRecurrenceSettings(input: {
  scheduleType: SchedulePattern["scheduleType"];
  timezone: string;
  startDate: string;
  localTime: string;
  repeatDays: number[];
  scheduledAt: Date | string | null;
}): Pick<SchedulePattern, "localTime" | "repeatDays"> {
  let localTime = input.localTime;
  let repeatDays = input.repeatDays ?? [];
  let scheduledAt: Date | null = null;

  if (input.scheduledAt) {
    const parsed = new Date(input.scheduledAt);
    if (Number.isFinite(parsed.getTime())) scheduledAt = parsed;
  }

  if (scheduledAt) {
    const savedLocalTime = localTimeAt(scheduledAt, input.timezone);
    if (savedLocalTime !== localTime) localTime = savedLocalTime;
  }

  if (input.scheduleType === "weekly" && repeatDays.length === 0) {
    const anchorDate = scheduledAt
      ? localDateAt(scheduledAt, input.timezone)
      : input.startDate;
    repeatDays = [weekdayForLocalDate(anchorDate)];
  }

  return { localTime, repeatDays };
}

export function localDateTimeToUtc(date: string, time: string, timezone: string): Date {
  const [year, month, day] = dateParts(date);
  if (!timePattern.test(time)) throw new Error("الوقت غير صالح");
  formatter(timezone);
  const [hour, minute] = time.split(":").map(Number);
  const desiredAsUtc = Date.UTC(year, month - 1, day, hour!, minute!);
  let candidate = desiredAsUtc;

  for (let iteration = 0; iteration < 6; iteration += 1) {
    const parts = localParts(new Date(candidate), timezone);
    const representedAsUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
    );
    const adjustment = desiredAsUtc - representedAsUtc;
    if (adjustment === 0) break;
    candidate += adjustment;
  }

  const result = new Date(candidate);
  const actual = localParts(result, timezone);
  if (
    actual.year !== year ||
    actual.month !== month ||
    actual.day !== day ||
    actual.hour !== hour ||
    actual.minute !== minute
  ) {
    throw new Error("هذا الوقت المحلي غير موجود بسبب تغيير التوقيت الصيفي");
  }
  return result;
}

export function nextScheduleOccurrence(
  pattern: SchedulePattern,
  after: Date,
): Date | null {
  const start = dateParts(pattern.startDate);
  const startDate = formatDate(...start);
  const startInstant = localDateTimeToUtc(startDate, pattern.localTime, pattern.timezone);
  if (pattern.scheduleType === "once") {
    return startInstant.getTime() > after.getTime() ? startInstant : null;
  }

  const repeatDays = new Set(pattern.repeatDays);
  if (pattern.scheduleType === "weekly" && repeatDays.size === 0) {
    throw new Error("اختر يومًا واحدًا على الأقل للتكرار الأسبوعي");
  }
  if (pattern.endsOn) {
    dateParts(pattern.endsOn);
    if (pattern.endsOn < startDate) throw new Error("تاريخ الانتهاء يسبق تاريخ البداية");
  }

  const localAfter = localDateAt(after, pattern.timezone);
  const firstDate = localAfter > startDate ? localAfter : startDate;
  for (let offset = 0; offset < 370; offset += 1) {
    const date = addCalendarDays(firstDate, offset);
    if (pattern.endsOn && date > pattern.endsOn) return null;
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    if (pattern.scheduleType === "weekly" && !repeatDays.has(weekday)) continue;
    const candidate = localDateTimeToUtc(date, pattern.localTime, pattern.timezone);
    if (candidate.getTime() > after.getTime()) return candidate;
  }
  return null;
}
