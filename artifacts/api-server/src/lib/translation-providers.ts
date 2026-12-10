import { logger } from "./logger";
import { translateGeminiChunk, DEFAULT_GEMINI_MODEL, configuredGeminiApiKeys } from "./gemini-translation";
import { translateLibreTranslateChunk } from "./libretranslate";
import { translateMyMemoryChunk } from "./mymemory-translation";
import { TranslationEngineError } from "./translation-errors";

type Provider = {
  name: "gemini" | "mymemory" | "libretranslate";
  translate: (text: string) => Promise<string>;
};

export function configuredTranslationProviders(): Provider[] {
  const providers: Provider[] = [];
  if (configuredGeminiApiKeys().length) {
    providers.push({ name: "gemini", translate: translateGeminiChunk });
  }
  providers.push({ name: "mymemory", translate: translateMyMemoryChunk });
  if (process.env.TRANSLATE_API_URL?.trim()) {
    providers.push({ name: "libretranslate", translate: translateLibreTranslateChunk });
  }
  return providers;
}

export async function translateWithProviderFallback(
  text: string,
  providers: Provider[] = configuredTranslationProviders(),
): Promise<string> {
  const failures: Array<{ provider: Provider["name"]; reason: string }> = [];

  for (const provider of providers) {
    try {
      const result = await provider.translate(text);
      if (!result.trim() || !/\p{Script=Arabic}/u.test(result) || result.trim() === text.trim()) {
        throw new TranslationEngineError("invalid_translation");
      }
      logger.info({
        provider: provider.name,
        model: provider.name === "gemini"
          ? process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL
          : undefined,
        inputBytes: Buffer.byteLength(text, "utf8"),
      }, "Translation completed with provider");
      return result;
    } catch (error) {
      const reason = error instanceof TranslationEngineError
        ? error.reason
        : "service_unavailable";
      failures.push({ provider: provider.name, reason });
      logger.warn({ provider: provider.name, reason }, "Translation provider failed; trying the next provider");
    }
  }

  logger.error({ failures }, "All translation providers failed; the worker will preserve the original message");
  throw new TranslationEngineError("all_providers_failed");
}
