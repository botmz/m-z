import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer, type Server } from "node:http";
import { TranslationEngineError } from "../src/lib/translation-errors";
import { translateMyMemoryChunk } from "../src/lib/mymemory-translation";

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
  await run(`http://127.0.0.1:${address.port}/get`);
}

test("MyMemory sends a free English-to-Arabic request without an API key", async () => {
  await withServer((request, response) => {
    assert.equal(request.method, "GET");
    const url = new URL(request.url ?? "/", "http://localhost");
    assert.equal(url.searchParams.get("q"), "Gold prices rose.");
    assert.equal(url.searchParams.get("langpair"), "en|ar");
    assert.equal(url.searchParams.has("key"), false);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      responseStatus: 200,
      responseData: { translatedText: "ارتفعت أسعار الذهب &amp; الفضة." },
    }));
  }, async endpoint => {
    assert.equal(await translateMyMemoryChunk("Gold prices rose.", { endpoint }), "ارتفعت أسعار الذهب & الفضة.");
  });
});

test("MyMemory 429 is reported safely so the next provider can be tried", async () => {
  await withServer((_request, response) => {
    response.statusCode = 429;
    response.end("private provider diagnostic");
  }, async endpoint => {
    await assert.rejects(
      translateMyMemoryChunk("Gold prices rose.", { endpoint }),
      error => error instanceof TranslationEngineError &&
        error.reason === "service_rate_limited" &&
        !error.message.includes("private provider diagnostic"),
    );
  });
});

test("MyMemory request chunks stay under 400 characters and preserve separators", async () => {
  const requests: string[] = [];
  await withServer((request, response) => {
    const query = new URL(request.url ?? "/", "http://localhost").searchParams.get("q") ?? "";
    requests.push(query);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      responseStatus: 200,
      responseData: { translatedText: "ترجمة" },
    }));
  }, async endpoint => {
    const result = await translateMyMemoryChunk("market update ".repeat(80), { endpoint });
    assert.ok(requests.length > 1);
    assert.ok(requests.every(query => Array.from(query).length <= 400));
    assert.ok(result.includes(" "));
  });
});

after(async () => {
  await Promise.all(servers.map(async server => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }));
});
