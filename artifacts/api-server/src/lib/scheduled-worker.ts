import type { PoolClient } from "@workspace/db";
import { pool, audit, safeError, sameTelegramUsername } from "./store";
import {
  AmbiguousSendError,
  botApi,
  TelegramApiError,
} from "./telegram-bot";
import { downloadScheduledMedia } from "./scheduled-storage";
import { nextScheduleOccurrence } from "./scheduled-time";
import { logger } from "./logger";

const LOCK_NAMESPACE = 128006;
const LOCK_KEY = 2;
const MAX_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 2_000;

type ScheduledRow = {
  id: number;
  content_kind: "text" | "photo" | "video" | "link";
  text: string;
  link_url: string | null;
  media_object_path: string | null;
  media_mime_type: string | null;
  media_filename: string | null;
  media_size: number | null;
  schedule_type: "once" | "daily" | "weekly";
  timezone: string;
  start_date: string | Date;
  local_time: string;
  repeat_days: number[];
  ends_on: string | Date | null;
  next_run_at: Date;
  destination_id: number | null;
  destination_key: string;
  destination_name: string;
  status: string;
  attempts: number;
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
  "content_kind" | "text" | "link_url" | "media_object_path" | "media_mime_type" | "media_filename" | "media_size"
>;

export async function buildScheduledTelegramRequest(
  schedule: ScheduledPayloadInput,
  destinationUsername: string,
  loadMedia = downloadScheduledMedia,
): Promise<{ method: "sendMessage" | "sendPhoto" | "sendVideo"; body: Record<string, unknown> | FormData }> {
  if (schedule.content_kind === "photo" || schedule.content_kind === "video") {
    if (!schedule.media_object_path || !schedule.media_mime_type) {
      throw new Error("ملف الرسالة المجدولة غير موجود");
    }
    const buffer = await loadMedia(schedule.media_object_path, schedule.media_mime_type, schedule.media_size);
    const form = new FormData();
    form.append("chat_id", destinationUsername);
    const file = new Blob([new Uint8Array(buffer)], { type: schedule.media_mime_type });
    const filename = (schedule.media_filename ?? "media").replace(/[^\p{L}\p{N}._ ()-]/gu, "_");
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

async function enqueueDueSchedule(client: PoolClient, now: Date): Promise<boolean> {
  await client.query("BEGIN");
  try {
    const { rows } = await client.query<ScheduledRow>(
      `SELECT * FROM scheduled_messages
       WHERE status='scheduled' AND next_run_at<=$1
       ORDER BY next_run_at,id FOR UPDATE SKIP LOCKED LIMIT 1`,
      [now],
    );
    const schedule = rows[0];
    if (!schedule) {
      await client.query("COMMIT");
      return false;
    }

    const occurrenceAt = schedule.next_run_at;
    const { rows: targets } = await client.query(
      `SELECT destination_id,destination_key,destination_name
       FROM scheduled_message_targets WHERE schedule_id=$1 ORDER BY id`,
      [schedule.id],
    );
    for (const target of targets) {
      await client.query(
        `INSERT INTO scheduled_message_deliveries
          (schedule_id,destination_id,destination_key,destination_name,occurrence_at,manual,status,next_attempt_at)
         VALUES($1,$2,$3,$4,$5,false,'pending',now())
         ON CONFLICT(schedule_id,occurrence_at,destination_key) DO NOTHING`,
        [schedule.id, target.destination_id, target.destination_key, target.destination_name, occurrenceAt],
      );
    }

    const next = schedule.schedule_type === "once" ? null : nextScheduleOccurrence({
      scheduleType: schedule.schedule_type,
      timezone: schedule.timezone,
      startDate: localDate(schedule.start_date),
      localTime: schedule.local_time,
      repeatDays: schedule.repeat_days ?? [],
      endsOn: schedule.ends_on ? localDate(schedule.ends_on) : null,
    }, now);
    await client.query(
      `UPDATE scheduled_messages
       SET status=$2,next_run_at=COALESCE($3,next_run_at),last_run_at=$4,updated_at=now()
       WHERE id=$1`,
      [schedule.id, next ? "scheduled" : "completed", next, occurrenceAt],
    );
    if (!targets.length) {
      await audit("error", "scheduled-messages", `لم تُرسل الرسالة المجدولة رقم ${schedule.id}: لا توجد وجهة محفوظة`);
    }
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
         AND (d.manual=true OR s.status='scheduled')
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

async function markDeliveryFailed(client: PoolClient, id: number, error: string) {
  await client.query(
    "UPDATE scheduled_message_deliveries SET status='failed',error=$2,updated_at=now() WHERE id=$1",
    [id, error],
  );
}

async function sendClaimedDelivery(client: PoolClient, id: number) {
  const { rows } = await client.query<ScheduledRow>(
    `SELECT d.id,d.destination_id,d.destination_key,d.destination_name,d.status,d.attempts,
        s.content_kind,s.text,s.link_url,s.media_object_path,s.media_mime_type,s.media_filename,s.media_size,
        s.schedule_type,s.timezone,s.start_date,s.local_time,s.repeat_days,s.ends_on,s.next_run_at
     FROM scheduled_message_deliveries d
     JOIN scheduled_messages s ON s.id=d.schedule_id
     WHERE d.id=$1`,
    [id],
  );
  const delivery = rows[0];
  if (!delivery) return;
  if (delivery.destination_id === null) {
    await markDeliveryFailed(client, id, "حُذفت قناة الوجهة بعد إنشاء الجدولة");
    return;
  }
  const { rows: destinations } = await client.query<{ username: string; enabled: boolean }>(
    "SELECT username,enabled FROM destination_channels WHERE id=$1",
    [delivery.destination_id],
  );
  const destination = destinations[0];
  if (!destination || !destination.enabled) {
    await markDeliveryFailed(client, id, "قناة الوجهة محذوفة أو معطلة");
    return;
  }
  if (!sameTelegramUsername(destination.username, delivery.destination_key)) {
    await markDeliveryFailed(client, id, "تغير معرف قناة الوجهة بعد إنشاء الجدولة");
    return;
  }

  let attemptedTelegramSend = false;
  try {
    if (!process.env.BOT_TOKEN) throw new Error("BOT_TOKEN غير مُعدّ");
    attemptedTelegramSend = true;
    const result = await sendScheduledMessageWithApi(delivery, destination.username);
    await client.query(
      `UPDATE scheduled_message_deliveries
       SET status='sent',telegram_message_id=$2,error=NULL,updated_at=now()
       WHERE id=$1`,
      [id, Number(result.message_id)],
    );
    await audit("info", "scheduled-messages", `أُرسلت رسالة مجدولة إلى ${delivery.destination_name}`)
      .catch((error) => logger.warn({ message: safeError(error) }, "Could not write scheduled delivery audit"));
  } catch (error) {
    const message = safeError(error);
    if (error instanceof AmbiguousSendError) {
      await client.query(
        "UPDATE scheduled_message_deliveries SET status='unknown',error=$2,updated_at=now() WHERE id=$1",
        [id, message],
      );
      await audit("warning", "scheduled-messages", `نتيجة إرسال غير مؤكدة إلى ${delivery.destination_name}؛ أوقفنا الإعادة التلقائية`);
      return;
    }
    if (error instanceof TelegramApiError && error.code === 429 && delivery.attempts < MAX_ATTEMPTS) {
      const delay = Math.max(1, error.retryAfter);
      await client.query(
        `UPDATE scheduled_message_deliveries
         SET status='retrying',next_attempt_at=now()+($2::int * interval '1 second'),
             error=$3,updated_at=now() WHERE id=$1`,
        [id, delay, message],
      );
      return;
    }
    if (attemptedTelegramSend && !(error instanceof TelegramApiError)) {
      await client.query(
        "UPDATE scheduled_message_deliveries SET status='unknown',error=$2,updated_at=now() WHERE id=$1",
        [id, message],
      );
      await audit("warning", "scheduled-messages", `نتيجة إرسال غير مؤكدة إلى ${delivery.destination_name}؛ أوقفنا الإعادة التلقائية`);
      return;
    }
    if (!attemptedTelegramSend && delivery.attempts < MAX_ATTEMPTS) {
      const delay = Math.min(3600, 15 * 2 ** Math.max(0, delivery.attempts - 1));
      await client.query(
        `UPDATE scheduled_message_deliveries
         SET status='retrying',next_attempt_at=now()+($2::int * interval '1 second'),
             error=$3,updated_at=now() WHERE id=$1`,
        [id, delay, message],
      );
      return;
    }
    await markDeliveryFailed(client, id, message);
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
      await leader.query(
        `UPDATE scheduled_message_deliveries SET status='unknown',
          error='توقفت الخدمة أثناء الإرسال؛ تحقق من القناة قبل إعادة المحاولة',
          updated_at=now() WHERE status='sending'`,
      );
    }

    await leader.query("SELECT 1");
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
