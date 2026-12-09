import { pool, getSetting, setSetting, settings, audit, safeError, channel, sameTelegramUsername, claimDelivery } from "./store";
import { connectReader, readerConnected, readerState, catchUp, downloadSourceMedia, sourceMessageMediaKind } from "./telegram-reader";
import { botApi, botState, testBot, TelegramApiError, AmbiguousSendError } from "./telegram-bot";
import { compose, createSendPlan, isBotTestMessage, savedPlanDisposition, savedPlanNeedsLinkRefresh, CURRENT_LINK_POLICY_VERSION } from "./composition";
import { refreshPrices } from "./market";
import { logger } from "./logger";
import { resolveWorkerHealth, type WorkerHeartbeat } from "./worker-health";
import { normalizeRouteContentSettings, routeContentSettingsKey, routeAllowsMedia, isRouteMessageExcluded } from "./route-content";
import { processPendingSignature, recordCompletedDeliverySignature, recoverInterruptedSignatures } from "./signature-worker";
import { translateMessageToArabic, TranslationEngineError, translationMemoryCacheStats } from "./translation";
import { recordQueueMetric, takeQueueMetricSnapshot } from "./queue-metrics";
import type { PoolClient } from "@workspace/db";

let loopBusy = false;
let running = false;
let leader: PoolClient | undefined;
let interval: ReturnType<typeof setInterval> | undefined;
let lastReaderCheck = 0, lastCatchUp = 0, lastBotCheck = 0;
let blockedUntil = 0;
let lastRuntimeMetrics = 0;
let metricsWindowStartedAt = Date.now();
let previousNodeCpu = process.cpuUsage();
const DEFAULT_TRANSLATION_HOLD_MINUTES = 30;
const TRANSLATION_RETRY_DELAYS_SECONDS = [15, 30, 60, 120, 300] as const;
export const workerState = { status: "stopped", detail: "عامل المعالجة متوقف", checkedAt: null as string | null };
type Part = { method: "sendMessage" | "sendPhoto" | "sendVideo" | "sendMedia"; text: string; html?: string; hideSourceLink?: boolean; removeLinks?: boolean; linkPolicyVersion?: number; contentSettingsHash?: string };

function translationHoldMs(): number {
  const raw = process.env.TRANSLATION_HOLD_MINUTES;
  if (raw === undefined || !raw.trim()) return DEFAULT_TRANSLATION_HOLD_MINUTES * 60_000;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 10_080) {
    logger.warn({ configuredValue: raw }, "Invalid TRANSLATION_HOLD_MINUTES; using the 30-minute default");
    return DEFAULT_TRANSLATION_HOLD_MINUTES * 60_000;
  }
  return minutes * 60_000;
}

async function firstDeliveryAttemptAt(deliveryId: number): Promise<number | null> {
  const { rows } = await pool.query(
    `SELECT min(created_at) AS first_attempt
     FROM delivery_attempts
     WHERE delivery_id=$1 AND status='processing'`,
    [deliveryId],
  );
  const value = rows[0]?.first_attempt;
  return value ? new Date(value).getTime() : null;
}

export async function recoverInterruptedDeliveries(deliveryIds?: number[]) {
  if (deliveryIds?.length === 0) return;
  const filter = deliveryIds ? " AND id=ANY($1::int[])" : "";
  const parameters = deliveryIds ? [deliveryIds] : [];
  const uncertain = await pool.query(`UPDATE message_deliveries SET status='unknown',
    error='توقفت الخدمة أثناء إرسال غير مؤكد؛ يلزم تحقق يدوي لمنع التكرار',updated_at=now()
    WHERE status='sending'${filter} RETURNING id`, parameters);
  const retrying = await pool.query(`UPDATE message_deliveries SET status='retrying',next_attempt_at=now(),updated_at=now()
    WHERE status='processing'${filter} RETURNING id`, parameters);
  if (uncertain.rowCount || retrying.rowCount) {
    logger.warn({
      uncertainSends: uncertain.rowCount ?? 0,
      recoveredProcessing: retrying.rowCount ?? 0,
    }, "Recovered persisted deliveries after worker restart");
  }
}

async function reportRuntimeMetrics(now: number) {
  if (now - lastRuntimeMetrics < 5 * 60_000) return;
  try {
    const queue = await pool.query(`SELECT status,count(*)::int AS count FROM message_deliveries
      WHERE status IN ('pending','retrying','processing','sending','unknown') GROUP BY status`);
    const counters = takeQueueMetricSnapshot();
    const queueCounts = Object.fromEntries(queue.rows.map((row: { status: string; count: number }) => [row.status, row.count]));
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const nodeCpuSinceLastReport = {
      userMs: Math.max(0, cpu.user - previousNodeCpu.user) / 1000,
      systemMs: Math.max(0, cpu.system - previousNodeCpu.system) / 1000,
    };
    previousNodeCpu = cpu;
    const translationServiceConfigured = Boolean(
      process.env.TRANSLATE_API_URL?.trim(),
    );
    logger.info({
      windowSeconds: Math.max(1, Math.round((now - metricsWindowStartedAt) / 1000)),
      ...counters,
      queue: queueCounts,
      memory: {
        nodeRssMB: Math.round(memory.rss / 1024 / 1024),
        nodeHeapUsedMB: Math.round(memory.heapUsed / 1024 / 1024),
      },
      cpu: { node: nodeCpuSinceLastReport },
      translationServiceConfigured,
      translationCache: translationMemoryCacheStats(),
    }, "Five-minute Telegram queue and resource summary");
    lastRuntimeMetrics = now;
    metricsWindowStartedAt = now;
  } catch (error) {
    lastRuntimeMetrics = now - 5 * 60_000;
    logger.warn({ message: safeError(error) }, "Could not collect periodic queue metrics");
  }
}

export async function getWorkerHealth() {
  const [enabled, heartbeat] = await Promise.all([
    getSetting("worker_enabled", false),
    getSetting<WorkerHeartbeat | null>("worker_heartbeat", null),
  ]);
  const health = resolveWorkerHealth(heartbeat, enabled, Date.now());

  if (health.status === "stale") {
    const alertKey = JSON.stringify(heartbeat?.checkedAt ?? "missing");
    const { rows } = await pool.query(
      `INSERT INTO app_settings(key,value) VALUES('worker_stale_alert',$1::jsonb)
       ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value
       WHERE app_settings.value IS DISTINCT FROM EXCLUDED.value
       RETURNING key`,
      [alertKey],
    );
    if (rows.length) await audit("warning", "worker", health.detail);
  } else {
    await pool.query(
      `INSERT INTO app_settings(key,value) VALUES('worker_stale_alert','null'::jsonb)
       ON CONFLICT(key) DO UPDATE SET value='null'::jsonb
       WHERE app_settings.value IS DISTINCT FROM 'null'::jsonb`,
    );
  }
  return health;
}

export async function processDelivery(id: number, {
  api = botApi,
  workerEnabled = () => getSetting("worker_enabled", false),
  translate = translateMessageToArabic,
}: {
  api?: typeof botApi;
  workerEnabled?: () => Promise<boolean>;
  translate?: typeof translateMessageToArabic;
} = {}) {
  const { rows } = await pool.query(`SELECT d.*,m.source_id,m.source_key,m.telegram_message_id,m.text,m.has_photo,m.media_kind,
      m.media_data,m.media_mime_type,m.media_filename,m.entities
    FROM message_deliveries d JOIN messages m ON m.id=d.message_id WHERE d.id=$1`, [id]);
  const delivery = rows[0];
  if (!delivery || !delivery.source_id || !delivery.destination_id) {
    await pool.query("UPDATE message_deliveries SET status='held',error=$2,updated_at=now() WHERE id=$1", [id, "المصدر أو الوجهة محذوف"]);
    return;
  }
  const source = await channel(delivery.source_id);
  const destination = await channel(-delivery.destination_id);
  if (!sameTelegramUsername(source.username, delivery.source_key) || !sameTelegramUsername(destination.username, delivery.destination_key)) {
    await pool.query("UPDATE message_deliveries SET status='held',error=$2,updated_at=now() WHERE id=$1", [id, "تغير معرف القناة بعد استقبال الرسالة؛ أُوقف الإرسال لحماية الوجهة"]);
    return;
  }
  const route = await pool.query("SELECT hide_source_link,content_settings FROM routing_rules WHERE source_id=$1 AND destination_id=$2", [delivery.source_id, delivery.destination_id]);
  if (!source.enabled || !destination.enabled || !route.rows.length) {
    await pool.query("UPDATE message_deliveries SET status='held',error=$2,updated_at=now() WHERE id=$1", [id, "المصدر أو الوجهة معطل أو لم تعد قاعدة الربط موجودة"]);
    return;
  }
  const hideSourceLink = Boolean(route.rows[0].hide_source_link);
  const routeContent = normalizeRouteContentSettings(route.rows[0].content_settings, !source.skipMessagesWithLinks);
  const contentSettingsHash = routeContentSettingsKey(routeContent);
  const removeLinks = !routeContent.showLinks;
  const config = await settings();
  const sentIds: number[] = delivery.telegram_message_ids ?? [];
  let attemptedSend = false;
  try {
    if (!await claimDelivery(id)) return;
    if (isBotTestMessage(delivery.text ?? "")) {
      const reason = "تم تجاوز رسالة اختبار البوت؛ لن تُرسل إلى الوجهة.";
      await pool.query("UPDATE message_deliveries SET status='skipped',error=$2,updated_at=now() WHERE id=$1", [id, reason]);
      await pool.query("INSERT INTO delivery_attempts(delivery_id,status,detail) VALUES($1,'skipped',$2)", [id, reason]);
      await audit("warning", "delivery", reason);
      return;
    }
    if (isRouteMessageExcluded(delivery.text ?? "", routeContent)) {
      const hasSentParts = sentIds.length > 0;
      const status = hasSentParts ? "held" : "skipped";
      const reason = hasSentParts
        ? "أُوقف استكمال الرسالة بعد استثناء نصها لهذا المسار؛ لا يمكن سحب الأجزاء المنشورة تلقائياً."
        : "تم تجاوز الرسالة لأن نصها الكامل مستثنى لهذا المسار.";
      await pool.query("UPDATE message_deliveries SET status=$2,error=$3,updated_at=now() WHERE id=$1", [id, status, reason]);
      await pool.query("INSERT INTO delivery_attempts(delivery_id,status,detail) VALUES($1,$2,$3)", [id, status, reason]);
      await audit("warning", "delivery", `تم تجاوز رسالة مستثناة للمسار من ${source.username} إلى ${destination.username}`);
      return;
    }
    delivery.attempts += 1;
    await pool.query("INSERT INTO delivery_attempts(delivery_id,status,detail) VALUES($1,'processing',$2)", [id, `محاولة ${delivery.attempts}`]);
    let plan: Part[] | null = Array.isArray(delivery.send_plan) ? delivery.send_plan : null;
    if (plan?.length) {
      const disposition = savedPlanDisposition(delivery.translation_status, sentIds.length);
      if (disposition === "hold") {
        const reason = "تحتوي خطة قديمة أُرسل جزء منها على نص محوّل؛ أُوقف الاستكمال لمنع إرسال محتوى مختلف أو مكرر.";
        await pool.query("UPDATE message_deliveries SET status='held',error=$2,updated_at=now() WHERE id=$1", [id, reason]);
        await pool.query("INSERT INTO delivery_attempts(delivery_id,status,detail) VALUES($1,'held',$2)", [id, reason]);
        await audit("warning", "delivery", reason);
        return;
      }
      if (disposition === "rebuild") plan = null;
    }
    if (plan?.length && (
      Boolean(plan[0]?.hideSourceLink) !== hideSourceLink ||
      Boolean(plan[0]?.removeLinks) !== removeLinks ||
      (removeLinks && plan.some((part) => savedPlanNeedsLinkRefresh(true, part.linkPolicyVersion))) ||
      plan.some((part) => part.contentSettingsHash !== contentSettingsHash)
    )) {
      if (sentIds.length) {
        const reason = "تغيرت معالجة الروابط بعد إرسال جزء من الرسالة؛ أُوقف الاستكمال لتجنب ظهور رابط أو تكرار محتوى";
        await pool.query("UPDATE message_deliveries SET status='held',error=$2,updated_at=now() WHERE id=$1", [id, reason]);
        await pool.query("INSERT INTO delivery_attempts(delivery_id,status,detail) VALUES($1,'held',$2)", [id, reason]);
        return;
      }
      plan = null;
    }
    if (!plan) {
      const shouldTranslate = [
        "pending_translation",
        "translated_mymemory",
        "translated_argos",
        "translated_libretranslate",
        "unchanged_arabic",
        "unchanged_unsupported_language",
        "original_fallback",
      ].includes(delivery.translation_status);
      let translation = null as Awaited<ReturnType<typeof translate>> | null;
      let originalFallbackReason: string | null = null;
      if (shouldTranslate && routeContent.showText && delivery.text) {
        logger.info({ deliveryId: id, messageId: delivery.message_id }, "Starting LibreTranslate request");
        const holdMs = translationHoldMs();
        const firstAttemptAt = await firstDeliveryAttemptAt(id);
        const holdExpired = firstAttemptAt !== null && Date.now() - firstAttemptAt >= holdMs;
        if (holdExpired) {
          originalFallbackReason = "hold_expired";
          translation = {
            text: delivery.text,
            entities: delivery.entities ?? [],
            sourceLanguage: "en",
            translated: false,
          };
        } else {
          try {
            translation = await translate(delivery.message_id, delivery.text, delivery.entities ?? []);
          } catch (error) {
            if (!(error instanceof TranslationEngineError)) throw error;
            if (error.reason === "unsupported_language" || (error.retryable && holdMs === 0)) {
              recordQueueMetric("translationFailures");
              originalFallbackReason = error.reason;
              translation = {
                text: delivery.text,
                entities: delivery.entities ?? [],
                sourceLanguage: "en",
                translated: false,
              };
            } else {
              throw error;
            }
          }
        }
        if (originalFallbackReason) {
          const fallbackAfterHold = originalFallbackReason === "hold_expired";
          if (fallbackAfterHold) recordQueueMetric("translationFallbacks");
          logger.warn({
            deliveryId: id,
            reason: originalFallbackReason,
            holdMinutes: Math.round(holdMs / 60_000),
            fallbackAfterHold,
          }, "Translation fallback policy permits sending the original text");
          await pool.query(
            "INSERT INTO delivery_attempts(delivery_id,status,detail) VALUES($1,'original_fallback',$2)",
            [id, `translation_fallback:${originalFallbackReason}`],
          );
        } else if (translation?.translated) {
          recordQueueMetric("translatedMessages");
          logger.info({
            deliveryId: id,
            sourceLanguage: translation.sourceLanguage,
            translated: translation.translated,
          }, "LibreTranslate request finished");
        }
      }
      const sourceText = translation?.text ?? delivery.text;
      const sourceEntities = translation?.entities ?? delivery.entities;
      const translationStatus = originalFallbackReason
        ? originalFallbackReason === "unsupported_language"
          ? "unchanged_unsupported_language"
          : "original_fallback"
        : translation
          ? translation.translated ? "translated_libretranslate" : translation.sourceLanguage === "ar" ? "unchanged_arabic" : "not_needed"
          : shouldTranslate ? "not_needed" : "not_requested";
      const composed = await compose(
        source,
        destination,
        sourceText,
        delivery.telegram_message_id,
        sourceEntities,
        hideSourceLink,
        routeContent,
      );
      let mediaKind = delivery.media_kind ?? "none";
      if (delivery.has_photo && (!mediaKind || mediaKind === "none") &&
        source.mediaMode !== "textOnly" && (routeContent.showImages || routeContent.showVideos || routeContent.showFiles)) {
        mediaKind = await sourceMessageMediaKind(source, delivery.telegram_message_id) ?? "none";
      }
      const hasMedia = source.mediaMode !== "textOnly" && routeAllowsMedia(mediaKind, routeContent);
      const canHtml = destination.format === "html";
      plan = createSendPlan(composed.text, composed.html, hasMedia, canHtml);
      if (!composed.text.trim() && !hasMedia) {
        const reason = "تم تجاوز المنشور؛ لا يوجد نص أو وسيط أو أسعار أو توقيع مفعّل لهذا المسار.";
        await pool.query("UPDATE message_deliveries SET status='skipped',error=$2,updated_at=now() WHERE id=$1", [id, reason]);
        await pool.query("INSERT INTO delivery_attempts(delivery_id,status,detail) VALUES($1,'skipped',$2)", [id, reason]);
        await audit("warning", "delivery", `لا يوجد محتوى مفعّل للمسار من ${source.username} إلى ${destination.username}؛ تم تجاوز الرسالة دون إرسال نص فارغ`);
        return;
      }
      plan = plan.map((part) => ({ ...part, hideSourceLink, removeLinks, linkPolicyVersion: CURRENT_LINK_POLICY_VERSION, contentSettingsHash }));
      await pool.query("UPDATE message_deliveries SET rendered_text=$2,translation_status=$3,send_plan=$4 WHERE id=$1", [
        id, composed.text, translationStatus, JSON.stringify(plan),
      ]);
    }
    if (!plan.length) throw new Error("لا توجد رسالة نصية أو صورة قابلة للنشر");
    for (let index = sentIds.length; index < plan.length; index++) {
      if (!await workerEnabled()) throw Object.assign(new Error("تم إيقاف العامل مؤقتاً"), { held: true });
      const current = await pool.query(`SELECT s.config->>'skipMessagesWithLinks' AS "sourceSkipsLinks",
          r.hide_source_link AS "hideSourceLink",r.content_settings AS "contentSettings"
        FROM source_channels s JOIN routing_rules r ON r.source_id=s.id
        JOIN destination_channels d ON d.id=r.destination_id WHERE s.id=$1 AND d.id=$2 AND s.enabled AND d.enabled`, [source.id, delivery.destination_id]);
      if (!current.rows.length) throw Object.assign(new Error("تم تعطيل قناة أو حذف قاعدة الربط"), { held: true });
      if (Boolean(current.rows[0].hideSourceLink) !== Boolean(plan[0]?.hideSourceLink)) {
        throw Object.assign(new Error("تغير إعداد إخفاء رابط المصدر أثناء تجهيز الرسالة؛ أعد محاولتها"), { held: true });
      }
      const currentContent = normalizeRouteContentSettings(current.rows[0].contentSettings, current.rows[0].sourceSkipsLinks !== "true");
      if (routeContentSettingsKey(currentContent) !== contentSettingsHash) {
        throw Object.assign(new Error("تغير محتوى المسار أثناء تجهيز الرسالة؛ أُوقف الإرسال وأعد المحاولة"), { held: true });
      }
      const part = plan[index]!;
      const media = ["sendMedia", "sendPhoto", "sendVideo"].includes(part.method)
        ? Buffer.isBuffer(delivery.media_data)
          ? {
              kind: delivery.media_kind === "video" || delivery.media_kind === "file" ? delivery.media_kind : "photo",
              mimeType: delivery.media_mime_type ?? (delivery.media_kind === "video" ? "video/mp4" : "image/jpeg"),
              filename: delivery.media_filename ?? (delivery.media_kind === "video" ? "telegram-media.mp4" : "telegram-media.jpg"),
              buffer: delivery.media_data,
            }
          : await downloadSourceMedia(source, delivery.telegram_message_id)
        : undefined;
      await pool.query("UPDATE message_deliveries SET status='sending',updated_at=now() WHERE id=$1", [id]);
      attemptedSend = true;
      let response: any;
      if (media) {
        const form = new FormData();
        form.set("chat_id", destination.username);
        form.set(media.kind === "video" ? "video" : media.kind === "file" ? "document" : "photo", new Blob([new Uint8Array(media.buffer)], { type: media.mimeType }), media.filename);
        if (part.text) {
          form.set("caption", part.html ?? part.text);
          if (part.html) form.set("parse_mode", "HTML");
        }
        response = await api(media.kind === "video" ? "sendVideo" : media.kind === "file" ? "sendDocument" : "sendPhoto", form);
      } else {
        response = await api("sendMessage", { chat_id: destination.username, text: part.html ?? part.text,
          ...(part.html ? { parse_mode: "HTML" } : {}), link_preview_options: { is_disabled: true } });
      }
      sentIds.push(response.message_id);
      // Checkpoint each part before sending the next. An unconfirmed part is never auto-retried.
      await pool.query("UPDATE message_deliveries SET telegram_message_ids=$2,updated_at=now() WHERE id=$1", [id, JSON.stringify(sentIds)]);
      attemptedSend = false;
      await new Promise(resolve => setTimeout(resolve, 1100));
    }
    const completion = await pool.connect();
    try {
      await completion.query("BEGIN");
      const completed = await completion.query(
        `UPDATE message_deliveries SET status='sent',error=NULL,updated_at=now()
         WHERE id=$1 AND status IN ('processing','sending') RETURNING id`,
        [id],
      );
      if (completed.rows.length) {
        await recordCompletedDeliverySignature(completion, delivery.destination_id, id);
      }
      await completion.query("COMMIT");
    } catch (error) {
      await completion.query("ROLLBACK");
      throw error;
    } finally {
      completion.release();
    }
    await pool.query("UPDATE destination_channels SET last_message_at=now(),status='ready',last_error=NULL WHERE id=$1", [delivery.destination_id]);
    await pool.query("INSERT INTO delivery_attempts(delivery_id,status) VALUES($1,'sent')", [id]);
    recordQueueMetric("sentDeliveries");
    logger.info({
      deliveryId: id,
      source: source.username,
      destination: destination.username,
      telegramMessageId: delivery.telegram_message_id,
      parts: sentIds.length,
    }, "Queued Telegram delivery completed");
    await audit("info", "delivery", `تم نشر رسالة من ${source.username} إلى ${destination.username}`);
  } catch (e: any) {
    const ambiguous = e instanceof AmbiguousSendError || (attemptedSend && !(e instanceof TelegramApiError));
    const permanent = e instanceof TelegramApiError && [400, 401, 403, 404].includes(e.code);
    const held = e.held;
    const translationFailure = e instanceof TranslationEngineError;
    const status = ambiguous ? "unknown" : held ? "held" :
      permanent || (translationFailure && !e.retryable) ||
      (!translationFailure && delivery.attempts >= config.maxAttempts) ? "failed" : "retrying";
    const providerRetryDelay = translationFailure && typeof e.retryAfterSeconds === "number"
      ? e.retryAfterSeconds
      : 0;
    const telegramFloodDelay = e instanceof TelegramApiError
      ? e.retryAfter
      : typeof e.seconds === "number" ? e.seconds : 0;
    let delay = telegramFloodDelay > 0
      ? telegramFloodDelay + 1
      : providerRetryDelay > 0
        ? providerRetryDelay + 1
        : translationFailure
          ? TRANSLATION_RETRY_DELAYS_SECONDS[
              Math.min(TRANSLATION_RETRY_DELAYS_SECONDS.length - 1, Math.max(0, delivery.attempts - 1))
            ]!
          : Math.min(3600, 15 * 2 ** Math.max(0, delivery.attempts - 1));
    if (translationFailure && status === "retrying") {
      const firstAttemptAt = await firstDeliveryAttemptAt(id);
      const elapsedMs = firstAttemptAt === null ? 0 : Date.now() - firstAttemptAt;
      const remainingHoldSeconds = Math.max(1, Math.ceil((translationHoldMs() - elapsedMs) / 1000));
      delay = Math.min(delay, remainingHoldSeconds);
    }
    if (telegramFloodDelay > 0) blockedUntil = Date.now() + delay * 1000;
    const error = ambiguous ? "حالة إرسال غير مؤكدة؛ لا إعادة تلقائية لتجنب التكرار. راجع القناة وسجل معرّفات الرسائل قبل التدخل اليدوي." : safeError(e);
    await pool.query(`UPDATE message_deliveries SET status=$2,error=$3,next_attempt_at=now()+$4*interval '1 second',
      updated_at=now() WHERE id=$1`, [id, status, error, delay]);
    const attemptDetail = translationFailure && status === "retrying"
      ? `translation_hold:${e.reason}`
      : error;
    await pool.query("INSERT INTO delivery_attempts(delivery_id,status,detail) VALUES($1,$2,$3)", [id, status, attemptDetail]);
    if (status === "retrying") recordQueueMetric("retryingDeliveries");
    if (status === "failed") recordQueueMetric("failedDeliveries");
    if (translationFailure) {
      recordQueueMetric("translationFailures");
      if (status === "retrying") recordQueueMetric("translationHeld");
      logger.warn({
        deliveryId: id,
        reason: e.reason,
        retryable: e.retryable,
        status,
        retryInSeconds: status === "retrying" ? delay : null,
      }, status === "retrying"
        ? "Translation unavailable; delivery retained for retry"
        : "Translation could not be retried; delivery was not sent");
    }
    await audit("error", "delivery", error);
  } finally {
    if (Buffer.isBuffer(delivery.media_data)) delivery.media_data = null;
  }
}
async function tick() {
  if (loopBusy || !running) return;
  loopBusy = true;
  try {
    if (!leader) {
      const connection = await pool.connect();
      const { rows } = await connection.query("SELECT pg_try_advisory_lock(128006, 1) AS acquired");
      if (!rows[0].acquired) { connection.release(); workerState.status = "standby"; return; }
      leader = connection;
      leader.on("error", () => {
        // Never silently run two leaders after a lost PostgreSQL lock.
        logger.fatal("Lost worker leadership connection; supervisor must restart the process");
        process.exit(1);
      });
      await recoverInterruptedDeliveries();
      await recoverInterruptedSignatures();
    }
    await leader.query("SELECT 1");
    const enabled = await getSetting("worker_enabled", false);
    const now = Date.now();
    if (now - lastBotCheck > 300000) { lastBotCheck = now; await testBot(); }
    if (now - lastReaderCheck > 60000) { lastReaderCheck = now; await connectReader(); }
    const config = await settings();
    const lastMarket = await getSetting<number>("market_last_attempt", 0);
    if (now - lastMarket > config.marketInterval * 1000) {
      try {
        await refreshPrices();
      } catch (error) {
        logger.warn({ message: safeError(error) }, "Market refresh failed; Telegram deliveries will continue");
      }
    }
    Object.assign(workerState, { status: enabled ? readerConnected() && botState.status === "connected" ? "running" : "error" : "paused",
      detail: !enabled ? "متوقف مؤقتاً مع حفظ الإعدادات" : !readerConnected() ? readerState.detail : botState.status !== "connected" ? botState.detail : "العامل يستقبل ويعالج الرسائل",
      checkedAt: new Date().toISOString() });
    await setSetting("worker_heartbeat", workerState);
    await reportRuntimeMetrics(now);
    if (!enabled || !readerConnected() || botState.status !== "connected") return;
    if (now - lastCatchUp > 60000) {
      lastCatchUp = now;
      try {
        await catchUp();
      } catch (error) {
        logger.warn({ message: safeError(error) }, "Telegram source catch-up failed; existing queued deliveries will continue");
      }
    }
    if (Date.now() < blockedUntil) return;
    if (await processPendingSignature()) return;
    const { rows } = await pool.query(`SELECT id FROM message_deliveries WHERE status IN ('pending','retrying')
      AND next_attempt_at<=now() ORDER BY id LIMIT 1`);
    if (rows[0]) await processDelivery(rows[0].id);
  } catch (e) {
    Object.assign(workerState, { status: "error", detail: safeError(e), checkedAt: new Date().toISOString() });
    logger.error({ message: safeError(e) }, "Worker tick failed");
  } finally { loopBusy = false; }
}
async function reportPersistedTranslationRetries() {
  const retrying = await pool.query(
    `SELECT count(*)::int AS count
     FROM message_deliveries
     WHERE status='retrying'
       AND (error ILIKE '%translation%' OR error ILIKE '%ترجمة%' OR error ILIKE '%argos%' OR error ILIKE '%mymemory%')`,
  );
  const invalidTranslations = await pool.query(
    `UPDATE message_deliveries
     SET status='retrying',attempts=0,error=NULL,next_attempt_at=now(),updated_at=now()
     WHERE status='failed' AND error LIKE 'لم ينتج عن النموذج نص عربي صالح%'`,
  );
  const persistedRetries = retrying.rows[0]?.count ?? 0;
  const requeuedInvalidTranslations = invalidTranslations.rowCount ?? 0;
  if (persistedRetries || requeuedInvalidTranslations) {
    logger.info({
      persistedRetries,
      requeuedInvalidTranslations,
    }, "Found persisted translation retries; scheduled backoff remains in place");
  }
}
export function startWorker() {
  if (running) return;
  running = true;
  interval = setInterval(() => void tick(), 2000);
  void settings().then(config => {
    if (config.translationEnabled) {
      logger.info({
        translationServiceConfigured: Boolean(
          process.env.TRANSLATE_API_URL?.trim(),
        ),
      }, "LibreTranslate selected; Telegram reception does not wait for translation service");
      return reportPersistedTranslationRetries().catch(error => {
        logger.warn({ message: safeError(error) }, "Could not inspect persisted translation retries");
      });
    }
    return undefined;
  }).catch(error => {
    logger.warn({ message: safeError(error) }, "Could not read translation setting during LibreTranslate startup");
  });
  void tick();
}
export async function stopWorker() {
  running = false;
  if (interval) clearInterval(interval);
  // Finish in-flight work before releasing the leadership lock.
  while (loopBusy) await new Promise(resolve => setTimeout(resolve, 200));
  if (leader) {
    await leader.query("SELECT pg_advisory_unlock(128006,1)");
    leader.release(); leader = undefined;
  }
}
type WorkerControlDependencies = {
  testBot: typeof testBot;
  connectReader: typeof connectReader;
  readerConnected: typeof readerConnected;
  stopWorker: typeof stopWorker;
  startWorker: typeof startWorker;
  setWorkerEnabled: (enabled: boolean) => Promise<void>;
  audit: typeof audit;
  tick: () => void;
};
export async function control(action: string, overrides: Partial<WorkerControlDependencies> = {}) {
  const dependencies: WorkerControlDependencies = {
    testBot,
    connectReader,
    readerConnected,
    stopWorker,
    startWorker,
    setWorkerEnabled: enabled => setSetting("worker_enabled", enabled),
    audit,
    tick: () => { void tick(); },
    ...overrides,
  };
  if (action === "testBot") return dependencies.testBot();
  if (action === "pause") {
    await dependencies.setWorkerEnabled(false);
    Object.assign(workerState, { status: "paused", detail: "متوقف مؤقتاً؛ الإرسال الجاري قد يكتمل" });
    workerState.checkedAt = new Date().toISOString();
    await setSetting("worker_heartbeat", workerState);
    await dependencies.audit("info", "worker", "تم إيقاف المعالجة مؤقتاً؛ الإعدادات محفوظة");
    return { ok: true, message: "تم إيقاف المعالجة مؤقتاً؛ قد يكتمل الإرسال الجاري" };
  }
  const bot = await dependencies.testBot();
  await dependencies.connectReader();
  if (!bot.ok || !dependencies.readerConnected()) return { ok: false, message: !bot.ok ? bot.message : readerState.detail };
  if (action === "restart") {
    await dependencies.stopWorker();
    dependencies.startWorker();
  }
  await dependencies.setWorkerEnabled(true);
  await dependencies.audit("info", "worker", action === "restart" ? "أعيد تشغيل عامل المعالجة" : "تم تفعيل المعالجة");
  dependencies.tick();
  return { ok: true, message: "تم التحقق من الاتصال وتفعيل عامل المعالجة؛ راجع الحالة الفعلية في لوحة الخدمات" };
}
