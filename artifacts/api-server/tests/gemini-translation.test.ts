import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer, type Server } from "node:http";
import {
  DEFAULT_GEMINI_MODEL,
  configuredGeminiApiKeys,
  translateGeminiChunk,
} from "../src/lib/gemini-translation";
import { TranslationEngineError } from "../src/lib/translation-errors";
import { createPerMinuteLimiter } from "../src/lib/translation-rate-limit";

const servers: Server[] = [];

async function withServer(
  handler: (request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => void,
  run: (endpoint: string) => Promise<void>,
) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  await run(`http://127.0.0.1:${address.port}/v1beta/models/gemini-3.8-flash:generateContent`);
}

test("Gemini uses the verified Flash model, a private header, and translation-only instructions", async () => {
  assert.equal(DEFAULT_GEMINI_MODEL, "gemini-3.8-flash");
  await withServer(async (request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1beta/models/gemini-3.8-flash:generateContent");
    assert.equal(request.headers["x-goog-api-key"], "local-test-key");
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      const parsed = JSON.parse(body);
      assert.equal(parsed.contents[0].parts[0].text, "Gold prices rose.");
      assert.match(parsed.systemInstruction.parts[0].text, /Return only the Arabic translation/u);
      assert.match(parsed.systemInstruction.parts[0].text, /every number, price, financial symbol/u);
      assert.equal(parsed.generationConfig.temperature, 0);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: "ارتفعت أسعار الذهب." }] } }],
      }));
    });
  }, async endpoint => {
    assert.equal(await translateGeminiChunk("Gold prices rose.", {
      apiKey: "local-test-key",
      model: "gemini-3.8-flash",
      endpoint,
      allowRequest: () => true,
    }), "ارتفعت أسعار الذهب.");
  });
});

test("Gemini 429 returns a safe typed rate-limit error", async () => {
  await withServer((_request, response) => {
    response.statusCode = 429;
    response.end("private provider diagnostic");
  }, async endpoint => {
    await assert.rejects(
      translateGeminiChunk("Gold rose.", {
        apiKey: "local-test-key",
        endpoint,
        allowRequest: () => true,
      }),
      error => error instanceof TranslationEngineError &&
        error.reason === "service_rate_limited" &&
        !error.message.includes("local-test-key") &&
        !error.message.includes("private provider diagnostic"),
    );
  });
});

test("Gemini reads comma-separated keys in order and falls back to the legacy single key", () => {
  const previousKeys = process.env.GEMINI_API_KEYS;
  const previousKey = process.env.GEMINI_API_KEY;
  try {
    process.env.GEMINI_API_KEYS = " first-key, second-key, first-key ,, ";
    process.env.GEMINI_API_KEY = "legacy-key";
    assert.deepEqual(configuredGeminiApiKeys(), ["first-key", "second-key"]);

    delete process.env.GEMINI_API_KEYS;
    assert.deepEqual(configuredGeminiApiKeys(), ["legacy-key"]);

    process.env.GEMINI_API_KEYS = " , ";
    assert.deepEqual(configuredGeminiApiKeys(), ["legacy-key"]);

    delete process.env.GEMINI_API_KEYS;
    process.env.GEMINI_API_KEY = "legacy-first-key, legacy-second-key";
    assert.deepEqual(configuredGeminiApiKeys(), ["legacy-first-key", "legacy-second-key"]);
  } finally {
    if (previousKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = previousKeys;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test("Gemini starts with key one, switches after 429, and returns to key one next time", async () => {
  const receivedKeys: string[] = [];
  let requestNumber = 0;
  await withServer((request, response) => {
    receivedKeys.push(String(request.headers["x-goog-api-key"]));
    requestNumber += 1;
    response.setHeader("Content-Type", "application/json");
    if (requestNumber === 1) {
      response.statusCode = 429;
      response.end(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }));
      return;
    }
    response.end(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "ارتفعت الأسعار." }] } }],
    }));
  }, async endpoint => {
    const options = {
      apiKeys: ["first-test-key", "second-test-key"],
      endpoint,
      allowRequest: () => true,
    };
    assert.equal(await translateGeminiChunk("Prices rose.", options), "ارتفعت الأسعار.");
    assert.equal(await translateGeminiChunk("Prices rose again.", options), "ارتفعت الأسعار.");
    assert.deepEqual(receivedKeys, ["first-test-key", "second-test-key", "first-test-key"]);
  });
});

test("Gemini switches keys when the provider reports quota exhaustion or overload", async () => {
  const receivedKeys: string[] = [];
  let requestNumber = 0;
  await withServer((request, response) => {
    receivedKeys.push(String(request.headers["x-goog-api-key"]));
    requestNumber += 1;
    response.setHeader("Content-Type", "application/json");
    if (requestNumber === 1 || requestNumber === 3) {
      response.statusCode = requestNumber === 1 ? 403 : 503;
      response.end(JSON.stringify({
        error: {
          ...(requestNumber === 1 ? { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded." } : {}),
        },
      }));
      return;
    }
    response.end(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "ترجمة ناجحة." }] } }],
    }));
  }, async endpoint => {
    const options = {
      apiKeys: ["first-test-key", "second-test-key"],
      endpoint,
      allowRequest: () => true,
    };
    assert.equal(await translateGeminiChunk("English text.", options), "ترجمة ناجحة.");
    assert.equal(await translateGeminiChunk("More English text.", options), "ترجمة ناجحة.");
    assert.deepEqual(receivedKeys, [
      "first-test-key",
      "second-test-key",
      "first-test-key",
      "second-test-key",
    ]);
  });
});

test("Gemini tries the next key when the first key is rejected", async () => {
  const receivedKeys: string[] = [];
  let requestNumber = 0;
  await withServer((request, response) => {
    receivedKeys.push(String(request.headers["x-goog-api-key"]));
    requestNumber += 1;
    response.setHeader("Content-Type", "application/json");
    if (requestNumber === 1) {
      response.statusCode = 403;
      response.end(JSON.stringify({ error: { status: "PERMISSION_DENIED", message: "API key rejected." } }));
      return;
    }
    response.end(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "تمت الترجمة." }] } }],
    }));
  }, async endpoint => {
    assert.equal(await translateGeminiChunk("English text.", {
      apiKeys: ["rejected-test-key", "working-test-key"],
      endpoint,
      allowRequest: () => true,
    }), "تمت الترجمة.");
    assert.deepEqual(receivedKeys, ["rejected-test-key", "working-test-key"]);
  });
});

test("Gemini can use the next key when only the first key reaches the local request limit", async () => {
  const receivedKeys: string[] = [];
  const allowedKeyIndexes: number[] = [];
  await withServer((request, response) => {
    receivedKeys.push(String(request.headers["x-goog-api-key"]));
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "ترجمة ناجحة." }] } }],
    }));
  }, async endpoint => {
    assert.equal(await translateGeminiChunk("English text.", {
      apiKeys: ["first-test-key", "second-test-key"],
      endpoint,
      allowRequest: keyIndex => {
        allowedKeyIndexes.push(keyIndex);
        return keyIndex === 1;
      },
    }), "ترجمة ناجحة.");
    assert.deepEqual(allowedKeyIndexes, [0, 1]);
    assert.deepEqual(receivedKeys, ["second-test-key"]);
  });
});

test("the sliding-window limiter rejects excess requests and opens again after one minute", () => {
  let now = 10_000;
  const limiter = createPerMinuteLimiter(2, () => now);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  assert.equal(limiter.getUsage(), 2);
  now += 60_001;
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.getUsage(), 1);
});

after(async () => {
  await Promise.all(servers.map(async server => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }));
});
