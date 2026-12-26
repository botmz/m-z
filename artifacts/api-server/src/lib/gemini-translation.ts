import { TranslationEngineError } from "./translation-errors";
import { geminiTranslationLimiterForKey } from "./translation-rate-limit";

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

const API_ROOT = "https://generativelanguage.googleapis.com/v1beta/models";
const TRANSLATION_INSTRUCTIONS = [
  "Translate the user's English text into natural, accurate Arabic.",
  "Return only the Arabic translation. Do not add explanations, labels, or quotes.",
  "Preserve every number, price, financial symbol, ticker, URL, username, email, emoji, punctuation mark, line break, and the original order and formatting.",
  "Keep technical indicators and tickers such as 200MA, RSI, BTC, ETH unchanged unless needed for clarity.",
  "Use natural Arabic trading terms when applicable (e.g., منطقة عرض, مستويات مقاومة, تأكيد صعودي, تأكيد هبوطي, اختراق, رفض).",
  "Do not add, omit, or summarize information.",
].join(" ");

const TRADING_GLOSSARY: Array<[RegExp, string]> = [
  [/صعودي التأكيد/gu, "تأكيد صعودي"],
  [/هبوطي التأكيد/gu, "تأكيد هبوطي"],
  [/من هؤلاء مقاومة/gu, "من مستويات المقاومة هذه"],
  [/مقاومة حاجز/gu, "حاجز مقاومة"],
  [/كعامل إضافي مقاومة حاجز/gu, "كحاجز مقاومة إضافي"],
  [/متوسط الحركة البسيط لـ\s*200\s*يوم/gu, "المتوسط المتحرك 200 (200MA)"],
  [/المتوسط المتحرك لـ\s*200\s*يوم/gu, "المتوسط المتحرك 200 (200MA)"],
  [/منطقة العرض الأفقية/gu, "منطقة العرض"],
];

function polishArabicTradingText(text: string): string {
  return TRADING_GLOSSARY.reduce(
    (acc, [pattern, replacement]) => acc.replace(pattern, replacement),
    text,
  );
}

type GeminiOptions = {
  apiKey?: string;
  apiKeys?: string[];
  model?: string;
  endpoint?: string;
  fetcher?: typeof fetch;
  allowRequest?: (keyIndex: number) => boolean;
  timeoutMs?: number;
};

type GeminiResponse = {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
  }>;
  error?: {
    status?: string;
    message?: string;
    details?: Array<{ reason?: string }>;
  };
};

export function configuredGeminiApiKeys(): string[] {
  const parseKeys = (value: string | undefined) => (value ?? "")
    .split(",")
    .map(key => key.trim())
    .filter(Boolean);
  const pluralKeys = parseKeys(process.env.GEMINI_API_KEYS);
  const legacyKeys = [
    ...parseKeys(process.env.GEMINI_API_KEY),
    ...parseKeys(process.env.GEMINI_API_KEY_2),
  ];
  const keys = pluralKeys.length ? pluralKeys : legacyKeys;
  return [...new Set(keys)];
}

function classifyResponseFailure(status: number, body?: GeminiResponse): TranslationEngineError {
  const providerStatus = body?.error?.status?.toUpperCase() ?? "";
  const providerMessage = body?.error?.message?.toLowerCase() ?? "";
  const detailReasons = body?.error?.details?.map(detail => detail.reason?.toUpperCase() ?? "") ?? [];
  const quotaExceeded = providerStatus === "RESOURCE_EXHAUSTED" ||
    detailReasons.some(reason => /QUOTA|RATE_LIMIT|RESOURCE_EXHAUSTED/u.test(reason)) ||
    /quota|rate.?limit|resource exhausted/u.test(providerMessage);

  if (status === 429 || quotaExceeded) return new TranslationEngineError("service_rate_limited");
  if (status === 408) return new TranslationEngineError("timeout");
  if (status === 401 || status === 403) return new TranslationEngineError("service_auth");
  if (status >= 500) return new TranslationEngineError("service_unavailable");
  return new TranslationEngineError("service_response");
}

function canTryNextApiKey(error: TranslationEngineError): boolean {
  return ["service_auth", "service_rate_limited", "service_unavailable", "timeout"].includes(error.reason);
}

function sanitizeGoogleErrorMessage(message: string | undefined): string {
  if (!message) return "";
  return message
    .replace(/(?:key|token|secret)=[^&\s]+/giu, "$1=[REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{10,}/gu, "[REDACTED]")
    .slice(0, 240);
}

export async function translateGeminiChunk(
  text: string,
  options: GeminiOptions = {},
): Promise<string> {
  const apiKeys = options.apiKeys ?? (options.apiKey
    ? [options.apiKey]
    : configuredGeminiApiKeys());
  if (!apiKeys.length) throw new TranslationEngineError("service_configuration");

  const model = (options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL)
    .trim()
    .replace(/^models\//u, "");
  if (!/^[a-zA-Z0-9._-]+$/u.test(model)) {
    throw new TranslationEngineError("service_configuration");
  }

  const allowRequest = options.allowRequest ??
    ((keyIndex: number) => geminiTranslationLimiterForKey(keyIndex).tryAcquire());

  let lastFailure: TranslationEngineError | undefined;
  for (const [keyIndex, apiKey] of apiKeys.entries()) {
    if (!allowRequest(keyIndex)) {
      lastFailure = new TranslationEngineError("service_rate_limited");
      continue;
    }

    let response: Response;
    try {
      response = await (options.fetcher ?? fetch)(
        options.endpoint ?? `${API_ROOT}/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: TRANSLATION_INSTRUCTIONS }] },
            contents: [{ role: "user", parts: [{ text }] }],
            generationConfig: { temperature: 0 },
          }),
          signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
        },
      );
    } catch (error) {
      const timedOut = error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      lastFailure = new TranslationEngineError(timedOut ? "timeout" : "service_unavailable");
      if (!canTryNextApiKey(lastFailure)) break;
      continue;
    }

    let body: GeminiResponse | undefined;
    if (!response.ok) {
      try {
        body = await response.json() as GeminiResponse;
      } catch {
        // Keep only a safe typed failure; provider diagnostics may contain sensitive data.
      }
      const failure = classifyResponseFailure(response.status, body);
      if (failure.reason === "service_auth") {
        const googleStatus = body?.error?.status ?? "";
        const googleMessage = sanitizeGoogleErrorMessage(body?.error?.message);
        console.error(
          `[gemini-translation] service_auth keyIndex=${keyIndex} status=${response.status} model=${model} googleStatus=${googleStatus} message=${JSON.stringify(googleMessage)}`,
        );
      }
      lastFailure = failure;
      if (!canTryNextApiKey(lastFailure)) break;
      continue;
    }

    try {
      body = await response.json() as GeminiResponse;
    } catch {
      lastFailure = new TranslationEngineError("service_response");
      break;
    }

    const translated = body.candidates?.[0]?.content?.parts
      ?.map(part => part.text ?? "")
      .join("")
      .trim();
    if (translated) return polishArabicTradingText(translated);
    lastFailure = new TranslationEngineError("invalid_translation");
    break;
  }

  throw lastFailure ?? new TranslationEngineError("service_configuration");
}
