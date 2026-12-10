import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import { createTranslationRouter } from "../src/routes/mz/translation";
import {
  clearTranslationMemoryCache,
  translationMemoryCacheStats,
  TranslationEngineError,
  translateToArabic,
} from "../src/lib/translation";
import { applyFinancialGlossary } from "../src/lib/translation-glossary";
import { translateWithProviderFallback } from "../src/lib/translation-providers";

test("Arabic source text passes through byte-for-byte without starting the translation engine", async () => {
  let calls = 0;
  const result = await translateToArabic("رسالة عربية كما هي\nhttps://example.org", [], async () => {
    calls += 1;
    return "should not be called";
  });
  assert.equal(calls, 0);
  assert.equal(result.text, "رسالة عربية كما هي\nhttps://example.org");
  assert.equal(result.sourceLanguage, "ar");
  assert.equal(result.translated, false);
});

test("URL and number-only input bypasses every translation engine", async () => {
  clearTranslationMemoryCache();
  let calls = 0;
  for (const input of ["https://example.org/market", "XAUUSD 2,675.45 +4.2%"]) {
    const result = await translateToArabic(input, [], async () => {
      calls += 1;
      return "يجب ألا يُستدعى المحرك";
    });
    assert.equal(result.text, input);
    assert.equal(result.translated, false);
  }
  assert.equal(calls, 0);
});

test("English text is translated locally and marked as English", async () => {
  clearTranslationMemoryCache();
  let requested = "";
  const result = await translateToArabic("Hello world", [], async (input) => {
    requested = input;
    return "مرحبا بالعالم";
  });
  assert.equal(requested, "Hello world");
  assert.equal(result.text, "مرحبا بالعالم");
  assert.equal(result.sourceLanguage, "en");
  assert.equal(result.translated, true);
});

test("English lines translate while Arabic lines and source URLs stay unchanged", async () => {
  clearTranslationMemoryCache();
  const requested: string[] = [];
  const result = await translateToArabic("مرحبا\nRead https://example.org/page now", [], async (input) => {
    requested.push(input);
    return input === "Read" ? "اقرأ" : "الآن";
  });
  assert.deepEqual(requested, ["Read", "now"]);
  assert.equal(result.text, "مرحبا\nاقرأ https://example.org/page الآن");
  assert.equal(result.translated, true);
});

test("financial identifiers, prices, time, dates, handles, emails, and URLs stay byte-for-byte unchanged", async () => {
  clearTranslationMemoryCache();
  const protectedValues = [
    "BTCUSDT",
    "+4.2%",
    "09:30",
    "2026-12-09",
    "@cointrend",
    "ops@example.org",
    "https://example.org/market",
  ];
  const input = "Gold prices rose: BTCUSDT +4.2% at 09:30 on 2026-12-09. Contact @cointrend and ops@example.org; details https://example.org/market";
  const requested: string[] = [];
  const result = await translateToArabic(input, [], async (chunk) => {
    requested.push(chunk);
    return "نص عربي";
  });
  for (const value of protectedValues) {
    assert.ok(result.text.includes(value), `expected original token ${value}`);
    assert.ok(requested.every(chunk => !chunk.includes(value)), `translator must not receive ${value}`);
  }
  assert.match(result.text, /\p{Script=Arabic}/u);
});

test("common financial terms use the Arabic glossary without sending them to LibreTranslate", async () => {
  clearTranslationMemoryCache();
  const requested: string[] = [];
  const result = await translateToArabic("Bullish support resistance Long Short Bearish", [], async input => {
    requested.push(input);
    return input;
  });
  assert.deepEqual(requested, []);
  assert.equal(result.text, "صعودي دعم مقاومة شراء بيع هبوطي");
  assert.equal(result.translated, true);
  assert.deepEqual(applyFinancialGlossary("long-term bullish"), {
    text: "long-term صعودي",
    applied: true,
  });
});

test("Forex sentence falls back from a failed Gemini request and preserves market values", async () => {
  clearTranslationMemoryCache();
  const requests: string[] = [];
  const input = "Bullish gold prices rose 18 pips to 2,675.45 as XAUUSD advanced.";
  const result = await translateToArabic(input, [], chunk => translateWithProviderFallback(chunk, [
    {
      name: "gemini",
      translate: async () => { throw new TranslationEngineError("service_rate_limited"); },
    },
    {
      name: "mymemory",
      translate: async text => {
        requests.push(text);
        return `ترجمة ${text}`;
      },
    },
  ]));

  assert.equal(result.translated, true);
  assert.match(result.text, /صعودي/u);
  assert.match(result.text, /XAUUSD/u);
  assert.match(result.text, /18/u);
  assert.match(result.text, /2,675\.45/u);
  assert.match(result.text, /\p{Script=Arabic}/u);
  assert.ok(requests.length > 0);
  assert.ok(requests.every(text => !/XAUUSD|2,675\.45|18/u.test(text)));
});

test("punctuation and spacing survive when translation surrounds a protected ticker", async () => {
  clearTranslationMemoryCache();
  const requested: string[] = [];
  const result = await translateToArabic("BTCUSDT. Visit https://example.org", [], async input => {
    requested.push(input);
    return "زيارة";
  });
  assert.deepEqual(requested, [". Visit"]);
  assert.equal(result.text, "BTCUSDT. زيارة https://example.org");
});

test("mixed Arabic and English is translated while Persian script is not mistaken for Arabic", async () => {
  clearTranslationMemoryCache();
  const mixed = await translateToArabic("مرحبا Hello", [], async () => "أهلاً");
  assert.equal(mixed.text, "مرحبا أهلاً");
  assert.equal(mixed.sourceLanguage, "en");

  let calls = 0;
  await assert.rejects(
    translateToArabic("سلام، حال شما چطور است؟", [], async () => {
      calls += 1;
      return "مرحبًا، كيف حالك؟";
    }),
    (error) => error instanceof TranslationEngineError && error.reason === "unsupported_language",
  );
  assert.equal(calls, 0);
});

test("hidden Telegram text links keep their URL and receive corrected translated offsets", async () => {
  clearTranslationMemoryCache();
  const result = await translateToArabic("Open docs", [{
    className: "MessageEntityTextUrl", offset: 5, length: 4, url: "https://example.org/docs",
  }], async (input) => {
    return input === "Open" ? "افتح" : "المستندات";
  });
  assert.equal(result.text, "افتح المستندات");
  assert.deepEqual(result.entities, [{
    className: "MessageEntityTextUrl", offset: 5, length: "المستندات".length, url: "https://example.org/docs",
  }]);
});

test("LibreTranslate requests stay within the configured 1800-byte limit", async () => {
  clearTranslationMemoryCache();
  const byteSizes: number[] = [];
  await translateToArabic("market update ".repeat(250), [], async (input) => {
    byteSizes.push(Buffer.byteLength(input, "utf8"));
    return `ترجمة ${byteSizes.length}`;
  });
  assert(byteSizes.length > 1);
  assert(byteSizes.every((size) => size <= 1_800));
});

test("the bounded cache deduplicates concurrent identical translation requests", async () => {
  clearTranslationMemoryCache();
  let calls = 0;
  const translator = async () => {
    calls += 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    return "ارتفعت أسعار الذهب";
  };
  const [first, second] = await Promise.all([
    translateToArabic("Unique cache fixture for a local translation.", [], translator),
    translateToArabic("Unique cache fixture for a local translation.", [], translator),
  ]);
  assert.equal(first.text, second.text);
  assert.equal(calls, 1);
});

test("clearing the temporary cache does not cancel an in-flight translation", async () => {
  clearTranslationMemoryCache();
  let release!: (value: string) => void;
  let started!: () => void;
  const translationStarted = new Promise<void>(resolve => { started = resolve; });
  const translation = translateToArabic("Cache cleanup must not cancel this English message.", [], async () => {
    started();
    return new Promise<string>(resolve => { release = resolve; });
  });
  await translationStarted;
  const cleared = clearTranslationMemoryCache();
  assert.equal(cleared.inFlightPreserved, 1);
  assert.equal(translationMemoryCacheStats().inFlight, 1);
  release("يجب ألا يوقف تنظيف الذاكرة الترجمة الجارية");
  assert.equal((await translation).translated, true);
  assert.equal(translationMemoryCacheStats().inFlight, 0);
});

test("translation service errors stay explicit and cannot expose source text", async () => {
  await assert.rejects(
    translateToArabic("Private English message", [], async () => {
      throw new TranslationEngineError("service_unavailable");
    }),
    (error) => error instanceof TranslationEngineError &&
      error.reason === "service_unavailable" &&
      error.retryable &&
      !error.message.includes("Private English message"),
  );
});

test("an English-only model response is rejected and remains retryable", async () => {
  await assert.rejects(
    translateToArabic("English words must not leak to a destination.", [], async input => input),
    (error) => error instanceof TranslationEngineError &&
      error.reason === "invalid_translation" &&
      error.retryable,
  );
});

test("an untranslated word is preserved while the surrounding message is translated", async () => {
  const result = await translateToArabic("Price moved after OpenAI update.", [], async chunk =>
    chunk.includes("OpenAI") ? chunk : "نص مترجم",
  );
  assert.equal(result.translated, true);
  assert.match(result.text, /OpenAI/u);
  assert.match(result.text, /نص مترجم/u);
  assert.notEqual(result.text, "Price moved after OpenAI update.");
});

test("a long English-only model response is retried in smaller chunks before failing closed", async () => {
  clearTranslationMemoryCache();
  const input = "Gold prices rose after the latest market update and investors watched the central bank decision closely.";
  const requests: string[] = [];
  const result = await translateToArabic(input, [], async (chunk) => {
    requests.push(chunk);
    return chunk === input ? chunk : "ترجمة عربية";
  });

  assert.equal(result.translated, true);
  assert.match(result.text, /\p{Script=Arabic}/u);
  assert.equal(result.text.includes(input), false);
  assert.equal(requests[0], input);
  assert.equal(requests.length, 3);
});

test("a short English phrase gets a safe smaller-chunk retry when the full phrase is unchanged", async () => {
  clearTranslationMemoryCache();
  const requests: string[] = [];
  const result = await translateToArabic("Gold rises", [], async (chunk) => {
    requests.push(chunk);
    return chunk === "Gold rises" ? chunk : chunk === "Gold" ? "الذهب" : "يرتفع";
  });

  assert.equal(result.text, "الذهب يرتفع");
  assert.deepEqual(requests, ["Gold rises", "Gold", "rises"]);
});

test("translation test endpoint uses the validated preview response", async () => {
  const app = express();
  app.use(express.json(), createTranslationRouter(async (text) => ({
    text: `ترجمة: ${text}`,
    entities: [],
    sourceLanguage: "en",
    translated: true,
  })));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/translation/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Hello" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      translatedText: "ترجمة: Hello",
      sourceLanguage: "en",
      translated: true,
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("translation test endpoint returns the service's safe diagnostic", async () => {
  const app = express();
  app.use(express.json(), createTranslationRouter(async () => {
    throw new TranslationEngineError("service_unavailable");
  }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/translation/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Private English message" }),
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {
      error: "تعذر الاتصال بمزود الترجمة. سيحاول النظام محركاً مجانياً آخر، وإذا فشلت المحركات كلها فسيُرسل النص الأصلي.",
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
