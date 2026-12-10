import { TranslationEngineError } from "./translation-errors";
import { geminiTranslationLimiterForKey } from "./translation-rate-limit";

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

const API_ROOT = "https://generativelanguage.googleapis.com/v1beta/models";
const TRANSLATION_INSTRUCTIONS = [
  "Translate the user's English text into Arabic.",
  "Return only the Arabic translation. Do not add explanations, labels, or quotes.",
  "Preserve every number, price, financial symbol, ticker, URL, username, email, emoji, punctuation mark, line break, and the original order and formatting.",
  "Do not add, omit, or summarize information.",
].join(" ");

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
  const legacyKeys = parseKeys(process.env.GEMINI_API_KEY);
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
      lastFailure = classifyResponseFailure(response.status, body);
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
    if (translated) return translated;
    lastFailure = new TranslationEngineError("invalid_translation");
    break;
  }

  throw lastFailure ?? new TranslationEngineError("service_configuration");
}
