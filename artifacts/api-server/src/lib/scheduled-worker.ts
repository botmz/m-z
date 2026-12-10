import type { PoolClient } from "@workspace/db";
import { pool, audit, safeError, sameTelegramUsername } from "./store";
import {
  AmbiguousSendError,
  botApi,
  TelegramApiError,
} from "./telegram-bot";
import { deleteScheduledObject, downloadScheduledMedia } from "./scheduled-storage";
import { effectiveRecurrenceSettings, nextScheduleOccurrence } from "./scheduled-time";
import { logger } from "./logger";

const LOCK_NAMESPACE = 128006;
const LOCK_KEY = 2;
const MAX_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 2_000;

type ScheduledRow = {
  id: number;
  schedule_id?: number;
  content_kind: "text" | "photo" | "video" | "link";
  text: string;
  caption?: string;
  link_url: string | null;
  object_path: string | null;
  content_type: string | null;
  filename: string | null;
  size: number | null;
  schedule_type: "once" | "daily" | "weekly";
  time_zone: string;
  start_date: string | Date;
  local_time: string;
  repeat_days: number[];
  ends_on: string | Date | null;
  scheduled_at: Date;
  destination_id: number | null;
  destination_key: string;
  destination_name: string;
  status: string;
  attempts: number;
  max_attempts: number;
  deleted_at?: Date | null;
};

export const scheduledWorkerState = {
  status: "stopped",
  detail: "عامل الرسائل المجدولة متوقف",
  checkedAt: null as string | null,
};

let running = false;
let busy = false;
let leader: PoolClient | undefined;
let interval: ReturnType<typeof setInterval> | undefined;
let retryAt = 0;
let lastMediaCleanupAt = 0;

function localDate(value: string | Date): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

export function scheduledTextForSend(
  contentKind: ScheduledRow["content_kind"],
  text: string,
  linkUrl: string | null,
): string {
  if (contentKind !== "link") return text;
  if (!linkUrl) throw new Error("الرابط غير موجود في الرسالة المجدولة");
  return text.length ? `${text}\n${linkUrl}` : linkUrl;
}

type ScheduledPayloadInput = Pick<
  ScheduledRow,
  "content_kind" | "text" | "link_url" | "object_path" | "content_type" | "filename" | "size"
>;

export async function buildScheduledTelegramRequest(
  schedule: ScheduledPayloadInput,
  destinationUsername: string,
  loadMedia = downloadScheduledMedia,
): Promise<{ method: "sendMessage" | "sendPhoto" | "sendVideo"; body: Record<string, unknown> | FormData }> {
  if (schedule.content_kind === "photo" || schedule.content_kind === "video") {
    if (!schedule.object_path || !schedule.content_type) {
      throw new Error("ملف الرسالة المجدولة غير موجود");
    }
    const buffer = await loadMedia(schedule.object_path, schedule.content_type, schedule.size);
    const form = new FormData();
    form.append("chat_id", destinationUsername);
    const file = new Blob([new Uint8Array(buffer)], { type: schedule.content_type });
    const filename = (schedule.filename ?? "media").replace(/[^\p{L}\p{N}._ ()-]/gu, "_");
    if (schedule.content_kind === "photo") {
      form.append("photo", file, filename);
      if (schedule.text) form.append("caption", schedule.text);
      return { method: "sendPhoto", body: form };
    }
    form.append("video", file, filename);
    if (schedule.text) form.append("caption", schedule.text);
    return { method: "sendVideo", body: form };
  }

  return {
    method: "sendMessage",
    body: {
      chat_id: destinationUsername,
      text: scheduledTextForSend(schedule.content_kind, schedule.text, schedule.link_url),
    },
  };
}

export async function sendScheduledMessageWithApi(
  schedule: ScheduledPayloadInput,
  destinationUsername: string,
  dependencies: {
    api?: typeof botApi;
    loadMedia?: typeof downloadScheduledMedia;
  } = {},
) {
  const request = await buildScheduledTelegramRequest(
    schedule,
    destinationUsername,
    dependencies.loadMedia ?? downloadScheduledMedia,
  );
  return (dependencies.api ?? botApi)(request.method, request.body);
}

async function legacyTargets(client: PoolClient, scheduleId: number) {
  const { rows } = await client.query(
    `SELECT destination_id,destination_key,destination_name
     FROM scheduled_message_targets WHERE schedule_id=$1 ORDER BY id`,
    [scheduleId],
  );
  if (rows.length) return rows;
  const legacy = await client.query(
    `SELECT s.destination_id,c.username AS destination_key,c.name AS destination_name
     FROM scheduled_messages s JOIN destination_channels c ON c.id=s.destination_id
     WHERE s.id=$1 AND c.enabled=true`,
    [scheduleId],
  );
  return legacy.rows;
}

async function enqueueDueSchedule(client: PoolClient, now: Date): Promise<boolean> {
  await client.query("BEGIN");
  try {
    const { rows } = await client.query<ScheduledRow>(
      `SELECT * FROM scheduled_messages
       WHERE status='scheduled' AND deleted_at IS NULL AND scheduled_at<=$1
       ORDER BY scheduled_at,id FOR UPDATE SKIP LOCKED LIMIT 1`,
      [now],
    );
    const schedule = rows[0];
    if (!schedule) {
      await client.query("COMMIT");
      return false;
    }

    const occurrenceAt = schedule.scheduled_at;
    const targets = await legacyTargets(client, schedule.id);
    if (!targets.length) {
      await client.query(
        "UPDATE scheduled_messages SET status='failed',last_error='لا توجد وجهة محفوظة',updated_at=now() WHERE id=$1",
        [schedule.id],
      );
      await audit("error", "scheduled-messages", `لم تُرسل الرسالة المجدولة رقم ${schedule.id}: لا توجد وجهة محفوظة`);
      await client.query("COMMIT");
      return true;
    }

    for (const target of targets) {
      await client.query(
        `INSERT INTO scheduled_message_deliveries
          (schedule_id,destination_id,destination_key,destination_name,occurrence_at,manual,status,next_attempt_at)
         VALUES($1,$2,$3,$4,$5,false,'pending',now())
         ON CONFLICT(schedule_id,occurrence_at,destination_key) DO NOTHING`,
        [schedule.id, target.destination_id, target.destination_key, target.destination_name, occurrenceAt],
      );
    }

    const recurrence = effectiveRecurrenceSettings({
      scheduleType: schedule.schedule_type,
      timezone: schedule.time_zone,
      startDate: localDate(schedule.start_date),
      localTime: schedule.local_time,
      repeatDays: schedule.repeat_days ?? [],
      scheduledAt: occurrenceAt,
    });
    const next = schedule.schedule_type === "once" ? null : nextScheduleOccurrence({
      scheduleType: schedule.schedule_type,
      timezone: schedule.time_zone,
      startDate: localDate(schedule.start_date),
      localTime: recurrence.localTime,
      repeatDays: recurrence.repeatDays,
      endsOn: schedule.ends_on ? localDate(schedule.ends_on) : null,
    }, new Date(occurrenceAt));
    await client.query(
      `UPDATE scheduled_messages
       SET status=$2,scheduled_at=$3,last_run_at=$4,updated_at=now()
       WHERE id=$1`,
      [schedule.id, next ? "scheduled" : "sending", next, occurrenceAt],
    );
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function claimNextDelivery(client: PoolClient): Promise<number | null> {
  await client.query("BEGIN");
  try {
    const { rows } = await client.query<{ id: number }>(
      `SELECT d.id FROM scheduled_message_deliveries d
       JOIN scheduled_messages s ON s.id=d.schedule_id
       WHERE d.status IN ('pending','retrying') AND d.next_attempt_at<=now()
         AND s.deleted_at IS NULL
         AND (d.manual=true OR s.status IN ('scheduled','sending','failed'))
       ORDER BY d.next_attempt_at,d.id
       FOR UPDATE OF d,s SKIP LOCKED LIMIT 1`,
    );
    const id = rows[0]?.id;
    if (!id) {
      await client.query("COMMIT");
      return null;
    }
    await client.query(
      `UPDATE scheduled_message_deliveries
       SET status='sending',attempts=attempts+1,updated_at=now() WHERE id=$1`,
      [id],
    );
    await client.query("COMMIT");
    return id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function logAttempt(
  client: PoolClient,
  scheduleId: number,
  deliveryId: number,
  status: string,
  detail: string,
  messageIds: number[] = [],
  ambiguous = false,
) {
  try {
    await client.query(
      `INSERT INTO scheduled_message_attempts
        (scheduled_message_id,delivery_id,status,detail,telegram_message_ids,ambiguous)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [scheduleId, deliveryId, status, detail.slice(0, 500), JSON.stringify(messageIds), ambiguous],
    );
  } catch (error) {
    logger.warn({ message: safeError(error) }, "Could not persist scheduled delivery attempt history");
  }
}

async function updateOneTimeParent(client: PoolClient, scheduleId: number) {
  const { rows } = await client.query<{
    schedule_type: string;
    status: string;
    scheduled_at: Date | null;
    pending: number;
    failed: number;
  }>(
    `SELECT s.schedule_type,s.status,s.scheduled_at,
       (SELECT count(*)::int FROM scheduled_message_deliveries d
        WHERE d.schedule_id=s.id AND d.occurrence_at=(
          SELECT max(latest.occurrence_at) FROM scheduled_message_deliveries latest WHERE latest.schedule_id=s.id
        ) AND d.status IN ('pending','sending','retrying','unknown')) AS pending,
       (SELECT count(*)::int FROM scheduled_message_deliveries d
        WHERE d.schedule_id=s.id AND d.occurrence_at=(
          SELECT max(latest.occurrence_at) FROM scheduled_message_deliveries latest WHERE latest.schedule_id=s.id
        ) AND d.status IN ('failed','cancelled')) AS failed
     FROM scheduled_messages s WHERE s.id=$1`,
    [scheduleId],
  );
  const summary = rows[0];
  if (
    !summary ||
    summary.status === "draft" ||
    summary.status === "cancelled" ||
    summary.pending > 0 ||
    (summary.schedule_type !== "once" && summary.scheduled_at !== null) ||
    (summary.schedule_type === "once" && summary.status !== "sending")
  ) return;
  const status = summary.failed > 0 ? "failed" : "sent";
  await client.query(
    `UPDATE scheduled_messages
     SET status=$2,sent_at=CASE WHEN $2='sent' THEN now() ELSE sent_at END,updated_at=now()
     WHERE id=$1 AND deleted_at IS NULL`,
    [scheduleId, status],
  );
}

export async function cleanupCompletedScheduledMedia(
  client: PoolClient,
  removeObject = deleteScheduledObject,
): Promise<void> {
  try {
    const { rows } = await client.query<{ object_path: string }>(
      `SELECT DISTINCT a.object_path
       FROM scheduled_message_attachments a
       JOIN scheduled_messages s ON s.id=a.scheduled_message_id
       WHERE s.status='sent' AND s.scheduled_at IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM scheduled_message_attachments other_a
           JOIN scheduled_messages other_s ON other_s.id=other_a.scheduled_message_id
           WHERE other_a.object_path=a.object_path
             AND other_s.deleted_at IS NULL
             AND (other_s.status<>'sent' OR other_s.scheduled_at IS NOT NULL)
         )`,
    );
    for (const { object_path: objectPath } of rows) {
      try {
        await removeObject(objectPath);
      } catch (error) {
        logger.warn({ message: safeError(error) }, "Could not clean up completed scheduled media");
      }
    }
  } catch (error) {
    logger.warn({ message: safeError(error) }, "Could not find completed scheduled media for cleanup");
  }
}

async function markDeliveryFailed(client: PoolClient, id: number, error: string) {
  const { rows } = await client.query<{ schedule_id: number }>(
    `UPDATE scheduled_message_deliveries
     SET status='failed',error=$2,updated_at=now() WHERE id=$1 RETURNING schedule_id`,
    [id, error],
  );
  const scheduleId = rows[0]?.schedule_id;
  if (scheduleId) await updateOneTimeParent(client, scheduleId);
}

async function sendClaimedDelivery(client: PoolClient, id: number) {
  const { rows } = await client.query<ScheduledRow>(
    `SELECT d.id,d.schedule_id,d.destination_id,d.destination_key,d.destination_name,d.status,d.attempts,
        s.max_attempts,s.content_kind,s.text,s.caption,s.link_url,s.schedule_type,s.time_zone,
        s.start_date,s.local_time,s.repeat_days,s.ends_on,s.scheduled_at,
        a.object_path,a.content_type,a.name AS filename,a.size
     FROM scheduled_message_deliveries d
     JOIN scheduled_messages s ON s.id=d.schedule_id
     LEFT JOIN LATERAL (
       SELECT object_path,content_type,name,size FROM scheduled_message_attachments
       WHERE scheduled_message_id=s.id ORDER BY sort_order,id LIMIT 1
     ) a ON true
     WHERE d.id=$1 AND s.deleted_at IS NULL`,
    [id],
  );
  const delivery = rows[0];
  if (!delivery) return;
  const scheduleId = delivery.schedule_id!;
  if (delivery.destination_id === null) {
    await markDeliveryFailed(client, id, "حُذفت قناة الوجهة بعد إنشاء الجدولة");
    await logAttempt(client, scheduleId, id, "failed", "حُذفت قناة الوجهة بعد إنشاء الجدولة");
    return;
  }
  const { rows: destinations } = await client.query<{ username: string; enabled: boolean }>(
    "SELECT username,enabled FROM destination_channels WHERE id=$1",
    [delivery.destination_id],
  );
  const destination = destinations[0];
  if (!destination || !destination.enabled) {
    await markDeliveryFailed(client, id, "قناة الوجهة محذوفة أو معطلة");
    await logAttempt(client, scheduleId, id, "failed", "قناة الوجهة محذوفة أو معطلة");
    return;
  }
  if (!sameTelegramUsername(destination.username, delivery.destination_key)) {
    await markDeliveryFailed(client, id, "تغير معرف قناة الوجهة بعد إنشاء الجدولة");
    await logAttempt(client, scheduleId, id, "failed", "تغير معرف قناة الوجهة بعد إنشاء الجدولة");
    return;
  }

  let attemptedTelegramSend = false;
  try {
    if (!process.env.BOT_TOKEN) throw new Error("BOT_TOKEN غير مُعدّ");
    attemptedTelegramSend = true;
    const result = await sendScheduledMessageWithApi(delivery, destination.username);
    const messageId = Number(result.message_id);
    await client.query(
      `UPDATE scheduled_message_deliveries
       SET status='sent',telegram_message_id=$2,error=NULL,updated_at=now()
       WHERE id=$1`,
      [id, messageId],
    );
    await logAttempt(client, scheduleId, id, "sent", "تم التسليم إلى Telegram", [messageId]);
    await updateOneTimeParent(client, scheduleId);
    await cleanupCompletedScheduledMedia(client);
    await audit("info", "scheduled-messages", `أُرسلت رسالة مجدولة إلى ${delivery.destination_name}`)
      .catch((error) => logger.warn({ message: safeError(error) }, "Could not write scheduled delivery audit"));
  } catch (error) {
    const message = safeError(error);
    if (error instanceof AmbiguousSendError) {
      await client.query(
        "UPDATE scheduled_message_deliveries SET status='unknown',error=$2,updated_at=now() WHERE id=$1",
        [id, message],
      );
      await logAttempt(client, scheduleId, id, "unknown", message, [], true);
      await audit("warning", "scheduled-messages", `نتيجة إرسال غير مؤكدة إلى ${delivery.destination_name}؛ أوقفنا الإعادة التلقائية`);
      return;
    }
    const maxAttempts = Math.min(MAX_ATTEMPTS, Number(delivery.max_attempts || MAX_ATTEMPTS));
    if (error instanceof TelegramApiError && error.code === 429 && delivery.attempts < maxAttempts) {
      const delay = Math.max(1, error.retryAfter);
      await client.query(
        `UPDATE scheduled_message_deliveries
         SET status='retrying',next_attempt_at=now()+($2::int * interval '1 second'),
             error=$3,updated_at=now() WHERE id=$1`,
        [id, delay, message],
      );
      await logAttempt(client, scheduleId, id, "retrying", message);
      return;
    }
    if (attemptedTelegramSend && !(error instanceof TelegramApiError)) {
      await client.query(
        "UPDATE scheduled_message_deliveries SET status='unknown',error=$2,updated_at=now() WHERE id=$1",
        [id, message],
      );
      await logAttempt(client, scheduleId, id, "unknown", message, [], true);
      await audit("warning", "scheduled-messages", `نتيجة إرسال غير مؤكدة إلى ${delivery.destination_name}؛ أوقفنا الإعادة التلقائية`);
      return;
    }
    if (!attemptedTelegramSend && delivery.attempts < maxAttempts) {
      const delay = Math.min(3600, 15 * 2 ** Math.max(0, delivery.attempts - 1));
      await client.query(
        `UPDATE scheduled_message_deliveries
         SET status='retrying',next_attempt_at=now()+($2::int * interval '1 second'),
             error=$3,updated_at=now() WHERE id=$1`,
        [id, delay, message],
      );
      await logAttempt(client, scheduleId, id, "retrying", message);
      return;
    }
    await markDeliveryFailed(client, id, message);
    await logAttempt(client, scheduleId, id, "failed", message);
    await audit("error", "scheduled-messages", `فشل إرسال رسالة مجدولة إلى ${delivery.destination_name}: ${message}`);
  }
}

async function tick() {
  if (!running || busy || Date.now() < retryAt) return;
  busy = true;
  try {
    if (!leader) {
      const connection = await pool.connect();
      const { rows } = await connection.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock($1,$2) AS acquired",
        [LOCK_NAMESPACE, LOCK_KEY],
      );
      if (!rows[0]?.acquired) {
        connection.release();
        scheduledWorkerState.status = "standby";
        return;
      }
      leader = connection;
      leader.on("error", () => {
        logger.fatal("Lost scheduled-message worker leadership; process must restart");
        process.exit(1);
      });
      const { rows: interrupted } = await leader.query<{ id: number; schedule_id: number }>(
        `UPDATE scheduled_message_deliveries d SET status='unknown',
          error='توقفت الخدمة أثناء الإرسال؛ تحقق من القناة قبل إعادة المحاولة',
          updated_at=now()
         FROM scheduled_messages s
         WHERE s.id=d.schedule_id AND s.deleted_at IS NULL AND d.status='sending'
         RETURNING d.id,d.schedule_id`,
      );
      for (const row of interrupted) {
        await logAttempt(
          leader,
          row.schedule_id,
          row.id,
          "unknown",
          "توقفت الخدمة أثناء الإرسال؛ تحقق من القناة قبل إعادة المحاولة",
          [],
          true,
        );
      }
    }

    await leader.query("SELECT 1");
    if (Date.now() - lastMediaCleanupAt >= 60_000) {
      lastMediaCleanupAt = Date.now();
      await cleanupCompletedScheduledMedia(leader);
    }
    await enqueueDueSchedule(leader, new Date());
    const deliveryId = await claimNextDelivery(leader);
    if (deliveryId) await sendClaimedDelivery(leader, deliveryId);
    Object.assign(scheduledWorkerState, {
      status: "running",
      detail: "عامل الجدولة متصل ويعالج الرسائل المستحقة",
      checkedAt: new Date().toISOString(),
    });
    retryAt = 0;
  } catch (error) {
    retryAt = Date.now() + 30_000;
    Object.assign(scheduledWorkerState, {
      status: "error",
      detail: safeError(error),
      checkedAt: new Date().toISOString(),
    });
    logger.error({ message: safeError(error) }, "Scheduled-message worker tick failed");
  } finally {
    busy = false;
  }
}

export function startScheduledWorker() {
  if (running) return;
  running = true;
  scheduledWorkerState.status = "starting";
  scheduledWorkerState.detail = "يبدأ عامل الرسائل المجدولة";
  interval = setInterval(() => void tick(), POLL_INTERVAL_MS);
  void tick();
}

export async function stopScheduledWorker() {
  running = false;
  if (interval) clearInterval(interval);
  while (busy) await new Promise((resolve) => setTimeout(resolve, 200));
  if (leader) {
    await leader.query("SELECT pg_advisory_unlock($1,$2)", [LOCK_NAMESPACE, LOCK_KEY]);
    leader.release();
    leader = undefined;
  }
  scheduledWorkerState.status = "stopped";
  scheduledWorkerState.detail = "عامل الرسائل المجدولة متوقف";
  scheduledWorkerState.checkedAt = new Date().toISOString();
}
