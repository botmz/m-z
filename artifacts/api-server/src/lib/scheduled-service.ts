import type { PoolClient } from "@workspace/db";
import type { ScheduledMessage, ScheduledMessageInput } from "@workspace/api-zod";
import { pool, audit, safeError } from "./store";
import { logger } from "./logger";
import { testDestination } from "./telegram-bot";
import {
  effectiveRecurrenceSettings,
  localDateAt,
  nextScheduleOccurrence,
  type SchedulePattern,
} from "./scheduled-time";
import { verifyScheduledUpload } from "./scheduled-storage";
import { writeScheduledAuditBestEffort } from "./scheduled-audit";

type DestinationRow = {
  id: number;
  name: string;
  username: string;
  enabled: boolean;
};

type ScheduleRow = Record<string, any> & {
  id: number;
  status: string;
  destination_id: number | null;
};

function httpError(message: string, status = 400) {
  return Object.assign(new Error(message), { status });
}

function dateString(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function isoString(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function publicStatus(status: string): ScheduledMessage["status"] {
  if (status === "draft" || status === "cancelled") return "paused";
  if (status === "sent") return "completed";
  if (status === "failed") return "failed";
  return "scheduled";
}

function validateContent(input: ScheduledMessageInput) {
  const hasMedia = input.mediaObjectPath !== null;
  const mediaFields = [input.mediaMimeType, input.mediaFilename, input.mediaSize];
  if (hasMedia !== mediaFields.every((value) => value !== null)) {
    throw httpError("بيانات الملف غير مكتملة");
  }

  if (input.contentKind === "text") {
    if (!input.text.trim() || hasMedia || input.linkUrl !== null) {
      throw httpError("الرسالة النصية تحتاج نصاً فقط");
    }
  } else if (input.contentKind === "link") {
    if (!input.linkUrl || hasMedia) throw httpError("أدخل رابطاً صالحاً دون ملف مرفق");
    let parsed: URL;
    try {
      parsed = new URL(input.linkUrl);
    } catch {
      throw httpError("الرابط غير صالح");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw httpError("يجب أن يبدأ الرابط بـ https:// أو http://");
    }
  } else if (input.contentKind === "photo") {
    if (!hasMedia || !input.mediaMimeType?.startsWith("image/") || input.linkUrl !== null) {
      throw httpError("أرفق صورة صالحة لهذا النوع من الرسائل");
    }
    if ((input.mediaSize ?? 0) > 10_000_000) throw httpError("الحد الأقصى لحجم الصورة 10 ميغابايت");
    if (input.text.length > 1024) throw httpError("حد وصف الصورة 1024 حرفاً");
  } else if (input.contentKind === "video") {
    if (!hasMedia || input.mediaMimeType !== "video/mp4" || input.linkUrl !== null) {
      throw httpError("أرفق فيديو MP4 صالحاً لهذا النوع من الرسائل");
    }
    if (input.text.length > 1024) throw httpError("حد وصف الفيديو 1024 حرفاً");
  }

  if (hasMedia && input.mediaSize && input.mediaSize > 45_000_000) {
    throw httpError("الحد الأقصى لحجم الملف 45 ميغابايت");
  }

  if (input.scheduleType === "once" && (input.repeatDays.length || input.endsOn !== null)) {
    throw httpError("الرسالة ذات الموعد الواحد لا تستخدم أيام تكرار أو تاريخ انتهاء");
  }
  if (input.scheduleType === "daily" && input.repeatDays.length) {
    throw httpError("التكرار اليومي لا يحتاج إلى اختيار أيام");
  }
  if (input.scheduleType === "weekly" && input.repeatDays.length === 0) {
    throw httpError("اختر يوماً واحداً على الأقل للتكرار الأسبوعي");
  }
}

function patternFromInput(input: ScheduledMessageInput): SchedulePattern {
  return {
    scheduleType: input.scheduleType,
    timezone: input.timezone,
    startDate: dateString(input.startDate)!,
    localTime: input.localTime,
    repeatDays: input.repeatDays,
    endsOn: dateString(input.endsOn),
  };
}

function nextRunForInput(input: ScheduledMessageInput): Date {
  const next = nextScheduleOccurrence(patternFromInput(input), new Date());
  if (!next) throw httpError("لا يوجد موعد مستقبلي يطابق هذه الجدولة");
  return next;
}

async function verifiedDestinations(destinationIds: number[]): Promise<DestinationRow[]> {
  if (
    destinationIds.length === 0 ||
    destinationIds.some((id) => !Number.isSafeInteger(id) || id >= 0) ||
    new Set(destinationIds).size !== destinationIds.length
  ) {
    throw httpError("اختر قنوات وجهة صالحة");
  }
  const ids = destinationIds.map((id) => Math.abs(id));
  const { rows } = await pool.query<DestinationRow>(
    "SELECT id,name,username,enabled FROM destination_channels WHERE id=ANY($1::int[]) ORDER BY id",
    [ids],
  );
  if (rows.length !== ids.length) throw httpError("إحدى قنوات الوجهة غير موجودة؛ حدّث قائمة القنوات");
  const disabled = rows.filter((row) => !row.enabled);
  if (disabled.length) {
    throw httpError(`فعّل قناة الوجهة أولاً: ${disabled.map((row) => row.name).join("، ")}`);
  }
  const results = await Promise.all(rows.map((row) => testDestination(-row.id, row.username, false)));
  const failed = results.find((result) => !result.ok);
  if (failed) throw httpError(`تعذر التحقق من صلاحية النشر: ${failed.message}`);
  return rows;
}

async function ensureDestinationsStillAvailable(client: PoolClient, destinations: DestinationRow[]) {
  const ids = destinations.map((row) => row.id);
  const { rows } = await client.query<DestinationRow>(
    "SELECT id,name,username,enabled FROM destination_channels WHERE id=ANY($1::int[]) AND enabled=true FOR SHARE",
    [ids],
  );
  if (rows.length !== ids.length) {
    throw httpError("تغيّرت إحدى قنوات الوجهة أثناء التحقق؛ أعد المحاولة", 409);
  }
}

async function verifyMedia(input: ScheduledMessageInput) {
  if (input.mediaObjectPath && input.mediaMimeType && input.mediaSize !== null) {
    await verifyScheduledUpload(input.mediaObjectPath, input.mediaMimeType, input.mediaSize);
  }
}

async function insertTargets(client: PoolClient, scheduleId: number, destinations: DestinationRow[]) {
  for (const destination of destinations) {
    await client.query(
      `INSERT INTO scheduled_message_targets
        (schedule_id,destination_id,destination_key,destination_name)
       VALUES($1,$2,$3,$4)`,
      [scheduleId, destination.id, destination.username, destination.name],
    );
  }
}

async function insertAttachment(
  client: PoolClient,
  scheduleId: number,
  input: ScheduledMessageInput,
) {
  if (
    !input.mediaObjectPath ||
    !input.mediaMimeType ||
    !input.mediaFilename ||
    input.mediaSize === null
  ) return;
  await client.query(
    `INSERT INTO scheduled_message_attachments
      (scheduled_message_id,object_path,kind,name,content_type,size,sort_order)
     VALUES($1,$2,$3,$4,$5,$6,0)`,
    [
      scheduleId,
      input.mediaObjectPath,
      input.contentKind,
      input.mediaFilename,
      input.mediaMimeType,
      input.mediaSize,
    ],
  );
}

async function writeSchedule(
  client: PoolClient,
  input: ScheduledMessageInput,
  nextRunAt: Date,
  status: "scheduled" | "draft",
  firstDestinationId: number | null,
  id?: number,
) {
  const values = [
    firstDestinationId,
    input.title,
    input.contentKind,
    input.text,
    input.contentKind === "photo" || input.contentKind === "video" ? input.text : "",
    input.linkUrl,
    status,
    nextRunAt,
    input.timezone,
    input.scheduleType,
    dateString(input.startDate),
    input.localTime,
    input.repeatDays,
    dateString(input.endsOn),
  ];
  if (id === undefined) {
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO scheduled_messages
        (owner_id,destination_id,title,content_kind,text,caption,link_url,status,scheduled_at,
         time_zone,schedule_type,start_date,local_time,repeat_days,ends_on)
       VALUES(1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id`,
      values,
    );
    return rows[0]!.id;
  }
  await client.query(
    `UPDATE scheduled_messages SET
      destination_id=$1,title=$2,content_kind=$3,text=$4,caption=$5,link_url=$6,status=$7,
      scheduled_at=$8,time_zone=$9,schedule_type=$10,start_date=$11,local_time=$12,
      repeat_days=$13,ends_on=$14,deleted_at=NULL,version=version+1,updated_at=now()
     WHERE id=$15`,
    [...values, id],
  );
  return id;
}

async function mapSchedules(rows: ScheduleRow[]): Promise<ScheduledMessage[]> {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const [targetResult, deliveryResult, attachmentResult, attemptResult] = await Promise.all([
    pool.query(
      `SELECT schedule_id,destination_id,destination_name,destination_key
       FROM scheduled_message_targets WHERE schedule_id=ANY($1::int[])
       UNION ALL
       SELECT s.id,s.destination_id,COALESCE(c.name,s.destination_id::text),
              COALESCE(c.username,s.destination_id::text)
       FROM scheduled_messages s LEFT JOIN destination_channels c ON c.id=s.destination_id
       WHERE s.id=ANY($1::int[]) AND s.destination_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM scheduled_message_targets t WHERE t.schedule_id=s.id)
       ORDER BY schedule_id`,
      [ids],
    ),
    pool.query(
      `SELECT id,schedule_id,destination_id,destination_name,occurrence_at,status,attempts,
          telegram_message_id,error,created_at,updated_at
       FROM (
         SELECT d.*,row_number() OVER(PARTITION BY schedule_id ORDER BY id DESC) AS position
         FROM scheduled_message_deliveries d WHERE schedule_id=ANY($1::int[])
       ) latest WHERE position<=20 ORDER BY schedule_id,occurrence_at DESC`,
      [ids],
    ),
    pool.query(
      `SELECT DISTINCT ON (scheduled_message_id)
         scheduled_message_id,object_path,kind,name,content_type,size
       FROM scheduled_message_attachments
       WHERE scheduled_message_id=ANY($1::int[])
       ORDER BY scheduled_message_id,sort_order,id`,
      [ids],
    ),
    pool.query(
      `SELECT scheduled_message_id,delivery_id,id,status,detail,telegram_message_ids,ambiguous,created_at
       FROM scheduled_message_attempts
       WHERE scheduled_message_id=ANY($1::int[])
       ORDER BY id`,
      [ids],
    ),
  ]);
  const targets = new Map<number, Array<{ destinationId: number | null; destinationName: string; destinationKey: string }>>();
  const deliveries = new Map<number, ScheduledMessage["deliveries"]>();
  const attachments = new Map<number, Record<string, unknown>>();
  const deliveryAttempts = new Map<number, Array<{
    id: number;
    deliveryId: number | null;
    status: string;
    detail: string;
    telegramMessageIds: number[];
    ambiguous: boolean;
    createdAt: string;
  }>>();
  const scheduleAttempts = new Map<number, Array<{
    id: number;
    deliveryId: number | null;
    status: string;
    detail: string;
    telegramMessageIds: number[];
    ambiguous: boolean;
    createdAt: string;
  }>>();
  for (const row of targetResult.rows) {
    const list = targets.get(row.schedule_id) ?? [];
    list.push({
      destinationId: row.destination_id === null ? null : -Number(row.destination_id),
      destinationName: row.destination_name,
      destinationKey: row.destination_key,
    });
    targets.set(row.schedule_id, list);
  }
  for (const row of attachmentResult.rows) attachments.set(row.scheduled_message_id, row);
  for (const row of attemptResult.rows) {
    const attempt = {
      id: Number(row.id),
      deliveryId: row.delivery_id === null ? null : Number(row.delivery_id),
      status: row.status,
      detail: row.detail,
      telegramMessageIds: row.telegram_message_ids ?? [],
      ambiguous: Boolean(row.ambiguous),
      createdAt: isoString(row.created_at)!,
    };
    const scheduleHistory = scheduleAttempts.get(Number(row.scheduled_message_id)) ?? [];
    scheduleHistory.push(attempt);
    scheduleAttempts.set(Number(row.scheduled_message_id), scheduleHistory);
    if (attempt.deliveryId !== null) {
      const deliveryHistory = deliveryAttempts.get(attempt.deliveryId) ?? [];
      deliveryHistory.push(attempt);
      deliveryAttempts.set(attempt.deliveryId, deliveryHistory);
    }
  }
  for (const row of deliveryResult.rows) {
    const list = deliveries.get(row.schedule_id) ?? [];
    list.push({
      id: Number(row.id),
      destinationId: row.destination_id === null ? null : -Number(row.destination_id),
      destinationName: row.destination_name,
      occurrenceAt: isoString(row.occurrence_at)!,
      status: row.status,
      attempts: Number(row.attempts),
      telegramMessageId: row.telegram_message_id === null ? null : Number(row.telegram_message_id),
      error: row.error,
      attemptHistory: deliveryAttempts.get(Number(row.id)) ?? [],
      createdAt: isoString(row.created_at)!,
      updatedAt: isoString(row.updated_at)!,
    });
    deliveries.set(row.schedule_id, list);
  }

  return rows.map((row) => {
    const attachment = attachments.get(row.id) as {
      object_path?: string;
      kind?: string;
      name?: string;
      content_type?: string;
    } | undefined;
    const scheduleType = row.schedule_type ?? "once";
    const timezone = row.time_zone ?? "UTC";
    const scheduleDate = scheduleType === "once" && row.scheduled_at
      ? localDateAt(new Date(row.scheduled_at), timezone)
      : dateString(row.start_date) ?? dateString(row.scheduled_at) ?? new Date().toISOString().slice(0, 10);
    const recurrence = effectiveRecurrenceSettings({
      scheduleType,
      timezone,
      startDate: scheduleDate,
      localTime: row.local_time ?? "00:00",
      repeatDays: row.repeat_days ?? [],
      scheduledAt: row.scheduled_at ?? null,
    });
    const scheduleTime = recurrence.localTime;
    const mediaAvailable = Boolean(attachment?.object_path) && row.status !== "sent";
    return {
      id: Number(row.id),
      title: row.title ?? `رسالة مجدولة ${row.id}`,
      contentKind: row.content_kind ?? attachment?.kind ?? "text",
      text: row.text || row.caption || "",
      linkUrl: row.link_url ?? null,
      hasMedia: mediaAvailable,
      mediaUrl: mediaAvailable ? `/api/mz/scheduled-messages/${row.id}/media` : null,
      mediaMimeType: attachment?.content_type ?? null,
      mediaFilename: attachment?.name ?? null,
      targets: targets.get(row.id) ?? [],
      scheduleType,
      timezone,
      startDate: scheduleDate,
      localTime: scheduleTime,
      repeatDays: recurrence.repeatDays,
      endsOn: dateString(row.ends_on),
      nextRunAt: isoString(row.scheduled_at),
      lastRunAt: isoString(row.last_run_at),
      status: publicStatus(row.status),
      deliveries: deliveries.get(row.id) ?? [],
      attemptHistory: scheduleAttempts.get(Number(row.id)) ?? [],
      createdAt: isoString(row.created_at)!,
      updatedAt: isoString(row.updated_at)!,
    };
  }) as ScheduledMessage[];
}

async function transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function listScheduledMessages(): Promise<ScheduledMessage[]> {
  const { rows } = await pool.query<ScheduleRow>(
    "SELECT * FROM scheduled_messages WHERE deleted_at IS NULL ORDER BY scheduled_at NULLS LAST,id LIMIT 200",
  );
  return mapSchedules(rows);
}

async function getScheduledMessageById(id: number): Promise<ScheduledMessage> {
  const { rows } = await pool.query<ScheduleRow>(
    "SELECT * FROM scheduled_messages WHERE id=$1 AND deleted_at IS NULL",
    [id],
  );
  const item = (await mapSchedules(rows))[0];
  if (!item) throw httpError("الرسالة المجدولة غير موجودة", 404);
  return item;
}

export async function createScheduledMessage(input: ScheduledMessageInput): Promise<ScheduledMessage> {
  validateContent(input);
  const nextRunAt = nextRunForInput(input);
  await verifyMedia(input);
  const destinations = await verifiedDestinations(input.destinationIds);
  const id = await transaction(async (client) => {
    await ensureDestinationsStillAvailable(client, destinations);
    const scheduleId = await writeSchedule(client, input, nextRunAt, "scheduled", destinations[0]!.id);
    await insertTargets(client, scheduleId, destinations);
    await insertAttachment(client, scheduleId, input);
    return scheduleId;
  });
  await writeScheduledAuditBestEffort(
    () => audit("info", "scheduled-messages", `تمت إضافة رسالة مجدولة رقم ${id} إلى ${destinations.length} وجهة`),
    (error) => logger.warn(
      { scheduleId: id, message: safeError(error) },
      "Could not write scheduled-message creation audit",
    ),
  );
  return getScheduledMessageById(id);
}

export async function updateScheduledMessage(
  id: number,
  input: ScheduledMessageInput,
): Promise<ScheduledMessage> {
  validateContent(input);
  const nextRunAt = nextRunForInput(input);
  await verifyMedia(input);
  const destinations = await verifiedDestinations(input.destinationIds);
  const previousPath = await transaction(async (client) => {
    await ensureDestinationsStillAvailable(client, destinations);
    const { rows } = await client.query<ScheduleRow>(
      `SELECT s.*,a.object_path AS attachment_path
       FROM scheduled_messages s LEFT JOIN scheduled_message_attachments a
         ON a.scheduled_message_id=s.id AND a.sort_order=0
       WHERE s.id=$1 AND s.deleted_at IS NULL FOR UPDATE OF s`,
      [id],
    );
    const existing = rows[0];
    if (!existing) throw httpError("الرسالة المجدولة غير موجودة", 404);
    const { rows: activeSends } = await client.query(
      "SELECT id FROM scheduled_message_deliveries WHERE schedule_id=$1 AND status='sending' LIMIT 1",
      [id],
    );
    if (activeSends.length) throw httpError("يجري إرسال هذه الرسالة الآن؛ انتظر انتهاء الإرسال قبل تعديلها", 409);
    await client.query(
      `UPDATE scheduled_message_deliveries SET status='cancelled',
        error='أُلغي الموعد قبل الإرسال بعد تعديل الرسالة',updated_at=now()
       WHERE schedule_id=$1 AND status IN ('pending','retrying')`,
      [id],
    );
    const status = existing.status === "draft" ? "draft" : "scheduled";
    await writeSchedule(client, input, nextRunAt, status, destinations[0]!.id, id);
    await client.query("DELETE FROM scheduled_message_targets WHERE schedule_id=$1", [id]);
    await insertTargets(client, id, destinations);
    await client.query("DELETE FROM scheduled_message_attachments WHERE scheduled_message_id=$1", [id]);
    await insertAttachment(client, id, input);
    return existing.attachment_path as string | null;
  });
  if (previousPath && previousPath !== input.mediaObjectPath) {
    const { rows } = await pool.query(
      "SELECT count(*)::int AS count FROM scheduled_message_attachments WHERE object_path=$1",
      [previousPath],
    );
    if (rows[0]?.count === 0) {
      const { deleteScheduledObject } = await import("./scheduled-storage");
      await deleteScheduledObject(previousPath).catch(() => undefined);
    }
  }
  await audit("info", "scheduled-messages", `تم تحديث الرسالة المجدولة رقم ${id}`);
  return getScheduledMessageById(id);
}

export async function setScheduledMessageStatus(id: number, status: "scheduled" | "paused") {
  await transaction(async (client) => {
    const { rows } = await client.query<ScheduleRow>(
      "SELECT * FROM scheduled_messages WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
      [id],
    );
    const schedule = rows[0];
    if (!schedule) throw httpError("الرسالة المجدولة غير موجودة", 404);
    if (status === "scheduled") {
      const recurrence = effectiveRecurrenceSettings({
        scheduleType: schedule.schedule_type,
        timezone: schedule.time_zone,
        startDate: dateString(schedule.start_date)!,
        localTime: schedule.local_time,
        repeatDays: schedule.repeat_days ?? [],
        scheduledAt: schedule.scheduled_at ?? null,
      });
      const savedOneTimeRun = schedule.schedule_type === "once" && schedule.scheduled_at
        ? new Date(schedule.scheduled_at)
        : null;
      const next = savedOneTimeRun && savedOneTimeRun.getTime() > Date.now()
        ? savedOneTimeRun
        : nextScheduleOccurrence({
          scheduleType: schedule.schedule_type,
          timezone: schedule.time_zone,
          startDate: dateString(schedule.start_date)!,
          localTime: recurrence.localTime,
          repeatDays: recurrence.repeatDays,
          endsOn: dateString(schedule.ends_on),
        }, new Date());
      if (!next) throw httpError("انتهى موعد هذه الرسالة؛ عدّل التاريخ لإنشاء موعد جديد", 409);
      await client.query(
        "UPDATE scheduled_messages SET status='scheduled',scheduled_at=$2,updated_at=now(),version=version+1 WHERE id=$1",
        [id, next],
      );
    } else {
      await client.query(
        `UPDATE scheduled_message_deliveries SET status='cancelled',
          error='أُلغي الموعد المجدول مؤقتاً',updated_at=now()
         WHERE schedule_id=$1 AND manual=false AND status IN ('pending','retrying')`,
        [id],
      );
      await client.query(
        "UPDATE scheduled_messages SET status='draft',updated_at=now(),version=version+1 WHERE id=$1",
        [id],
      );
    }
  });
  await audit("info", "scheduled-messages", `تم ${status === "paused" ? "إيقاف" : "استئناف"} الرسالة المجدولة رقم ${id}`);
  return { ok: true, message: status === "paused" ? "تم إيقاف الجدولة مؤقتاً" : "تم استئناف الجدولة" };
}

export async function deleteScheduledMessage(id: number) {
  await transaction(async (client) => {
    const { rows } = await client.query(
      "SELECT id FROM scheduled_messages WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
      [id],
    );
    if (!rows[0]) throw httpError("الرسالة المجدولة غير موجودة", 404);
    const { rows: activeSends } = await client.query(
      "SELECT id FROM scheduled_message_deliveries WHERE schedule_id=$1 AND status='sending' LIMIT 1",
      [id],
    );
    if (activeSends.length) throw httpError("يجري إرسال هذه الرسالة الآن؛ احذفها بعد انتهاء الإرسال", 409);
    await client.query(
      `UPDATE scheduled_messages
       SET status='cancelled',deleted_at=now(),updated_at=now(),version=version+1
       WHERE id=$1`,
      [id],
    );
    await client.query(
      `UPDATE scheduled_message_deliveries SET status='cancelled',
        error='حُذفت الجدولة قبل الإرسال',updated_at=now()
       WHERE schedule_id=$1 AND status IN ('pending','retrying')`,
      [id],
    );
  });
  await audit("warning", "scheduled-messages", `تم حذف الرسالة المجدولة رقم ${id}`);
  return { ok: true, message: "تم حذف الرسالة من القائمة مع الاحتفاظ بسجلها" };
}

export async function queueScheduledMessageNow(id: number) {
  const queued = await transaction(async (client) => {
    const { rows } = await client.query<ScheduleRow>(
      `SELECT id,status,schedule_type,time_zone,start_date,local_time,repeat_days,ends_on,scheduled_at
       FROM scheduled_messages WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
      [id],
    );
    const schedule = rows[0];
    if (!schedule) throw httpError("الرسالة المجدولة غير موجودة", 404);
    const { rows: activeSends } = await client.query(
      "SELECT id FROM scheduled_message_deliveries WHERE schedule_id=$1 AND status='sending' LIMIT 1",
      [id],
    );
    if (activeSends.length) throw httpError("يجري إرسال هذه الرسالة الآن؛ انتظر انتهاء الإرسال", 409);
    const targets = await client.query(
      "SELECT destination_id,destination_key,destination_name FROM scheduled_message_targets WHERE schedule_id=$1",
      [id],
    );
    if (!targets.rows.length) {
      const legacy = await client.query(
        `SELECT s.destination_id,c.username AS destination_key,c.name AS destination_name
         FROM scheduled_messages s JOIN destination_channels c ON c.id=s.destination_id
         WHERE s.id=$1 AND c.enabled=true`,
        [id],
      );
      targets.rows.push(...legacy.rows);
    }
    if (!targets.rows.length) throw httpError("لا توجد قناة وجهة لهذه الرسالة", 409);
    await client.query(
      `UPDATE scheduled_message_deliveries SET status='cancelled',
        error='استُبدل الموعد بإرسال فوري',updated_at=now()
       WHERE schedule_id=$1 AND manual=false AND status IN ('pending','retrying')`,
      [id],
    );
    if (schedule.schedule_type === "once") {
      await client.query(
        `UPDATE scheduled_messages
         SET status='sending',scheduled_at=NULL,last_run_at=now(),updated_at=now()
         WHERE id=$1`,
        [id],
      );
    } else if (schedule.scheduled_at && new Date(schedule.scheduled_at).getTime() <= Date.now()) {
      const recurrence = effectiveRecurrenceSettings({
        scheduleType: schedule.schedule_type,
        timezone: schedule.time_zone,
        startDate: dateString(schedule.start_date)!,
        localTime: schedule.local_time,
        repeatDays: schedule.repeat_days ?? [],
        scheduledAt: schedule.scheduled_at,
      });
      const next = nextScheduleOccurrence({
        scheduleType: schedule.schedule_type,
        timezone: schedule.time_zone,
        startDate: dateString(schedule.start_date)!,
        localTime: recurrence.localTime,
        repeatDays: recurrence.repeatDays,
        endsOn: dateString(schedule.ends_on),
      }, new Date(schedule.scheduled_at));
      await client.query(
        `UPDATE scheduled_messages
         SET status='scheduled',scheduled_at=$2,last_run_at=$3,updated_at=now()
         WHERE id=$1`,
        [id, next, schedule.scheduled_at],
      );
    }
    const occurrenceAt = new Date();
    let count = 0;
    for (const target of targets.rows) {
      const result = await client.query(
        `INSERT INTO scheduled_message_deliveries
          (schedule_id,destination_id,destination_key,destination_name,occurrence_at,manual,status,next_attempt_at)
         VALUES($1,$2,$3,$4,$5,true,'pending',now())
         ON CONFLICT(schedule_id,occurrence_at,destination_key) DO NOTHING
         RETURNING id`,
        [id, target.destination_id, target.destination_key, target.destination_name, occurrenceAt],
      );
      count += result.rows.length;
    }
    return count;
  });
  if (!queued) throw httpError("الرسالة أُرسلت أو وُضعت في قائمة الإرسال للتو", 409);
  await audit("info", "scheduled-messages", `تم وضع إرسال يدوي للرسالة رقم ${id} في قائمة المعالجة`);
  return { ok: true, message: "أُضيف الإرسال اليدوي إلى قائمة المعالجة" };
}

export async function retryScheduledDelivery(deliveryId: number, confirmPossibleDuplicate: boolean) {
  const { rows } = await pool.query(
    `UPDATE scheduled_message_deliveries d
     SET status='retrying',manual=true,next_attempt_at=now(),error=NULL,updated_at=now()
     FROM scheduled_messages s
     WHERE d.id=$1 AND s.id=d.schedule_id AND s.deleted_at IS NULL
       AND (d.status='failed' OR (d.status='unknown' AND $2=true))
     RETURNING d.schedule_id,d.destination_name,d.status`,
    [deliveryId, confirmPossibleDuplicate],
  );
  if (!rows[0]) {
    const existing = await pool.query("SELECT status FROM scheduled_message_deliveries WHERE id=$1", [deliveryId]);
    if (!existing.rows.length) throw httpError("محاولة الإرسال غير موجودة", 404);
    if (existing.rows[0].status === "unknown") {
      throw httpError("قد تكون الرسالة وصلت بالفعل؛ أكّد احتمال التكرار قبل إعادة الإرسال", 409);
    }
    throw httpError("يمكن إعادة المحاولة يدوياً للرسائل الفاشلة فقط", 409);
  }
  await audit("warning", "scheduled-messages", `أُعيدت محاولة إرسال يدوية إلى ${rows[0].destination_name}`);
  return { ok: true, message: "أُضيفت إعادة الإرسال اليدوية إلى قائمة المعالجة" };
}
