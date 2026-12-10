import { TranslationEngineError } from "./translation-errors";
import { geminiTranslationLimiter } from "./translation-rate-limit";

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
  model?: string;
  endpoint?: string;
  fetcher?: typeof fetch;
  allowRequest?: () => boolean;
  timeoutMs?: number;
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
};

export const GEMINI_RETRY_DELAYS_MS = [500, 1_500, 4_000];
const RETRYABLE_REASONS = new Set(["service_unavailable", "timeout"]);
const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type GeminiResponse = {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
  }>;
};

async function translateGeminiOnce(
  text: string,
  options: GeminiOptions = {},
): Promise<string> {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new TranslationEngineError("service_configuration");

  const model = (options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL)
    .trim()
    .replace(/^models\//u, "");
  if (!/^[a-zA-Z0-9._-]+$/u.test(model)) {
    throw new TranslationEngineError("service_configuration");
  }

  const allowRequest = options.allowRequest ?? (() => geminiTranslationLimiter.tryAcquire());
  if (!allowRequest()) throw new TranslationEngineError("service_rate_limited");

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
    throw new TranslationEngineError(timedOut ? "timeout" : "service_unavailable");
  }

  if (response.status === 429) throw new TranslationEngineError("service_rate_limited");
  if (response.status === 401 || response.status === 403) {
    throw new TranslationEngineError("service_auth");
  }
  if (response.status === 408) throw new TranslationEngineError("timeout");
  if (response.status >= 500) throw new TranslationEngineError("service_unavailable");
  if (!response.ok) throw new TranslationEngineError("service_response");

  let body: GeminiResponse;
  try {
    body = await response.json() as GeminiResponse;
  } catch {
    throw new TranslationEngineError("service_response");
  }

  const translated = body.candidates?.[0]?.content?.parts
    ?.map(part => part.text ?? "")
    .join("")
    .trim();
  if (!translated) throw new TranslationEngineError("invalid_translation");
  return translated;
}

export async function translateGeminiChunk(
  text: string,
  options: GeminiOptions = {},
): Promise<string> {
  const delays = options.retryDelaysMs ?? GEMINI_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await translateGeminiOnce(text, options);
    } catch (error) {
      const retryable = error instanceof TranslationEngineError &&
        RETRYABLE_REASONS.has(error.reason);
      if (!retryable || attempt >= delays.length) throw error;
      await sleep(delays[attempt]);
    }
  }
}
