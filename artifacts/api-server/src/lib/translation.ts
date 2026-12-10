import { createHash } from "node:crypto";
import { pool } from "./store";
import type { TelegramTextEntity } from "./source-reference";
import { translateWithProviderFallback } from "./translation-providers";
import { DEFAULT_GEMINI_MODEL } from "./gemini-translation";
import { TranslationEngineError } from "./translation-errors";
import { applyFinancialGlossary } from "./translation-glossary";
import { logger } from "./logger";
export { TranslationEngineError } from "./translation-errors";

const PROVIDER = "translation-chain";
const MODEL = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
const TARGET_LANGUAGE = "ar";
const MAX_CHUNK_BYTES = 1_800;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_BYTES = 8 * 1024 * 1024;
const FALLBACK_MAX_DEPTH = 3;
const protectedTokenPattern = /((?:[hH][tT][tT][pP][sS]?:\/\/|[wW][wW][wW]\.)[^\s<>"'()[\]{}]+|(?<![\p{L}\p{N}_])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}|(?<![\p{L}\p{N}_])@[A-Za-z0-9_]{3,}|(?<![A-Za-z0-9])(?:XAUUSD|XAGUSD|EURUSD|GBPUSD|USDJPY|BTCUSDT|ETHUSDT|BTC|ETH|XAU|XAG|USDT|USDC|BNB|SOL|XRP|ADA|DOGE|DOT|LTC|USD|EUR|GBP|JPY|CAD|AUD|CHF|CNY|SAR|ILS)(?![A-Za-z0-9])|(?<![\p{L}\p{N}])[$€£¥]?\s*[+-]?\d+(?:,\d{3})*(?:\.\d+)?(?:[/:.-]\d+)*(?:\s?%|\s*(?:USD|EUR|GBP|JPY|CAD|AUD|CHF|CNY|SAR|ILS))?(?![\p{L}\p{N}])|(?<![\p{L}\p{N}_])(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}(?:\/[^\s<>"'()[\]{}]*)?)/gu;
const arabicLetterPattern = /\p{Script=Arabic}/u;
const latinLetterPattern = /\p{Script=Latin}/u;
const nonArabicArabicScriptPattern = /[پچژگڤٹڈڑںھہۓےۀەککی]/u;

type ProviderTranslation = { text: string; sourceLanguage: string; translated: boolean };
export type ChunkTranslator = (chunk: string) => Promise<string>;
type CacheEntry = { text: string; expiresAt: number; bytes: number };
const memoryTranslationCache = new Map<string, CacheEntry>();
const inFlightTranslations = new Map<string, Promise<ProviderTranslation>>();
let memoryTranslationCacheBytes = 0;

function isArabicText(text: string): boolean {
  const letters = [...text.matchAll(/\p{L}/gu)].map(([letter]) => letter);
  return letters.length > 0 &&
    letters.every(letter => arabicLetterPattern.test(letter)) &&
    !nonArabicArabicScriptPattern.test(text);
}

function assertSupportedScripts(text: string) {
  if (nonArabicArabicScriptPattern.test(text)) throw new TranslationEngineError("unsupported_language");
  for (const letter of text.match(/\p{L}/gu) ?? []) {
    if (!arabicLetterPattern.test(letter) && !latinLetterPattern.test(letter)) {
      throw new TranslationEngineError("unsupported_language");
    }
  }
}

function translationCacheKey(text: string): string {
  return createHash("sha256").update(`${PROVIDER}\0${MODEL}\0${TARGET_LANGUAGE}\0${text}`).digest("hex");
}

function deleteCacheEntry(key: string, entry: CacheEntry) {
  if (memoryTranslationCache.get(key) !== entry) return;
  memoryTranslationCache.delete(key);
  memoryTranslationCacheBytes = Math.max(0, memoryTranslationCacheBytes - entry.bytes);
}

function rememberTranslation(key: string, text: string) {
  const existing = memoryTranslationCache.get(key);
  if (existing) deleteCacheEntry(key, existing);
  const bytes = Buffer.byteLength(text, "utf8") + Buffer.byteLength(key, "utf8") + 64;
  if (bytes > CACHE_MAX_BYTES) return;
  memoryTranslationCache.set(key, { text, bytes, expiresAt: Date.now() + CACHE_TTL_MS });
  memoryTranslationCacheBytes += bytes;
  while (memoryTranslationCacheBytes > CACHE_MAX_BYTES) {
    const oldest = memoryTranslationCache.entries().next().value as [string, CacheEntry] | undefined;
    if (!oldest) break;
    deleteCacheEntry(oldest[0], oldest[1]);
  }
}

function purgeTranslationCache(now = Date.now()) {
  for (const [key, entry] of memoryTranslationCache) {
    if (entry.expiresAt <= now) deleteCacheEntry(key, entry);
  }
}

const translationCacheCleanup = setInterval(() => {
  const cleared = clearTranslationMemoryCache();
  logger.info(cleared, "Cleared temporary in-memory translation cache");
}, CACHE_TTL_MS);
translationCacheCleanup.unref?.();

export function clearTranslationMemoryCache() {
  const removedEntries = memoryTranslationCache.size;
  const freedBytes = memoryTranslationCacheBytes;
  memoryTranslationCache.clear();
  memoryTranslationCacheBytes = 0;
  return { removedEntries, freedBytes, inFlightPreserved: inFlightTranslations.size };
}

export function translationMemoryCacheStats() {
  purgeTranslationCache();
  return { entries: memoryTranslationCache.size, bytes: memoryTranslationCacheBytes, inFlight: inFlightTranslations.size };
}

function splitTranslationFallback(text: string): [string, string, string] | null {
  const midpoint = Math.floor(text.length / 2);
  let boundary = -1;
  for (let distance = 0; distance < text.length; distance++) {
    const left = midpoint - distance;
    const right = midpoint + distance;
    if (left > 0 && /\s/u.test(text[left])) {
      boundary = left;
      break;
    }
    if (right < text.length && /\s/u.test(text[right])) {
      boundary = right;
      break;
    }
  }
  if (boundary < 0) return null;

  let separatorEnd = boundary;
  while (separatorEnd < text.length && /\s/u.test(text[separatorEnd])) separatorEnd += 1;
  const left = text.slice(0, boundary).trimEnd();
  const separator = text.slice(boundary, separatorEnd);
  const right = text.slice(separatorEnd).trimStart();
  if (!left || !right) return null;
  return [left, separator, right];
}

async function translateWithFallback(
  text: string,
  translateChunk: ChunkTranslator,
  depth = 0,
): Promise<string> {
  const translatedText = await translateChunk(text);
  if (translatedText.trim() && arabicLetterPattern.test(translatedText)) return translatedText;

  if (depth >= FALLBACK_MAX_DEPTH) {
    logger.info({
      inputBytes: Buffer.byteLength(text, "utf8"),
      depth,
    }, "Kept an untranslated term after reaching the translation split limit");
    return text;
  }
  const split = splitTranslationFallback(text);
  if (!split) {
    logger.info({
      inputBytes: Buffer.byteLength(text, "utf8"),
      depth,
    }, "Kept an untranslated token while recovering the surrounding text");
    return text;
  }
  const [left, separator, right] = split;
  const translatedLeft = await translateWithFallback(left, translateChunk, depth + 1);
  const translatedRight = await translateWithFallback(right, translateChunk, depth + 1);
  logger.info({
    inputBytes: Buffer.byteLength(text, "utf8"),
    depth: depth + 1,
  }, "Recovered an invalid translation result by translating smaller chunks");
  return translatedLeft + separator + translatedRight;
}

async function translateCachedChunk(text: string, translateChunk: ChunkTranslator): Promise<ProviderTranslation> {
  const key = translationCacheKey(text);
  const cached = memoryTranslationCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    memoryTranslationCache.delete(key);
    memoryTranslationCache.set(key, cached);
    return { text: cached.text, sourceLanguage: "en", translated: true };
  }
  if (cached) deleteCacheEntry(key, cached);
  const inFlight = inFlightTranslations.get(key);
  if (inFlight) return inFlight;

  const translation = (async () => {
    const translatedText = await translateWithFallback(text, translateChunk);
    const translated = arabicLetterPattern.test(translatedText);
    if (translated) rememberTranslation(key, translatedText);
    return { text: translatedText, sourceLanguage: "en", translated };
  })();
  inFlightTranslations.set(key, translation);
  try {
    return await translation;
  } finally {
    if (inFlightTranslations.get(key) === translation) inFlightTranslations.delete(key);
  }
}

export type TranslationResult = {
  text: string;
  entities: TelegramTextEntity[];
  sourceLanguage: string;
  translated: boolean;
};

function splitByUtf8Bytes(text: string, maxBytes = MAX_CHUNK_BYTES): string[] {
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

function splitAroundProtectedTokens(text: string): string[] {
  return text.split(protectedTokenPattern);
}

async function translatePlainText(
  text: string,
  translateChunk: (chunk: string) => Promise<ProviderTranslation>,
): Promise<ProviderTranslation> {
  const urlPieces = splitAroundProtectedTokens(text);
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
        if (!chunk.trim() || !/\p{L}/u.test(chunk)) {
          result += chunk;
          continue;
        }
        assertSupportedScripts(chunk);
        const runs = chunk.split(/([\p{Script=Arabic}]+)/gu);
        for (const run of runs) {
          if (!run || !/\p{L}/u.test(run)) {
            result += run;
            continue;
          }
          if (isArabicText(run)) {
            result += run;
            if (sourceLanguage === "unknown") sourceLanguage = "ar";
            continue;
          }
          if (!latinLetterPattern.test(run)) throw new TranslationEngineError("unsupported_language");
          const leading = run.match(/^\s+/u)?.[0] ?? "";
          const trailing = run.match(/\s+$/u)?.[0] ?? "";
          const core = run.slice(leading.length, trailing ? -trailing.length : undefined);
          if (!core) {
            result += run;
            continue;
          }
          const punctuationPrefix = core.match(/^[^\p{L}\p{N}]+/u)?.[0] ?? "";
          const punctuationSuffix = core.match(/[^\p{L}\p{N}]+$/u)?.[0] ?? "";
          if (!/\p{L}/u.test(core)) {
            result += run;
            continue;
          }
          const translatedChunk = await translateChunk(core);
          let translatedText = translatedChunk.text;
          if (punctuationPrefix && !translatedText.startsWith(punctuationPrefix)) {
            translatedText = punctuationPrefix + translatedText;
          }
          if (punctuationSuffix && !translatedText.endsWith(punctuationSuffix)) {
            translatedText += punctuationSuffix;
          }
          result += leading + translatedText + trailing;
          if (translatedChunk.translated) {
            translated = true;
            sourceLanguage = "en";
          }
        }
      }
    }
  }

  return { text: result, sourceLanguage, translated };
}

async function translatePlainTextWithGlossary(
  text: string,
  translateChunk: (chunk: string) => Promise<ProviderTranslation>,
): Promise<ProviderTranslation> {
  const pieces = splitAroundProtectedTokens(text);
  let applied = false;
  const prepared = pieces.map((piece, index) => {
    if (index % 2 === 1) return piece;
    const result = applyFinancialGlossary(piece);
    applied ||= result.applied;
    return result.text;
  }).join("");
  const result = await translatePlainText(prepared, translateChunk);
  return applied ? { ...result, sourceLanguage: "en", translated: true } : result;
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
    const result = await translatePlainTextWithGlossary(part, translateChunk);
    output += result.text;
    translated ||= result.translated;
    if (result.translated && result.sourceLanguage !== "unknown") sourceLanguage = result.sourceLanguage;
    else if (sourceLanguage === "unknown" && result.sourceLanguage !== "unknown") sourceLanguage = result.sourceLanguage;
  };

  for (const entity of linkedEntities) {
    if (entity.offset < cursor) continue;
    await appendPlain(text.slice(cursor, entity.offset));
    const label = await translatePlainTextWithGlossary(text.slice(entity.offset, entity.offset + entity.length), translateChunk);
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

function isOrdinaryEnglishSentence(text: string): boolean {
  if (arabicLetterPattern.test(text)) return false;
  const withoutProtectedValues = text.replace(new RegExp(protectedTokenPattern.source, "gu"), " ");
  const words = withoutProtectedValues.match(/[A-Za-z]+(?:['’][A-Za-z]+)?/gu) ?? [];
  if (words.length >= 4) return true;
  if (words.length < 2) return false;
  if (/[.!?]/u.test(withoutProtectedValues)) return true;

  const sentenceWords = new Set([
    "a", "an", "and", "are", "as", "at", "but", "by", "for", "from", "has", "have",
    "in", "into", "is", "it", "its", "of", "on", "or", "that", "the", "their",
    "this", "to", "was", "were", "will", "with", "rose", "rises", "fell", "fall",
    "increased", "increases", "decreased", "decreases", "remains", "remained",
  ]);
  return words.some(word => sentenceWords.has(word.toLowerCase())) ||
    (words[0]![0] === words[0]![0]!.toUpperCase() &&
      words.slice(1).some(word => word[0] === word[0]!.toLowerCase()));
}

async function translateAndValidate(
  text: string,
  entities: TelegramTextEntity[],
  translateChunk: (chunk: string) => Promise<ProviderTranslation>,
): Promise<TranslationResult> {
  const result = await translateParts(text, entities, translateChunk);
  if (!result.translated && isOrdinaryEnglishSentence(text)) {
    throw new TranslationEngineError("invalid_translation");
  }
  return result;
}

export async function translateToArabic(
  text: string,
  entities: TelegramTextEntity[] = [],
  translateChunk: ChunkTranslator = translateWithProviderFallback,
): Promise<TranslationResult> {
  return translateAndValidate(
    text,
    entities,
    chunk => translateCachedChunk(chunk, translateChunk),
  );
}

export async function translateMessageToArabic(
  messageId: number,
  text: string,
  entities: TelegramTextEntity[] = [],
  translateChunk: ChunkTranslator = translateWithProviderFallback,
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
      rememberTranslation(translationCacheKey(chunk), cached.rows[0].translated_text);
      return { text: cached.rows[0].translated_text, sourceLanguage: "en", translated: true };
    }

    const translation = await translateCachedChunk(chunk, translateChunk);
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

  return translateAndValidate(text, entities, cacheTranslation);
}
