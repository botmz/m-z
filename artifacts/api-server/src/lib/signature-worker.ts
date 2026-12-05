import type { PoolClient } from "@workspace/db";
import { audit, pool, safeError, settings } from "./store";
import { AmbiguousSendError, botApi, TelegramApiError } from "./telegram-bot";
import { logger } from "./logger";
import { normalizeRouteContentSettings } from "./route-content";
import { downloadScheduledMedia } from "./scheduled-storage";

const SIGNATURE_INTERVAL = 5;

export async function recordCompletedDeliverySignature(
  client: PoolClient,
  destinationId: number,
  deliveryId: number,
) {
  const { rows } = await client.query(
    `SELECT d.config AS destination_config,r.content_settings,
      ps.destination_id AS periodic_destination_id,ps.enabled AS periodic_enabled,
      ps.count_every,ps.text AS periodic_text,ps.photo_object_path,ps.photo_mime_type,
      ps.photo_filename,ps.photo_size,ps.link_url
     FROM destination_channels d
     JOIN message_deliveries md ON md.destination_id=d.id AND md.id=$2
     JOIN messages m ON m.id=md.message_id
     JOIN routing_rules r ON r.destination_id=d.id AND r.source_id=m.source_id
     LEFT JOIN destination_periodic_signatures ps ON ps.destination_id=d.id
     WHERE d.id=$1 LIMIT 1`,
    [destinationId, deliveryId],
  );
  const route = rows[0];
  if (!route) return;

  const destinationConfig = route.destination_config && typeof route.destination_config === "object"
    ? route.destination_config as Record<string, unknown>
    : {};
  const hasPeriodicSettings = route.periodic_destination_id !== null && route.periodic_destination_id !== undefined;
  let signatureText: string;
  let countEvery: number;
  let photoObjectPath: string | null;
  let photoMimeType: string | null;
  let photoFilename: string | null;
  let photoSize: number | null;
  let linkUrl: string | null;
  if (hasPeriodicSettings) {
    if (!route.periodic_enabled) return;
    signatureText = typeof route.periodic_text === "string" ? route.periodic_text : "";
    countEvery = Number(route.count_every);
    photoObjectPath = typeof route.photo_object_path === "string" ? route.photo_object_path : null;
    photoMimeType = typeof route.photo_mime_type === "string" ? route.photo_mime_type : null;
    photoFilename = typeof route.photo_filename === "string" ? route.photo_filename : null;
    photoSize = route.photo_size === null ? null : Number(route.photo_size);
    linkUrl = typeof route.link_url === "string" ? route.link_url : null;
  } else {
    // Preserve the previous behavior until the owner explicitly saves a
    // destination in the new periodic-signature controls.
    signatureText = typeof destinationConfig.suffix === "string" ? destinationConfig.suffix : "";
    const signatureEnabled = typeof destinationConfig.signatureEnabled === "boolean"
      ? destinationConfig.signatureEnabled
      : Boolean(signatureText);
    if (!signatureEnabled || !signatureText || !normalizeRouteContentSettings(route.content_settings).showSignature) return;
    countEvery = SIGNATURE_INTERVAL;
    photoObjectPath = null;
    photoMimeType = null;
    photoFilename = null;
    photoSize = null;
    linkUrl = null;
  }
  if (!Number.isInteger(countEvery) || countEvery < 1 || (!signatureText && !photoObjectPath && !linkUrl)) return;

  await client.query(
    `INSERT INTO destination_signature_state(destination_id) VALUES($1)
     ON CONFLICT(destination_id) DO NOTHING`,
    [destinationId],
  );
  const state = await client.query(
    `SELECT messages_since_last_signature FROM destination_signature_state
     WHERE destination_id=$1 FOR UPDATE`,
    [destinationId],
  );
  const nextCount = Number(state.rows[0].messages_since_last_signature) + 1;
  if (nextCount < countEvery) {
    await client.query(
      `UPDATE destination_signature_state
       SET messages_since_last_signature=$2,updated_at=now() WHERE destination_id=$1`,
      [destinationId, nextCount],
    );
    return;
  }

  await client.query(
    `UPDATE destination_signature_state
     SET messages_since_last_signature=0,updated_at=now() WHERE destination_id=$1`,
    [destinationId],
  );
  await client.query(
    `INSERT INTO destination_signature_outbox(
      destination_id,trigger_delivery_id,text,photo_object_path,photo_mime_type,
      photo_filename,photo_size,link_url
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT(trigger_delivery_id) DO NOTHING`,
    [destinationId, deliveryId, signatureText, photoObjectPath, photoMimeType, photoFilename, photoSize, linkUrl],
  );
}

export async function recoverInterruptedSignatures() {
  const { rowCount } = await pool.query(
    `UPDATE destination_signature_outbox
     SET status='unknown',error='توقفت الخدمة أثناء إرسال التوقيع؛ لا إعادة تلقائية لتجنب التكرار',updated_at=now()
     WHERE status='sending'`,
  );
  if (rowCount) {
    await audit("warning", "signature", `تم إيقاف ${rowCount} إرسال توقيع غير مؤكد بعد إعادة تشغيل العامل`);
  }
}

export async function processPendingSignature({
  api = botApi,
  downloadMedia = downloadScheduledMedia,
}: {
  api?: typeof botApi;
  downloadMedia?: typeof downloadScheduledMedia;
} = {}): Promise<boolean> {
  const { rows } = await pool.query(
    `WITH candidate AS (
       SELECT queued.id,queued.destination_id
       FROM destination_signature_outbox queued
       JOIN destination_channels d ON d.id=queued.destination_id
       LEFT JOIN destination_periodic_signatures ps ON ps.destination_id=d.id
       WHERE queued.status IN ('pending','retrying')
         AND queued.next_attempt_at<=now()
         AND d.enabled
         AND (ps.destination_id IS NULL OR ps.enabled)
       ORDER BY queued.id
       FOR UPDATE OF queued SKIP LOCKED
       LIMIT 1
     )
     UPDATE destination_signature_outbox o
     SET status='sending',attempts=o.attempts+1,error=NULL,updated_at=now(),
       text=CASE WHEN ps.destination_id IS NULL THEN o.text ELSE ps.text END,
       photo_object_path=CASE WHEN ps.destination_id IS NULL THEN o.photo_object_path ELSE ps.photo_object_path END,
       photo_mime_type=CASE WHEN ps.destination_id IS NULL THEN o.photo_mime_type ELSE ps.photo_mime_type END,
       photo_filename=CASE WHEN ps.destination_id IS NULL THEN o.photo_filename ELSE ps.photo_filename END,
       photo_size=CASE WHEN ps.destination_id IS NULL THEN o.photo_size ELSE ps.photo_size END,
       link_url=CASE WHEN ps.destination_id IS NULL THEN o.link_url ELSE ps.link_url END
     FROM candidate c
     JOIN destination_channels d ON d.id=c.destination_id
     LEFT JOIN destination_periodic_signatures ps ON ps.destination_id=c.destination_id
     WHERE o.id=c.id
       AND o.status IN ('pending','retrying')
       AND d.enabled
       AND (ps.destination_id IS NULL OR ps.enabled)
     RETURNING o.id,o.destination_id,o.text,o.photo_object_path,o.photo_mime_type,
       o.photo_filename,o.photo_size,o.link_url,o.attempts`,
  );
  const event = rows[0];
  if (!event) return false;

  try {
    const destination = await pool.query(
      "SELECT username FROM destination_channels WHERE id=$1",
      [event.destination_id],
    );
    if (!destination.rows[0]) {
      await pool.query(
        "UPDATE destination_signature_outbox SET status='failed',error=$2,updated_at=now() WHERE id=$1",
        [event.id, "الوجهة غير موجودة"],
      );
      return true;
    }
    let response: { message_id: number };
    if (event.photo_object_path) {
      if (!event.photo_mime_type || !event.photo_filename || !event.photo_size) {
        throw new TelegramApiError("بيانات صورة التوقيع غير مكتملة", 400);
      }
      const image = await downloadMedia(
        event.photo_object_path,
        event.photo_mime_type,
        Number(event.photo_size),
      );
      const form = new FormData();
      form.set("chat_id", destination.rows[0].username);
      form.set("photo", new Blob([new Uint8Array(image)], { type: event.photo_mime_type }), event.photo_filename);
      if (event.text) form.set("caption", event.text);
      if (event.link_url) {
        form.set("reply_markup", JSON.stringify({
          inline_keyboard: [[{ text: "فتح الرابط", url: event.link_url }]],
        }));
      }
      response = await api("sendPhoto", form);
    } else {
      const text = event.text || (event.link_url ? "افتح الرابط المرفق" : "");
      response = await api("sendMessage", {
        chat_id: destination.rows[0].username,
        text,
        link_preview_options: { is_disabled: true },
        ...(event.link_url ? {
          reply_markup: { inline_keyboard: [[{ text: "فتح الرابط", url: event.link_url }]] },
        } : {}),
      });
    }
    await pool.query(
      `UPDATE destination_signature_outbox
       SET status='sent',telegram_message_id=$2,error=NULL,updated_at=now() WHERE id=$1`,
      [event.id, response.message_id],
    );
    await audit("info", "signature", `تم إرسال توقيع دوري إلى ${destination.rows[0].username}`);
    return true;
  } catch (error) {
    const config = await settings();
    const ambiguous = error instanceof AmbiguousSendError || !(error instanceof TelegramApiError);
    const permanent = error instanceof TelegramApiError && [400, 401, 403, 404].includes(error.code);
    const status = ambiguous ? "unknown" : permanent || event.attempts >= config.maxAttempts ? "failed" : "retrying";
    const retryAfter = error instanceof TelegramApiError ? error.retryAfter : 0;
    const delaySeconds = retryAfter > 0
      ? retryAfter + 1
      : Math.min(3600, 15 * 2 ** Math.max(0, event.attempts - 1));
    const detail = ambiguous
      ? "حالة إرسال التوقيع غير مؤكدة؛ لا إعادة تلقائية لتجنب التكرار. تحقق من القناة قبل التدخل اليدوي."
      : safeError(error);
    await pool.query(
      `UPDATE destination_signature_outbox
       SET status=$2,error=$3,next_attempt_at=now()+$4*interval '1 second',updated_at=now()
       WHERE id=$1`,
      [event.id, status, detail, delaySeconds],
    );
    logger.error({ error: detail, signatureEventId: event.id }, "Periodic signature delivery failed");
    return true;
  }
}
