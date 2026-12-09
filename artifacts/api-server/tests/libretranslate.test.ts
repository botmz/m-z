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

test("LibreTranslate rate limits provide a bounded Retry-After delay", async () => {
  await withServer((_request, response) => {
    response.statusCode = 429;
    response.setHeader("Retry-After", "120");
    response.end("rate limited");
  }, async baseUrl => {
    await withConfig(baseUrl, async () => {
      await assert.rejects(
        translateLibreTranslateChunk("A message"),
        (error) => error instanceof TranslationEngineError &&
          error.reason === "service_rate_limited" &&
          error.retryable &&
          error.retryAfterSeconds === 120,
      );
    });
  });
});

test("LibreTranslate service outages remain retryable without exposing response content", async () => {
  await withServer((_request, response) => {
    response.statusCode = 503;
    response.end("private upstream diagnostic");
  }, async baseUrl => {
    await withConfig(baseUrl, async () => {
      await assert.rejects(
        translateLibreTranslateChunk("A message"),
        (error) => error instanceof TranslationEngineError &&
          error.reason === "service_unavailable" &&
          error.retryable &&
          !error.message.includes("private upstream diagnostic") &&
          !error.message.includes("local-test-secret"),
      );
    });
  });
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
