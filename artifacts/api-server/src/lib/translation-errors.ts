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
  | "service_response"
  | "all_providers_failed";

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
  service_configuration: "لم تُضبط بيانات محرك الترجمة.",
  service_auth: "رفض مزود الترجمة الطلب.",
  service_rate_limited: "بلغ مزود الترجمة حد الطلبات.",
  service_unavailable: "تعذر الاتصال بمزود الترجمة.",
  service_response: "أعاد مزود الترجمة استجابة غير صالحة.",
  all_providers_failed: "تعذرت الترجمة من جميع المحركات المتاحة.",
};

export class TranslationEngineError extends Error {
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;

  constructor(
    readonly reason: TranslationFailureReason,
    options: { retryAfterSeconds?: number } = {},
  ) {
    const retryable = !["invalid_model", "invalid_request", "unsupported_language"].includes(reason);
    const fallback = reason === "unsupported_language"
      ? "ستمر الرسالة كما هي."
      : "سيحاول النظام محركاً مجانياً آخر، وإذا فشلت المحركات كلها فسيُرسل النص الأصلي.";
    super(`${failureMessages[reason]} ${fallback}`);
    this.name = "TranslationEngineError";
    this.retryable = retryable;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}
