import assert from "node:assert/strict";
import { test } from "node:test";
import { TranslationEngineError } from "../src/lib/translation-errors";
import {
  configuredTranslationProviders,
  translateWithProviderFallback,
} from "../src/lib/translation-providers";

test("provider chain uses MyMemory after Gemini fails and does not call later providers after success", async () => {
  const calls: string[] = [];
  const result = await translateWithProviderFallback("Gold prices rose.", [
    {
      name: "gemini",
      translate: async () => {
        calls.push("gemini");
        throw new TranslationEngineError("service_rate_limited");
      },
    },
    {
      name: "mymemory",
      translate: async () => {
        calls.push("mymemory");
        return "ارتفعت أسعار الذهب.";
      },
    },
    {
      name: "libretranslate",
      translate: async () => {
        calls.push("libretranslate");
        return "لم يجب استدعاؤه";
      },
    },
  ]);

  assert.equal(result, "ارتفعت أسعار الذهب.");
  assert.deepEqual(calls, ["gemini", "mymemory"]);
});

test("provider chain tries optional LibreTranslate only after both free fallbacks fail", async () => {
  const calls: string[] = [];
  const result = await translateWithProviderFallback("Market update", [
    {
      name: "gemini",
      translate: async () => {
        calls.push("gemini");
        throw new TranslationEngineError("service_unavailable");
      },
    },
    {
      name: "mymemory",
      translate: async () => {
        calls.push("mymemory");
        throw new TranslationEngineError("service_rate_limited");
      },
    },
    {
      name: "libretranslate",
      translate: async () => {
        calls.push("libretranslate");
        return "تحديث السوق";
      },
    },
  ]);

  assert.equal(result, "تحديث السوق");
  assert.deepEqual(calls, ["gemini", "mymemory", "libretranslate"]);
});

test("provider chain rejects English output and exposes only safe failure reasons", async () => {
  await assert.rejects(
    translateWithProviderFallback("Gold prices rose.", [
      { name: "gemini", translate: async () => "local-test-secret" },
      {
        name: "mymemory",
        translate: async () => { throw new Error("https://private.invalid/?token=hidden"); },
      },
    ]),
    error => error instanceof TranslationEngineError &&
      error.reason === "all_providers_failed" &&
      !error.message.includes("local-test-secret") &&
      !error.message.includes("token=hidden"),
  );
});

test("LibreTranslate is omitted unless its URL is configured", () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousKeys = process.env.GEMINI_API_KEYS;
  const previousUrl = process.env.TRANSLATE_API_URL;
  try {
    delete process.env.GEMINI_API_KEYS;
    process.env.GEMINI_API_KEY = "local-test-key";
    delete process.env.TRANSLATE_API_URL;
    assert.deepEqual(configuredTranslationProviders().map(provider => provider.name), ["gemini", "mymemory"]);

    delete process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEYS = "first-local-key, second-local-key";
    assert.deepEqual(configuredTranslationProviders().map(provider => provider.name), ["gemini", "mymemory"]);

    process.env.TRANSLATE_API_URL = "http://127.0.0.1:12345";
    assert.deepEqual(
      configuredTranslationProviders().map(provider => provider.name),
      ["gemini", "mymemory", "libretranslate"],
    );
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
    if (previousKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = previousKeys;
    if (previousUrl === undefined) delete process.env.TRANSLATE_API_URL;
    else process.env.TRANSLATE_API_URL = previousUrl;
  }
});
