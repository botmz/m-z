export type TranslationFailureReason =
  | "engine_unavailable"
  | "engine_busy"
  | "model_download"
  | "storage_unavailable"
  | "invalid_model"
  | "inference_failed"
  | "invalid_translation"
  | "invalid_request"
  | "timeout"
  | "unsupported_language"
  | "service_configuration"
  | "service_auth"
  | "service_rate_limited"
  | "service_unavailable"
  | "service_response";

const failureMessages: Record<TranslationFailureReason, string> = {
  engine_unavailable: "تعذر استخدام محرك الترجمة.",
  engine_busy: "محرك الترجمة مشغول.",
  model_download: "تعذر تنزيل نموذج الترجمة.",
  storage_unavailable: "تعذر الوصول إلى نموذج الترجمة.",
  invalid_model: "تعذر التحقق من نموذج الترجمة.",
  inference_failed: "تعذرت ترجمة الرسالة.",
  invalid_translation: "لم تنتج ترجمة عربية صالحة.",
  invalid_request: "تعذر تجهيز نص الرسالة للترجمة.",
  timeout: "انتهت مهلة الترجمة.",
  unsupported_language: "لغة الرسالة غير مدعومة.",
  service_configuration: "لم يُضبط رابط LibreTranslate.",
  service_auth: "رفضت خدمة LibreTranslate الطلب.",
  service_rate_limited: "حدّت خدمة LibreTranslate من الطلبات.",
  service_unavailable: "تعذر الاتصال بخدمة LibreTranslate.",
  service_response: "أعادت خدمة LibreTranslate استجابة غير صالحة.",
};

export class TranslationEngineError extends Error {
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;

  constructor(
    readonly reason: TranslationFailureReason,
    options: { retryAfterSeconds?: number } = {},
  ) {
    const retryable = !["invalid_model", "invalid_request", "unsupported_language"].includes(reason);
    super(`${failureMessages[reason]} لن يُرسل النص دون ترجمة. ${
      retryable
        ? "ستبقى الرسالة في الطابور وتُعاد المحاولة تلقائياً؛ قد يُرسل الأصل كملاذ أخير بعد انتهاء المهلة."
        : "صحح سبب الفشل ثم أعد محاولة الرسالة."
    }`);
    this.name = "TranslationEngineError";
    this.retryable = retryable;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}
