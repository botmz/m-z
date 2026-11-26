import type { PoolClient } from "@workspace/db";
import type { ScheduledMessage, ScheduledMessageInput } from "@workspace/api-zod";
import { pool, audit } from "./store";
import { testDestination } from "./telegram-bot";
import { nextScheduleOccurrence, type SchedulePattern } from "./scheduled-time";
import { deleteScheduledObject, verifyScheduledUpload } from "./scheduled-storage";

type DestinationRow = {
  id: number;
  name: string;
  username: string;
  enabled: boolean;
};

type ScheduleRow = Record<string, any> & {
  id: number;
  media_object_path: string | null;
  status: "scheduled" | "paused" | "completed";
};

function httpError(message: string, status = 400) {
  return Object.assign(new Error(message), { status });
}

function dateString(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function isoString(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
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
    if (!input.text.trim() && !input.linkUrl.trim()) throw httpError("أدخل نصاً أو رابطاً");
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
  if (destinationIds.some((id) => !Number.isSafeInteger(id) || id >= 0)) {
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
  if (failed) throw httpError(`تعذر التحقق من صلاحية النشر: ${failed.message}`, 400);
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

async function writeSchedule(
  client: PoolClient,
  input: ScheduledMessageInput,
  nextRunAt: Date,
  status: "scheduled" | "paused",
  id?: number,
) {
  const values = [
    input.title,
    input.contentKind,
    input.text,
    input.linkUrl,
    input.mediaObjectPath,
    input.mediaMimeType,
    input.mediaFilename,
    input.mediaSize,
    input.scheduleType,
    input.timezone,
    dateString(input.startDate),
    input.localTime,
    input.repeatDays,
    dateString(input.endsOn),
    nextRunAt,
    status,
  ];
  if (id === undefined) {
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO scheduled_messages
        (title,content_kind,text,link_url,media_object_path,media_mime_type,media_filename,media_size,
         schedule_type,timezone,start_date,local_time,repeat_days,ends_on,next_run_at,status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING id`,
      values,
    );
    return rows[0]!.id;
  }
  await client.query(
    `UPDATE scheduled_messages SET
      title=$1,content_kind=$2,text=$3,link_url=$4,media_object_path=$5,media_mime_type=$6,
      media_filename=$7,media_size=$8,schedule_type=$9,timezone=$10,start_date=$11,local_time=$12,
      repeat_days=$13,ends_on=$14,next_run_at=$15,status=$16,updated_at=now()
     WHERE id=$17`,
    [...values, id],
  );
  return id;
}

async function mapSchedules(rows: ScheduleRow[]): Promise<ScheduledMessage[]> {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const [targetResult, deliveryResult] = await Promise.all([
    pool.query(
      `SELECT schedule_id,destination_id,destination_name,destination_key
       FROM scheduled_message_targets WHERE schedule_id=ANY($1::int[]) ORDER BY id`,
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
  ]);
  const targets = new Map<number, Array<{ destinationId: number | null; destinationName: string; destinationKey: string }>>();
  const deliveries = new Map<number, ScheduledMessage["deliveries"]>();
  for (const row of targetResult.rows) {
    const list = targets.get(row.schedule_id) ?? [];
    list.push({
      destinationId: row.destination_id === null ? null : -Number(row.destination_id),
      destinationName: row.destination_name,
      destinationKey: row.destination_key,
    });
    targets.set(row.schedule_id, list);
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
      createdAt: isoString(row.created_at)!,
      updatedAt: isoString(row.updated_at)!,
    });
    deliveries.set(row.schedule_id, list);
  }
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    contentKind: row.content_kind,
    text: row.text,
    linkUrl: row.link_url,
    hasMedia: Boolean(row.media_object_path),
    mediaUrl: row.media_object_path ? `/api/mz/scheduled-messages/${row.id}/media` : null,
    mediaMimeType: row.media_mime_type,
    mediaFilename: row.media_filename,
    targets: targets.get(row.id) ?? [],
    scheduleType: row.schedule_type,
    timezone: row.timezone,
    startDate: dateString(row.start_date)!,
    localTime: row.local_time,
    repeatDays: row.repeat_days ?? [],
    endsOn: dateString(row.ends_on),
    nextRunAt: isoString(row.next_run_at),
    lastRunAt: isoString(row.last_run_at),
    status: row.status,
    deliveries: deliveries.get(row.id) ?? [],
    createdAt: isoString(row.created_at)!,
    updatedAt: isoString(row.updated_at)!,
  })) as ScheduledMessage[];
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
  const { rows } = await pool.query<ScheduleRow>("SELECT * FROM scheduled_messages ORDER BY next_run_at,id LIMIT 200");
  return mapSchedules(rows);
}

async function getScheduledMessageById(id: number): Promise<ScheduledMessage> {
  const { rows } = await pool.query<ScheduleRow>("SELECT * FROM scheduled_messages WHERE id=$1", [id]);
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
    const scheduleId = await writeSchedule(client, input, nextRunAt, "scheduled");
    await insertTargets(client, scheduleId, destinations);
    return scheduleId;
  });
  await audit("info", "scheduled-messages", `تمت إضافة رسالة مجدولة رقم ${id} إلى ${destinations.length} وجهة`);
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
      "SELECT id,media_object_path,status FROM scheduled_messages WHERE id=$1 FOR UPDATE",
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
    const status = existing.status === "paused" ? "paused" : "scheduled";
    await writeSchedule(client, input, nextRunAt, status, id);
    await client.query("DELETE FROM scheduled_message_targets WHERE schedule_id=$1", [id]);
    await insertTargets(client, id, destinations);
    return existing.media_object_path;
  });
  if (previousPath && previousPath !== input.mediaObjectPath) {
    const { rows } = await pool.query(
      "SELECT count(*)::int AS count FROM scheduled_messages WHERE media_object_path=$1",
      [previousPath],
    );
    if (rows[0]?.count === 0) await deleteScheduledObject(previousPath).catch(() => undefined);
  }
  await audit("info", "scheduled-messages", `تم تحديث الرسالة المجدولة رقم ${id}`);
  return getScheduledMessageById(id);
}

export async function setScheduledMessageStatus(id: number, status: "scheduled" | "paused") {
  await transaction(async (client) => {
    const { rows } = await client.query<ScheduleRow>("SELECT * FROM scheduled_messages WHERE id=$1 FOR UPDATE", [id]);
    const schedule = rows[0];
    if (!schedule) throw httpError("الرسالة المجدولة غير موجودة", 404);
    if (status === "scheduled") {
      const next = nextScheduleOccurrence({
        scheduleType: schedule.schedule_type,
        timezone: schedule.timezone,
        startDate: dateString(schedule.start_date)!,
        localTime: schedule.local_time,
        repeatDays: schedule.repeat_days ?? [],
        endsOn: dateString(schedule.ends_on),
      }, new Date());
      if (!next) throw httpError("انتهى موعد هذه الرسالة؛ عدّل التاريخ لإنشاء موعد جديد", 409);
      await client.query(
        "UPDATE scheduled_messages SET status='scheduled',next_run_at=$2,updated_at=now() WHERE id=$1",
        [id, next],
      );
    } else {
      await client.query(
        `UPDATE scheduled_message_deliveries SET status='cancelled',
          error='أُلغي الموعد المجدول مؤقتاً',updated_at=now()
         WHERE schedule_id=$1 AND manual=false AND status IN ('pending','retrying')`,
        [id],
      );
      await client.query("UPDATE scheduled_messages SET status='paused',updated_at=now() WHERE id=$1", [id]);
    }
  });
  await audit("info", "scheduled-messages", `تم ${status === "paused" ? "إيقاف" : "استئناف"} الرسالة المجدولة رقم ${id}`);
  return { ok: true, message: status === "paused" ? "تم إيقاف الجدولة مؤقتاً" : "تم استئناف الجدولة" };
}

export async function deleteScheduledMessage(id: number) {
  const objectPath = await transaction(async (client) => {
    const { rows } = await client.query<ScheduleRow>(
      "DELETE FROM scheduled_messages WHERE id=$1 RETURNING id,media_object_path",
      [id],
    );
    if (!rows[0]) throw httpError("الرسالة المجدولة غير موجودة", 404);
    return rows[0].media_object_path;
  });
  if (objectPath) {
    const { rows } = await pool.query(
      "SELECT count(*)::int AS count FROM scheduled_messages WHERE media_object_path=$1",
      [objectPath],
    );
    if (rows[0]?.count === 0) await deleteScheduledObject(objectPath).catch(() => undefined);
  }
  await audit("warning", "scheduled-messages", `تم حذف الرسالة المجدولة رقم ${id}`);
  return { ok: true, message: "تم حذف الرسالة المجدولة وسجل تسليماتها" };
}

export async function queueScheduledMessageNow(id: number) {
  const queued = await transaction(async (client) => {
    const { rows } = await client.query<ScheduleRow>("SELECT id FROM scheduled_messages WHERE id=$1 FOR UPDATE", [id]);
    if (!rows[0]) throw httpError("الرسالة المجدولة غير موجودة", 404);
    const targets = await client.query(
      "SELECT destination_id,destination_key,destination_name FROM scheduled_message_targets WHERE schedule_id=$1",
      [id],
    );
    if (!targets.rows.length) throw httpError("لا توجد قناة وجهة لهذه الرسالة", 409);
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
    `UPDATE scheduled_message_deliveries
     SET status='retrying',next_attempt_at=now(),error=NULL,updated_at=now()
     WHERE id=$1 AND (status='failed' OR (status='unknown' AND $2=true))
     RETURNING schedule_id,destination_name,status`,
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
