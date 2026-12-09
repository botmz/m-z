import { TranslationEngineError } from "./translation-errors";

const REQUEST_TIMEOUT_MS = 25_000;
const MAX_RETRY_AFTER_SECONDS = 6 * 60 * 60;

function translateEndpoint(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TranslationEngineError("service_configuration");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TranslationEngineError("service_configuration");
  }
  const basePath = url.pathname.replace(/\/+$/u, "");
  url.pathname = basePath.endsWith("/translate") ? basePath : `${basePath}/translate`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function retryAfterSeconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const numeric = Number(value);
  const seconds = Number.isFinite(numeric) ? numeric : (Date.parse(value) - Date.now()) / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(seconds)));
}

export async function translateLibreTranslateChunk(text: string): Promise<string> {
  const baseUrl = process.env.TRANSLATE_API_URL?.trim();
  const apiKey = process.env.TRANSLATE_API_KEY?.trim();
  if (!baseUrl || !apiKey) throw new TranslationEngineError("service_configuration");

  const endpoint = translateEndpoint(baseUrl);
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ q: text, source: "en", target: "ar", format: "text", api_key: apiKey }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new TranslationEngineError("timeout");
    }
    throw new TranslationEngineError("service_unavailable");
  }

  if (response.status === 429) {
    throw new TranslationEngineError("service_rate_limited", {
      retryAfterSeconds: retryAfterSeconds(response.headers.get("retry-after")),
    });
  }
  if (response.status === 401 || response.status === 403) {
    throw new TranslationEngineError("service_auth");
  }
  if (response.status === 408 || response.status >= 500) {
    throw new TranslationEngineError("service_unavailable");
  }
  if (!response.ok) throw new TranslationEngineError("service_response");

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new TranslationEngineError("service_response");
  }
  if (!body || typeof body !== "object" || !("translatedText" in body) ||
      typeof body.translatedText !== "string" || !body.translatedText.trim()) {
    throw new TranslationEngineError("invalid_translation");
  }
  return body.translatedText;
}
