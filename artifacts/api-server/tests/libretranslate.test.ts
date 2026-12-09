import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer, type Server } from "node:http";
import { TranslationEngineError } from "../src/lib/translation-errors";
import { translateLibreTranslateChunk } from "../src/lib/libretranslate";

const originalUrl = process.env.TRANSLATE_API_URL;
const servers: Server[] = [];

async function withServer(
  handler: (request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  await run(`http://127.0.0.1:${address.port}`);
}

async function withConfig(url: string | undefined, run: () => Promise<void>) {
  if (url === undefined) delete process.env.TRANSLATE_API_URL;
  else process.env.TRANSLATE_API_URL = url;
  await run();
}

test("LibreTranslate sends only the configured English-to-Arabic POST request", async () => {
  await withServer((request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/translate");
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      const parsed = JSON.parse(body);
      assert.deepEqual(parsed, {
        q: "Gold prices rose.",
        source: "en",
        target: "ar",
        format: "text",
      });
      assert.equal("api_key" in parsed, false);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ translatedText: "ارتفعت أسعار الذهب." }));
    });
  }, async baseUrl => {
    await withConfig(baseUrl, async () => {
      assert.equal(await translateLibreTranslateChunk("Gold prices rose."), "ارتفعت أسعار الذهب.");
    });
  });
});

test("LibreTranslate rate limits preserve Retry-After for the persistent queue", async () => {
  let calls = 0;
  const waits: number[] = [];
  await withServer((_request, response) => {
    calls += 1;
    response.statusCode = 429;
    response.setHeader("Retry-After", "120");
    response.end("rate limited");
  }, async baseUrl => {
    await withConfig(baseUrl, async () => {
      await assert.rejects(
        translateLibreTranslateChunk("A message", { wait: async milliseconds => { waits.push(milliseconds); } }),
        (error) => error instanceof TranslationEngineError &&
          error.reason === "service_rate_limited" &&
          error.retryable &&
          error.retryAfterSeconds === 120,
      );
    });
  });
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);
});

test("LibreTranslate service outages remain retryable without exposing response content", async () => {
  const waits: number[] = [];
  let calls = 0;
  await withServer((_request, response) => {
    calls += 1;
    response.statusCode = 503;
    response.end("private upstream diagnostic");
  }, async baseUrl => {
    await withConfig(baseUrl, async () => {
      await assert.rejects(
        translateLibreTranslateChunk("A message", { wait: async milliseconds => { waits.push(milliseconds); } }),
        (error) => error instanceof TranslationEngineError &&
          error.reason === "service_unavailable" &&
          error.retryable &&
          !error.message.includes("private upstream diagnostic") &&
          !error.message.includes("local-test-secret"),
      );
    });
  });
  assert.equal(calls, 4);
  assert.deepEqual(waits, [2_000, 5_000, 10_000]);
});

test("transient LibreTranslate failures retry internally and stop after the first successful response", async () => {
  let calls = 0;
  const waits: number[] = [];
  await withServer((_request, response) => {
    calls += 1;
    if (calls < 3) {
      response.statusCode = 503;
      response.end("temporary failure");
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ translatedText: "ترجمة ناجحة" }));
  }, async baseUrl => {
    await withConfig(baseUrl, async () => {
      assert.equal(
        await translateLibreTranslateChunk("A message", { wait: async milliseconds => { waits.push(milliseconds); } }),
        "ترجمة ناجحة",
      );
    });
  });
  assert.equal(calls, 3);
  assert.deepEqual(waits, [2_000, 5_000]);
});

test("LibreTranslate authorization and other client errors are not retried", async () => {
  for (const [status, expectedReason] of [[401, "service_auth"], [403, "service_auth"], [400, "service_response"]] as const) {
    let calls = 0;
    const waits: number[] = [];
    await withServer((_request, response) => {
      calls += 1;
      response.statusCode = status;
      response.end("client error");
    }, async baseUrl => {
      await withConfig(baseUrl, async () => {
        await assert.rejects(
          translateLibreTranslateChunk("A message", { wait: async milliseconds => { waits.push(milliseconds); } }),
          error => error instanceof TranslationEngineError && error.reason === expectedReason,
        );
      });
    });
    assert.equal(calls, 1);
    assert.deepEqual(waits, []);
  }
});

test("missing LibreTranslate URL fails safely and stays retryable", async () => {
  await withConfig(undefined, async () => {
    await assert.rejects(
      translateLibreTranslateChunk("A message"),
      (error) => error instanceof TranslationEngineError &&
        error.reason === "service_configuration" &&
        error.retryable,
    );
  });
});

after(async () => {
  await Promise.all(servers.map(async server => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }));
  if (originalUrl === undefined) delete process.env.TRANSLATE_API_URL;
  else process.env.TRANSLATE_API_URL = originalUrl;
});
