import type { PoolClient } from "@workspace/db";
import { audit, pool, safeError, settings } from "./store";
import { AmbiguousSendError, botApi, TelegramApiError } from "./telegram-bot";
import { logger } from "./logger";
import { normalizeRouteContentSettings } from "./route-content";

const SIGNATURE_INTERVAL = 5;

export async function recordCompletedDeliverySignature(
  client: PoolClient,
  destinationId: number,
  deliveryId: number,
) {
  const { rows } = await client.query(
    `SELECT d.config AS destination_config,r.content_settings
     FROM destination_channels d
     JOIN message_deliveries md ON md.destination_id=d.id AND md.id=$2
     JOIN messages m ON m.id=md.message_id
     JOIN routing_rules r ON r.destination_id=d.id AND r.source_id=m.source_id
     WHERE d.id=$1 LIMIT 1`,
    [destinationId, deliveryId],
  );
  const route = rows[0];
  if (!route) return;

  const destinationConfig = route.destination_config && typeof route.destination_config === "object"
    ? route.destination_config as Record<string, unknown>
    : {};
  const signatureText = typeof destinationConfig.suffix === "string" ? destinationConfig.suffix : "";
  const signatureEnabled = typeof destinationConfig.signatureEnabled === "boolean"
    ? destinationConfig.signatureEnabled
    : Boolean(signatureText);
  if (!signatureEnabled || !signatureText || !normalizeRouteContentSettings(route.content_settings).showSignature) return;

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
  if (nextCount < SIGNATURE_INTERVAL) {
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
    `INSERT INTO destination_signature_outbox(destination_id,trigger_delivery_id,text)
     VALUES($1,$2,$3) ON CONFLICT(trigger_delivery_id) DO NOTHING`,
    [destinationId, deliveryId, signatureText],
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
}: { api?: typeof botApi } = {}): Promise<boolean> {
  const { rows } = await pool.query(
    `UPDATE destination_signature_outbox o
     SET status='sending',attempts=o.attempts+1,error=NULL,updated_at=now()
     WHERE o.id=(
       SELECT candidate.id FROM destination_signature_outbox candidate
       JOIN destination_channels d ON d.id=candidate.destination_id
       WHERE candidate.status IN ('pending','retrying')
         AND candidate.next_attempt_at<=now() AND d.enabled
       ORDER BY candidate.id
       FOR UPDATE OF candidate SKIP LOCKED LIMIT 1
     )
     AND o.status IN ('pending','retrying')
     RETURNING o.id,o.destination_id,o.text,o.attempts`,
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
    const response = await api("sendMessage", {
      chat_id: destination.rows[0].username,
      text: event.text,
      link_preview_options: { is_disabled: true },
    });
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
