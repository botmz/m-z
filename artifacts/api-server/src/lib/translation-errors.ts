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
  engine_unavailable: "تعذر استخدام محرك الترجمة؛ سيُرسل النص الأصلي دون تعديل.",
  engine_busy: "محرك الترجمة مشغول؛ سيُرسل النص الأصلي دون تعديل.",
  model_download: "تعذر تنزيل نموذج الترجمة؛ سيُرسل النص الأصلي دون تعديل.",
  storage_unavailable: "تعذر الوصول إلى نموذج الترجمة؛ سيُرسل النص الأصلي دون تعديل.",
  invalid_model: "تعذر التحقق من نموذج الترجمة؛ سيُرسل النص الأصلي دون تعديل.",
  inference_failed: "تعذرت ترجمة الرسالة؛ سيُرسل النص الأصلي دون تعديل.",
  invalid_translation: "لم تنتج ترجمة عربية صالحة؛ سيُرسل النص الأصلي دون تعديل.",
  invalid_request: "تعذر تجهيز نص الرسالة للترجمة؛ سيُرسل النص الأصلي دون تعديل.",
  timeout: "انتهت مهلة الترجمة؛ سيُرسل النص الأصلي دون تعديل.",
  unsupported_language: "اللغة غير مدعومة؛ سيُرسل النص الأصلي دون تعديل.",
  service_configuration: "لم يُضبط رابط LibreTranslate؛ سيُرسل النص الأصلي دون تعديل.",
  service_auth: "رفضت خدمة LibreTranslate الطلب؛ سيُرسل النص الأصلي دون تعديل.",
  service_rate_limited: "حدّت خدمة LibreTranslate من الطلبات؛ سيُرسل النص الأصلي دون تعديل.",
  service_unavailable: "تعذر الاتصال بخدمة LibreTranslate؛ سيُرسل النص الأصلي دون تعديل.",
  service_response: "أعادت خدمة LibreTranslate استجابة غير صالحة؛ سيُرسل النص الأصلي دون تعديل.",
};

export class TranslationEngineError extends Error {
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;

  constructor(
    readonly reason: TranslationFailureReason,
    options: { retryAfterSeconds?: number } = {},
  ) {
    super(failureMessages[reason]);
    this.name = "TranslationEngineError";
    this.retryable = !["invalid_model", "invalid_request", "unsupported_language"].includes(reason);
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}
