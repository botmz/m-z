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
  engine_unavailable: "محرك الترجمة غير جاهز؛ بقيت الرسالة في قائمة الانتظار.",
  engine_busy: "محرك الترجمة مشغول؛ بقيت الرسالة في قائمة الانتظار.",
  model_download: "تعذر تنزيل نموذج Argos مؤقتاً؛ بقيت الرسالة في قائمة الانتظار.",
  storage_unavailable: "مساحة تخزين نموذج الترجمة غير كافية؛ بقيت الرسالة في قائمة الانتظار.",
  invalid_model: "تعذر التحقق من نموذج Argos المحلي؛ بقيت الرسالة في قائمة الانتظار.",
  inference_failed: "تعذرت ترجمة الرسالة؛ بقيت في قائمة الانتظار.",
  invalid_translation: "لم ينتج عن خدمة الترجمة نص عربي صالح؛ بقيت الرسالة في قائمة الانتظار.",
  invalid_request: "تعذر تجهيز نص الرسالة للترجمة؛ بقيت الرسالة في قائمة الانتظار.",
  timeout: "انتهت مهلة الترجمة؛ بقيت الرسالة في قائمة الانتظار.",
  unsupported_language: "تدعم الترجمة الإنجليزية إلى العربية فقط؛ بقيت الرسالة محفوظة.",
  service_configuration: "إعداد خدمة LibreTranslate غير مكتمل؛ بقيت الرسالة في قائمة الانتظار.",
  service_auth: "رفضت خدمة LibreTranslate مفتاح الوصول؛ بقيت الرسالة في قائمة الانتظار.",
  service_rate_limited: "حدّت خدمة LibreTranslate من الطلبات؛ بقيت الرسالة في قائمة الانتظار.",
  service_unavailable: "تعذر الاتصال بخدمة LibreTranslate؛ بقيت الرسالة في قائمة الانتظار.",
  service_response: "أعادت خدمة LibreTranslate استجابة غير صالحة؛ بقيت الرسالة في قائمة الانتظار.",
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
