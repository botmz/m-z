import { createHash } from "node:crypto";
import { pool } from "./store";
import type { TelegramTextEntity } from "./source-reference";

const MYMEMORY_URL = "https://api.mymemory.translated.net/get";
const PROVIDER = "mymemory";
const MODEL = "autodetect-to-ar-v1";
const TARGET_LANGUAGE = "ar";
const MAX_QUERY_BYTES = 450;
const urlPattern = /((?:https?:\/\/|www\.)[^\s<>"'()[\]{}]+|(?<![\p{L}\p{N}_@])(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}(?:\/[^\s<>"'()[\]{}]*)?)/giu;
const arabicLetterPattern = /\p{Script=Arabic}/u;
const nonArabicArabicScriptPattern = /[پچژگڤٹڈڑںھہۓےۀەککی]/u;

function isArabicText(text: string): boolean {
  const letters = [...text.matchAll(/\p{L}/gu)].map(([letter]) => letter);
  return letters.length > 0 &&
    letters.every(letter => arabicLetterPattern.test(letter)) &&
    !nonArabicArabicScriptPattern.test(text);
}

export type TranslationResult = {
  text: string;
  entities: TelegramTextEntity[];
  sourceLanguage: string;
  translated: boolean;
};

type ProviderTranslation = { text: string; sourceLanguage: string; translated: boolean };
type FetchLike = typeof fetch;

export type TranslationProviderFailureReason =
  | "quota"
  | "rate_limit"
  | "http"
  | "provider"
  | "timeout"
  | "network"
  | "invalid_response"
  | "empty_translation"
  | "language_detection";

export class TranslationProviderError extends Error {
  constructor(
    readonly reason: TranslationProviderFailureReason,
    readonly providerStatus?: number,
  ) {
    super(translationFailureMessage(reason, providerStatus));
    this.name = "TranslationProviderError";
  }
}

function translationFailureMessage(reason: TranslationProviderFailureReason, status?: number): string {
  switch (reason) {
    case "quota":
      return "بلغت خدمة MyMemory حد الاستخدام المجاني؛ لم تُرسل الرسالة دون ترجمة.";
    case "rate_limit":
      return "خدمة MyMemory ترفض الطلبات مؤقتًا (HTTP 429)؛ لم تُرسل الرسالة دون ترجمة.";
    case "http":
      return `ردت خدمة MyMemory برمز HTTP ${status ?? "غير معروف"}؛ لم تُرسل الرسالة دون ترجمة.`;
    case "provider":
      return `رفضت خدمة MyMemory الطلب${status ? ` (الحالة ${status})` : ""}؛ لم تُرسل الرسالة دون ترجمة.`;
    case "timeout":
      return "انتهت مهلة الاتصال بخدمة MyMemory؛ لم تُرسل الرسالة دون ترجمة.";
    case "network":
      return "تعذر الاتصال بخدمة MyMemory؛ لم تُرسل الرسالة دون ترجمة.";
    case "invalid_response":
      return "أعادت خدمة MyMemory استجابة غير صالحة؛ لم تُرسل الرسالة دون ترجمة.";
    case "empty_translation":
      return "أعادت خدمة MyMemory ترجمة فارغة؛ لم تُرسل الرسالة دون ترجمة.";
    case "language_detection":
      return "تعذر التحقق من لغة الرسالة بأمان؛ لم تُرسل الرسالة دون ترجمة.";
  }
}

function providerErrorFromDetail(detail?: string): TranslationProviderError {
  if (detail && /limit|quota|too many|slow down|rate/i.test(detail)) {
    return new TranslationProviderError("quota");
  }
  return new TranslationProviderError("provider");
}

async function requestMyMemory(text: string, fetcher: FetchLike): Promise<ProviderTranslation> {
  const url = new URL(MYMEMORY_URL);
  url.searchParams.set("q", text);
  url.searchParams.set("langpair", "autodetect|ar");
  // A contact email raises MyMemory's free daily quota (anonymous IPs get a much smaller one).
  const contactEmail = process.env.MYMEMORY_EMAIL?.trim();
  if (contactEmail) url.searchParams.set("de", contactEmail);

  let response: Response;
  try {
    response = await fetcher(url, { signal: AbortSignal.timeout(10_000), headers: { Accept: "application/json" } });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    throw new TranslationProviderError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
  }
  if (!response.ok) {
    if (response.status === 429) throw new TranslationProviderError("rate_limit", response.status);
    if (response.status === 403) throw new TranslationProviderError("provider", response.status);
    throw new TranslationProviderError("http", response.status);
  }

  let result: {
    responseStatus?: number | string;
    responseDetails?: string;
    responseData?: { translatedText?: string; detectedLanguage?: string };
  };
  try {
    result = await response.json() as typeof result;
  } catch {
    throw new TranslationProviderError("invalid_response");
  }
  if (Number(result.responseStatus) !== 200) {
    if (Number(result.responseStatus) === 429) throw new TranslationProviderError("rate_limit", 429);
    throw providerErrorFromDetail(result.responseDetails);
  }
  if (typeof result.responseData?.translatedText !== "string") {
    throw new TranslationProviderError("invalid_response");
  }

  const sourceLanguage = result.responseData.detectedLanguage?.toLowerCase() ?? "unknown";
  if (sourceLanguage === "ar" || sourceLanguage.startsWith("ar-")) {
    if (!isArabicText(text)) throw new TranslationProviderError("language_detection");
    return { text, sourceLanguage: "ar", translated: false };
  }
  const translatedText = result.responseData.translatedText;
  if (!translatedText.trim()) throw new TranslationProviderError("empty_translation");
  return { text: translatedText, sourceLanguage, translated: true };
}

function splitByUtf8Bytes(text: string, maxBytes = MAX_QUERY_BYTES): string[] {
  const tokens = text.match(/\s+|[^\s]+/gu) ?? [];
  const chunks: string[] = [];
  let current = "";

  const pushLongToken = (token: string) => {
    let piece = "";
    for (const character of token) {
      if (Buffer.byteLength(piece + character, "utf8") > maxBytes) {
        if (piece) chunks.push(piece);
        piece = character;
      } else {
        piece += character;
      }
    }
    if (piece) chunks.push(piece);
  };

  for (const token of tokens) {
    if (Buffer.byteLength(token, "utf8") > maxBytes) {
      if (current) chunks.push(current);
      current = "";
      pushLongToken(token);
      continue;
    }
    if (Buffer.byteLength(current + token, "utf8") > maxBytes) {
      if (current) chunks.push(current);
      current = token;
    } else {
      current += token;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function splitAroundUrls(text: string): string[] {
  return text.split(urlPattern);
}

async function translatePlainText(
  text: string,
  translateChunk: (chunk: string) => Promise<ProviderTranslation>,
): Promise<ProviderTranslation> {
  const urlPieces = splitAroundUrls(text);
  let result = "";
  let translated = false;
  let sourceLanguage = "unknown";

  for (const [index, piece] of urlPieces.entries()) {
    if (index % 2 === 1 || !piece) {
      result += piece;
      continue;
    }
    const lines = piece.split(/(\n+)/gu);
    for (const line of lines) {
      if (/^\n+$/u.test(line)) {
        result += line;
        continue;
      }
      for (const chunk of splitByUtf8Bytes(line)) {
        if (!chunk.trim() || isArabicText(chunk) || !/\p{L}/u.test(chunk)) {
          result += chunk;
          if (isArabicText(chunk)) sourceLanguage = sourceLanguage === "unknown" ? "ar" : sourceLanguage;
          continue;
        }
        const leading = chunk.match(/^\s+/u)?.[0] ?? "";
        const trailing = chunk.match(/\s+$/u)?.[0] ?? "";
        const core = chunk.slice(leading.length, trailing ? -trailing.length : undefined);
        if (!core) {
          result += chunk;
          continue;
        }
        const translatedChunk = await translateChunk(core);
        result += leading + translatedChunk.text + trailing;
        if (translatedChunk.translated) translated = true;
        if (translatedChunk.translated && translatedChunk.sourceLanguage !== "unknown") {
          sourceLanguage = translatedChunk.sourceLanguage;
        } else if (sourceLanguage === "unknown" && translatedChunk.sourceLanguage !== "unknown") {
          sourceLanguage = translatedChunk.sourceLanguage;
        }
      }
    }
  }

  return { text: result, sourceLanguage, translated };
}

async function translateParts(
  text: string,
  entities: TelegramTextEntity[],
  translateChunk: (chunk: string) => Promise<ProviderTranslation>,
): Promise<TranslationResult> {
  const linkedEntities = entities
    .filter((entity) =>
      entity.className === "MessageEntityTextUrl" &&
      Number.isInteger(entity.offset) && Number.isInteger(entity.length) &&
      entity.offset >= 0 && entity.length > 0 && entity.offset + entity.length <= text.length &&
      typeof entity.url === "string" && /^https?:\/\//i.test(entity.url))
    .sort((left, right) => left.offset - right.offset);
  let cursor = 0;
  let output = "";
  let translated = false;
  let sourceLanguage = "unknown";
  const outputEntities: TelegramTextEntity[] = [];

  const appendPlain = async (part: string) => {
    const result = await translatePlainText(part, translateChunk);
    output += result.text;
    translated ||= result.translated;
    if (result.translated && result.sourceLanguage !== "unknown") sourceLanguage = result.sourceLanguage;
    else if (sourceLanguage === "unknown" && result.sourceLanguage !== "unknown") sourceLanguage = result.sourceLanguage;
  };

  for (const entity of linkedEntities) {
    if (entity.offset < cursor) continue;
    await appendPlain(text.slice(cursor, entity.offset));
    const label = await translatePlainText(text.slice(entity.offset, entity.offset + entity.length), translateChunk);
    if (label.text) {
      outputEntities.push({
        className: "MessageEntityTextUrl",
        offset: output.length,
        length: label.text.length,
        url: entity.url,
      });
    }
    output += label.text;
    translated ||= label.translated;
    if (label.translated && label.sourceLanguage !== "unknown") sourceLanguage = label.sourceLanguage;
    else if (sourceLanguage === "unknown" && label.sourceLanguage !== "unknown") sourceLanguage = label.sourceLanguage;
    cursor = entity.offset + entity.length;
  }
  await appendPlain(text.slice(cursor));

  return {
    text: output,
    entities: translated ? outputEntities : entities,
    sourceLanguage: sourceLanguage === "unknown" && arabicLetterPattern.test(text) ? "ar" : sourceLanguage,
    translated,
  };
}

export async function translateToArabic(
  text: string,
  entities: TelegramTextEntity[] = [],
  fetcher: FetchLike = fetch,
): Promise<TranslationResult> {
  return translateParts(text, entities, (chunk) => requestMyMemory(chunk, fetcher));
}

export async function translateMessageToArabic(
  messageId: number,
  text: string,
  entities: TelegramTextEntity[] = [],
  fetcher: FetchLike = fetch,
): Promise<TranslationResult> {
  const cacheTranslation = async (chunk: string): Promise<ProviderTranslation> => {
    const inputHash = createHash("sha256").update(chunk).digest("hex");
    const cached = await pool.query(
      `SELECT translated_text FROM message_translations
       WHERE message_id=$1 AND provider=$2 AND model=$3 AND target_language=$4
         AND input_hash=$5 AND status='translated'`,
      [messageId, PROVIDER, MODEL, TARGET_LANGUAGE, inputHash],
    );
    if (typeof cached.rows[0]?.translated_text === "string") {
      return { text: cached.rows[0].translated_text, sourceLanguage: "unknown", translated: true };
    }

    const translation = await requestMyMemory(chunk, fetcher);
    if (translation.translated) {
      await pool.query(
        `INSERT INTO message_translations(
           message_id,provider,model,target_language,input_hash,status,translated_text,error
         ) VALUES($1,$2,$3,$4,$5,'translated',$6,NULL)
         ON CONFLICT(message_id,provider,model,target_language,input_hash)
         DO UPDATE SET status='translated',translated_text=EXCLUDED.translated_text,error=NULL,created_at=now()`,
        [messageId, PROVIDER, MODEL, TARGET_LANGUAGE, inputHash, translation.text],
      );
    }
    return translation;
  };

  return translateParts(text, entities, cacheTranslation);
}
