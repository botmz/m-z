import { TranslationEngineError } from "./translation-errors";
import { myMemoryTranslationLimiter } from "./translation-rate-limit";

const DEFAULT_ENDPOINT = "https://api.mymemory.translated.net/get";
const MAX_QUERY_CHARACTERS = 400;
const REQUEST_TIMEOUT_MS = 15_000;

type MyMemoryOptions = {
  endpoint?: string;
  fetcher?: typeof fetch;
  allowRequest?: () => boolean;
  timeoutMs?: number;
};

type MyMemoryResponse = {
  responseStatus?: number;
  responseData?: { translatedText?: string };
};

function splitAtWords(text: string): Array<{ part: string; separator: string }> {
  const characters = Array.from(text);
  const parts: Array<{ part: string; separator: string }> = [];
  let cursor = 0;

  while (characters.length - cursor > MAX_QUERY_CHARACTERS) {
    let boundary = -1;
    for (let index = cursor + MAX_QUERY_CHARACTERS; index > cursor + MAX_QUERY_CHARACTERS / 2; index -= 1) {
      if (/\s/u.test(characters[index - 1] ?? "")) {
        boundary = index - 1;
        break;
      }
    }
    if (boundary <= cursor) boundary = cursor + MAX_QUERY_CHARACTERS;

    const part = characters.slice(cursor, boundary).join("");
    let next = boundary;
    let separator = "";
    while (next < characters.length && /\s/u.test(characters[next]!)) {
      separator += characters[next]!;
      next += 1;
    }
    parts.push({ part, separator });
    cursor = next;
  }

  if (cursor < characters.length) {
    parts.push({ part: characters.slice(cursor).join(""), separator: "" });
  }
  return parts;
}

function decodeTextEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|#39);/giu, (entity, code: string) => {
    const normalized = code.toLowerCase();
    if (normalized === "amp") return "&";
    if (normalized === "lt") return "<";
    if (normalized === "gt") return ">";
    if (normalized === "quot") return '"';
    if (normalized === "apos" || normalized === "#39") return "'";
    const numeric = normalized.startsWith("#x")
      ? Number.parseInt(normalized.slice(2), 16)
      : Number.parseInt(normalized.slice(1), 10);
    return Number.isInteger(numeric) && numeric >= 0 && numeric <= 0x10ffff
      ? String.fromCodePoint(numeric)
      : entity;
  });
}

async function translatePart(text: string, options: MyMemoryOptions): Promise<string> {
  const allowRequest = options.allowRequest ?? (() => myMemoryTranslationLimiter.tryAcquire());
  if (!allowRequest()) throw new TranslationEngineError("service_rate_limited");

  const endpoint = new URL(options.endpoint ?? DEFAULT_ENDPOINT);
  endpoint.searchParams.set("q", text);
  endpoint.searchParams.set("langpair", "en|ar");

  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(endpoint, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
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

  let body: MyMemoryResponse;
  try {
    body = await response.json() as MyMemoryResponse;
  } catch {
    throw new TranslationEngineError("service_response");
  }
  if (body.responseStatus === 429) throw new TranslationEngineError("service_rate_limited");
  if (typeof body.responseStatus === "number" && body.responseStatus >= 500) {
    throw new TranslationEngineError("service_unavailable");
  }
  const translated = body.responseData?.translatedText;
  if (body.responseStatus !== 200 || typeof translated !== "string" || !translated.trim()) {
    throw new TranslationEngineError("invalid_translation");
  }
  return decodeTextEntities(translated.trim());
}

export async function translateMyMemoryChunk(
  text: string,
  options: MyMemoryOptions = {},
): Promise<string> {
  const parts = splitAtWords(text);
  let output = "";
  for (const { part, separator } of parts) {
    if (part) output += await translatePart(part, options);
    output += separator;
  }
  return output;
}
