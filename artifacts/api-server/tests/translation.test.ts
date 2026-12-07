import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import { createTranslationRouter } from "../src/routes/mz/translation";
import { TranslationProviderError, translateToArabic } from "../src/lib/translation";

function mockResponse(translatedText: string, detectedLanguage = "en") {
  return new Response(JSON.stringify({
    responseStatus: 200,
    responseData: { translatedText, detectedLanguage },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

test("Arabic source text passes through byte-for-byte without a provider request", async () => {
  let calls = 0;
  const result = await translateToArabic("رسالة عربية كما هي\nhttps://example.org", [], async () => {
    calls += 1;
    return mockResponse("should not be called");
  });
  assert.equal(calls, 0);
  assert.equal(result.text, "رسالة عربية كما هي\nhttps://example.org");
  assert.equal(result.sourceLanguage, "ar");
  assert.equal(result.translated, false);
});

test("non-Arabic text uses automatic source detection and Arabic target", async () => {
  let requestedUrl = "";
  const result = await translateToArabic("Hello world", [], async (input) => {
    requestedUrl = String(input);
    return mockResponse("مرحبا بالعالم");
  });
  const requestUrl = new URL(requestedUrl);
  assert.equal(requestUrl.searchParams.get("langpair"), "autodetect|ar");
  assert.equal(requestUrl.searchParams.get("q"), "Hello world");
  assert.equal(result.text, "مرحبا بالعالم");
  assert.equal(result.sourceLanguage, "en");
  assert.equal(result.translated, true);
});

test("MyMemory receives a trimmed contact email only when configured", async () => {
  const previousEmail = process.env.MYMEMORY_EMAIL;
  let requestedUrl = "";
  try {
    process.env.MYMEMORY_EMAIL = "  contact@example.org  ";
    await translateToArabic("Hello", [], async (input) => {
      requestedUrl = String(input);
      return mockResponse("مرحبا بالعالم");
    });
    assert.equal(new URL(requestedUrl).searchParams.get("de"), "contact@example.org");

    delete process.env.MYMEMORY_EMAIL;
    requestedUrl = "";
    await translateToArabic("Hello", [], async (input) => {
      requestedUrl = String(input);
      return mockResponse("مرحبا بالعالم");
    });
    assert.equal(new URL(requestedUrl).searchParams.has("de"), false);
  } finally {
    if (previousEmail === undefined) delete process.env.MYMEMORY_EMAIL;
    else process.env.MYMEMORY_EMAIL = previousEmail;
  }
});

test("English lines translate while Arabic lines and source URLs stay unchanged", async () => {
  const requested: string[] = [];
  const result = await translateToArabic("مرحبا\nRead https://example.org/page now", [], async (input) => {
    const query = new URL(String(input)).searchParams.get("q") ?? "";
    requested.push(query);
    return mockResponse(query === "Read" ? "اقرأ" : "الآن");
  });
  assert.deepEqual(requested, ["Read", "now"]);
  assert.equal(result.text, "مرحبا\nاقرأ https://example.org/page الآن");
  assert.equal(result.translated, true);
});

test("mixed Arabic and English is translated while Persian script is not mistaken for Arabic", async () => {
  const mixed = await translateToArabic("مرحبا Hello", [], async () => mockResponse("مرحبا أهلاً", "en"));
  assert.equal(mixed.text, "مرحبا أهلاً");
  assert.equal(mixed.sourceLanguage, "en");

  const persian = await translateToArabic("سلام، حال شما چطور است؟", [], async () => mockResponse("مرحبًا، كيف حالك؟", "fa"));
  assert.equal(persian.text, "مرحبًا، كيف حالك؟");
  assert.equal(persian.sourceLanguage, "fa");
  assert.equal(persian.translated, true);
});

test("hidden Telegram text links keep their URL and receive corrected translated offsets", async () => {
  const result = await translateToArabic("Open docs", [{
    className: "MessageEntityTextUrl", offset: 5, length: 4, url: "https://example.org/docs",
  }], async (input) => {
    const query = new URL(String(input)).searchParams.get("q") ?? "";
    return mockResponse(query === "Open" ? "افتح" : "المستندات");
  });
  assert.equal(result.text, "افتح المستندات");
  assert.deepEqual(result.entities, [{
    className: "MessageEntityTextUrl", offset: 5, length: "المستندات".length, url: "https://example.org/docs",
  }]);
});

test("translation chunks never exceed MyMemory's 500-byte request limit", async () => {
  const byteSizes: number[] = [];
  await translateToArabic("market update ".repeat(70), [], async (input) => {
    const query = new URL(String(input)).searchParams.get("q") ?? "";
    byteSizes.push(Buffer.byteLength(query, "utf8"));
    return mockResponse(`ترجمة ${byteSizes.length}`);
  });
  assert(byteSizes.length > 1);
  assert(byteSizes.every((size) => size <= 450));
});

test("quota or provider errors fail closed without returning the source text", async () => {
  await assert.rejects(
    translateToArabic("English text", [], async () => new Response(JSON.stringify({
      responseStatus: 403,
      responseDetails: "daily quota limit reached",
      responseData: { translatedText: "" },
    }), { status: 200, headers: { "Content-Type": "application/json" } })),
    (error) => error instanceof TranslationProviderError &&
      error.reason === "quota" &&
      !error.message.includes("English text"),
  );
});

test("provider HTTP failures expose a safe status without exposing message text", async () => {
  await assert.rejects(
    translateToArabic("Private English message", [], async () => new Response("forbidden", { status: 403 })),
    (error) => error instanceof TranslationProviderError &&
      error.reason === "provider" &&
      error.providerStatus === 403 &&
      error.message.includes("403") &&
      !error.message.includes("Private English message"),
  );
  await assert.rejects(
    translateToArabic("Private English message", [], async () => new Response("limited", { status: 429 })),
    (error) => error instanceof TranslationProviderError &&
      error.reason === "rate_limit" &&
      !error.message.includes("Private English message"),
  );
});

test("translation provider timeouts are identified without returning source text", async () => {
  await assert.rejects(
    translateToArabic("Private English message", [], async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }),
    (error) => error instanceof TranslationProviderError &&
      error.reason === "timeout" &&
      !error.message.includes("Private English message"),
  );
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

test("translation test endpoint returns the provider's safe diagnostic", async () => {
  const app = express();
  app.use(express.json(), createTranslationRouter(async () => {
    throw new TranslationProviderError("rate_limit", 429);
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
      error: "خدمة MyMemory ترفض الطلبات مؤقتًا (HTTP 429)؛ لم تُرسل الرسالة دون ترجمة.",
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
