import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer, type Server } from "node:http";
import {
  DEFAULT_GEMINI_MODEL,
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

test("Gemini retries a temporary 503 with growing waits, then succeeds", async () => {
  let calls = 0;
  const waits: number[] = [];
  await withServer((_request, response) => {
    calls += 1;
    if (calls < 3) { response.statusCode = 503; response.end("{}"); return; }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ارتفع الذهب." }] } }] }));
  }, async endpoint => {
    const result = await translateGeminiChunk("Gold rose.", {
      apiKey: "local-test-key", endpoint, allowRequest: () => true,
      retryDelaysMs: [10, 20, 40], sleep: async ms => { waits.push(ms); },
    });
    assert.equal(result, "ارتفع الذهب.");
    assert.equal(calls, 3);
    assert.deepEqual(waits, [10, 20]);
  });
});

test("Gemini stops after the retry limit and does not retry auth errors", async () => {
  let calls = 0;
  await withServer((_request, response) => { calls += 1; response.statusCode = 503; response.end("{}"); }, async endpoint => {
    await assert.rejects(
      translateGeminiChunk("Gold rose.", { apiKey: "k", endpoint, allowRequest: () => true, retryDelaysMs: [1, 1], sleep: async () => {} }),
      (e: unknown) => e instanceof TranslationEngineError && e.reason === "service_unavailable",
    );
    assert.equal(calls, 3);
  });
  calls = 0;
  await withServer((_request, response) => { calls += 1; response.statusCode = 403; response.end("{}"); }, async endpoint => {
    await assert.rejects(
      translateGeminiChunk("Gold rose.", { apiKey: "k", endpoint, allowRequest: () => true, retryDelaysMs: [1, 1], sleep: async () => {} }),
      (e: unknown) => e instanceof TranslationEngineError && e.reason === "service_auth",
    );
    assert.equal(calls, 1);
  });
});
