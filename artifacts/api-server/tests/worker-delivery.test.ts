import { after, test } from "node:test";
import assert from "node:assert/strict";
import { pool, channelRow } from "../src/lib/store";
import { processDelivery, recoverInterruptedDeliveries } from "../src/lib/worker";
import { ingest } from "../src/lib/telegram-reader";
import { processPendingSignature, recoverInterruptedSignatures } from "../src/lib/signature-worker";
import { TelegramApiError } from "../src/lib/telegram-bot";
import { TranslationEngineError } from "../src/lib/translation";
import { Api } from "teleproto";
import { normalizeRouteContentSettings, routeContentSettingsKey } from "../src/lib/route-content";
import { createSendPlan, CURRENT_LINK_POLICY_VERSION } from "../src/lib/composition";
import express from "express";
import { mergeSettings, operationsRouter } from "../src/routes/mz/operations";
import { SaveSettingsBody } from "@workspace/api-zod";

// Exercise the real persisted queue and worker, replacing only external sends and
// the global pause setting. Future due dates keep the running worker off fixtures.
async function fixture(text: string, run: (f: {
  id: number;
  sourceId: number;
  sourceKey: string;
  destinationKey: string;
  setTranslationPending: () => Promise<unknown>;
  setStatus: (status: string) => Promise<unknown>;
  enableFilter: () => Promise<unknown>;
  setText: (text: string) => Promise<unknown>;
  saveMedia: (kind: string, data: Buffer, mimeType: string, filename: string) => Promise<unknown>;
  savePlan: (parts: string[], sentIds?: number[], translated?: boolean) => Promise<unknown>;
  excludeTexts: (texts: string[]) => Promise<unknown>;
  state: () => Promise<Record<string, any>>;
}) => Promise<void>, entities: unknown[] = []) {
  const suffix = `${process.pid}_${Date.now()}_${++sequence}`;
  let sourceId: number | undefined;
  let destinationId: number | undefined;
  let messageId: number | undefined;
  const config = {
    translate: true, targetLanguage: "ar", skipMessagesWithLinks: false,
    attachSource: false, mediaMode: "include", filter: "all",
    marketEnabled: false, signatureEnabled: false, format: "plain",
  };
  try {
    sourceId = (await pool.query(
      "INSERT INTO source_channels(name,username,enabled,config) VALUES($1,$2,true,$3) RETURNING id",
      [`worker source ${suffix}`, `@mz_worker_src_${suffix}`, JSON.stringify(config)],
    )).rows[0].id;
    destinationId = (await pool.query(
      "INSERT INTO destination_channels(name,username,enabled,config) VALUES($1,$2,true,$3) RETURNING id",
      [`worker destination ${suffix}`, `@mz_worker_dst_${suffix}`, JSON.stringify(config)],
    )).rows[0].id;
    await pool.query("INSERT INTO routing_rules(source_id,destination_id) VALUES($1,$2)", [sourceId, destinationId]);
    messageId = (await pool.query(
      `INSERT INTO messages(source_id,source_key,telegram_message_id,text,entities)
       VALUES($1,$2,1,$3,$4) RETURNING id`,
      [sourceId, `@mz_worker_src_${suffix}`, text, JSON.stringify(entities)],
    )).rows[0].id;
    const id = (await pool.query(
      `INSERT INTO message_deliveries(message_id,destination_id,destination_key,next_attempt_at)
       VALUES($1,$2,$3,now()+interval '1 day') RETURNING id`,
      [messageId, destinationId, `@mz_worker_dst_${suffix}`],
    )).rows[0].id;
    await run({
      id,
      sourceId,
      sourceKey: `@mz_worker_src_${suffix}`,
      destinationKey: `@mz_worker_dst_${suffix}`,
      setTranslationPending: () => pool.query(
        "UPDATE message_deliveries SET translation_status='pending_translation' WHERE id=$1",
        [id],
      ),
      setStatus: status => pool.query("UPDATE message_deliveries SET status=$2 WHERE id=$1", [id, status]),
      enableFilter: () => pool.query(
        `UPDATE source_channels SET config=jsonb_set(config,'{skipMessagesWithLinks}','true') WHERE id=$1`,
        [sourceId],
      ),
      setText: text => pool.query("UPDATE messages SET text=$2 WHERE id=$1", [messageId, text]),
      saveMedia: (kind, data, mimeType, filename) => pool.query(
        "UPDATE messages SET has_photo=true,media_kind=$2,media_data=$3,media_mime_type=$4,media_filename=$5 WHERE id=$1",
        [messageId, kind, data, mimeType, filename],
      ),
      savePlan: (parts, sentIds = [], translated = false) => pool.query(
        `UPDATE message_deliveries SET send_plan=$2,telegram_message_ids=$3,status=$4,translation_status=$5 WHERE id=$1`,
        [id, JSON.stringify(parts.map(text => ({
          method: "sendMessage", text, hideSourceLink: false, removeLinks: false,
          linkPolicyVersion: CURRENT_LINK_POLICY_VERSION,
          contentSettingsHash: routeContentSettingsKey(normalizeRouteContentSettings(undefined, true)),
        }))), JSON.stringify(sentIds), sentIds.length ? "retrying" : "pending",
        translated ? "translated" : "not_requested"],
      ),
      excludeTexts: (texts) => pool.query(
        `UPDATE routing_rules SET content_settings=COALESCE(content_settings,'{}'::jsonb) || jsonb_build_object('excludedTexts',$3::jsonb)
         WHERE source_id=$1 AND destination_id=$2`,
        [sourceId, destinationId, JSON.stringify(texts)],
      ),
      state: async () => (await pool.query("SELECT * FROM message_deliveries WHERE id=$1", [id])).rows[0],
    });
  } finally {
    if (messageId) await pool.query("DELETE FROM messages WHERE id=$1", [messageId]);
    if (sourceId) await pool.query("DELETE FROM source_channels WHERE id=$1", [sourceId]);
    if (destinationId) await pool.query("DELETE FROM destination_channels WHERE id=$1", [destinationId]);
  }
}
let sequence = 0;
const workerEnabled = async () => true;
const noSend = async () => { assert.fail("Telegram Bot API must not be called"); };

test("enabling link removal skips an already queued URL-only message without a Bot API call", async () => {
  await fixture("https://example.org/report", async f => {
    await f.savePlan(["https://example.org/report"]);
    await f.enableFilter();
    await processDelivery(f.id, { api: noSend, workerEnabled });
    const state = await f.state();
    assert.equal(state.status, "skipped");
    assert.match(state.error, /تم تجاوز المنشور/);
    assert.deepEqual(state.telegram_message_ids, []);
    const attempts = await pool.query("SELECT status,detail FROM delivery_attempts WHERE delivery_id=$1 AND status='skipped'", [f.id]);
    assert.equal(attempts.rowCount, 1);
    assert.match(attempts.rows[0].detail, /لا يوجد نص/);
  });
});

test("an excluded full source text skips its queued delivery without sending prices or a signature", async () => {
  await fixture("صباح الخير", async f => {
    await f.excludeTexts(["صباح الخير"]);
    await processDelivery(f.id, { api: noSend, workerEnabled });
    const state = await f.state();
    assert.equal(state.status, "skipped");
    assert.match(state.error, /مستثنى/);
    assert.deepEqual(state.telegram_message_ids, []);
    assert.equal(state.send_plan, null);
  });
});

test("one standalone signature is queued per five sent messages and interrupted sends are not repeated", async () => {
  const suffix = `${process.pid}_${Date.now()}_${++sequence}`;
  const signatureText = `UNIT_SIGNATURE_${suffix}`;
  let sourceId: number | undefined;
  let destinationId: number | undefined;
  const messageIds: number[] = [];
  const apiCalls: Array<{ method: string; body: any }> = [];
  try {
    sourceId = (await pool.query(
      "INSERT INTO source_channels(name,username,enabled,config) VALUES($1,$2,true,$3) RETURNING id",
      [`signature source ${suffix}`, `@mz_sig_src_${suffix}`, JSON.stringify({ skipMessagesWithLinks: false })],
    )).rows[0].id;
    destinationId = (await pool.query(
      "INSERT INTO destination_channels(name,username,enabled,config) VALUES($1,$2,true,$3) RETURNING id",
      [`signature destination ${suffix}`, `@mz_sig_dst_${suffix}`, JSON.stringify({
        signatureEnabled: true, suffix: signatureText, attachSource: false,
      })],
    )).rows[0].id;
    await pool.query(
      "INSERT INTO routing_rules(source_id,destination_id,content_settings) VALUES($1,$2,$3)",
      [sourceId, destinationId, JSON.stringify({ showSignature: true })],
    );

    const contentHash = routeContentSettingsKey(normalizeRouteContentSettings({ showSignature: true }, true));
    for (let index = 0; index < 10; index++) {
      const messageId = (await pool.query(
        `INSERT INTO messages(source_id,source_key,telegram_message_id,text)
         VALUES($1,$2,$3,$4) RETURNING id`,
        [sourceId, `@mz_sig_src_${suffix}`, index + 1, `message ${index + 1}`],
      )).rows[0].id;
      messageIds.push(messageId);
      const deliveryId = (await pool.query(
        `INSERT INTO message_deliveries(message_id,destination_id,destination_key,status,send_plan,telegram_message_ids,next_attempt_at)
         VALUES($1,$2,$3,'retrying',$4,$5,now()+interval '1 day') RETURNING id`,
        [
          messageId,
          destinationId,
          `@mz_sig_dst_${suffix}`,
          JSON.stringify([{
            method: "sendMessage", text: `message ${index + 1}`, hideSourceLink: false,
            removeLinks: false, linkPolicyVersion: CURRENT_LINK_POLICY_VERSION, contentSettingsHash: contentHash,
          }]),
          JSON.stringify([9000 + index]),
        ],
      )).rows[0].id;
      await processDelivery(deliveryId, {
        workerEnabled,
        api: async () => assert.fail("Already confirmed message parts must not be sent again"),
      });
      if (index === 4) {
        const pending = await pool.query(
          "SELECT status FROM destination_signature_outbox WHERE destination_id=$1",
          [destinationId],
        );
        assert.deepEqual(pending.rows.map(row => row.status), ["pending"]);
        assert.equal(await processPendingSignature({
          api: async (method, body) => {
            apiCalls.push({ method, body });
            return { message_id: 19001 };
          },
        }), true);
        assert.equal(await processPendingSignature({
          api: async () => assert.fail("A sent signature must not be repeated"),
        }), false);
      }
    }

    const events = await pool.query(
      "SELECT id,status FROM destination_signature_outbox WHERE destination_id=$1 ORDER BY id",
      [destinationId],
    );
    assert.equal(events.rows.length, 2);
    assert.equal(events.rows[0].status, "sent");
    assert.equal(events.rows[1].status, "pending");
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0]?.method, "sendMessage");
    assert.equal(apiCalls[0]?.body.text, signatureText);

    await pool.query(
      "UPDATE destination_signature_outbox SET status='sending' WHERE id=$1",
      [events.rows[1].id],
    );
    await recoverInterruptedSignatures();
    assert.equal(await processPendingSignature({
      api: async () => assert.fail("Interrupted signature sends must not be retried automatically"),
    }), false);
    const recovered = await pool.query(
      "SELECT status FROM destination_signature_outbox WHERE id=$1",
      [events.rows[1].id],
    );
    assert.equal(recovered.rows[0].status, "unknown");
  } finally {
    if (messageIds.length) await pool.query("DELETE FROM messages WHERE id=ANY($1::int[])", [messageIds]);
    if (sourceId) await pool.query("DELETE FROM source_channels WHERE id=$1", [sourceId]);
    if (destinationId) await pool.query("DELETE FROM destination_channels WHERE id=$1", [destinationId]);
  }
});

test("periodic signature settings use their custom interval and send the saved photo with a link button", async () => {
  const suffix = `${process.pid}_${Date.now()}_${++sequence}`;
  const photoPath = `/media/scheduled/8eeb508c-aeac-4a31-a9b4-1dba31d87d30.jpg`;
  const linkUrl = "https://example.org/offer";
  let sourceId: number | undefined;
  let destinationId: number | undefined;
  const messageIds: number[] = [];
  const apiCalls: Array<{ method: string; body: any }> = [];
  try {
    sourceId = (await pool.query(
      "INSERT INTO source_channels(name,username,enabled,config) VALUES($1,$2,true,$3) RETURNING id",
      [`periodic source ${suffix}`, `@mz_periodic_src_${suffix}`, JSON.stringify({ skipMessagesWithLinks: false })],
    )).rows[0].id;
    destinationId = (await pool.query(
      "INSERT INTO destination_channels(name,username,enabled,config) VALUES($1,$2,true,$3) RETURNING id",
      [`periodic destination ${suffix}`, `@mz_periodic_dst_${suffix}`, JSON.stringify({ signatureEnabled: false, suffix: "" })],
    )).rows[0].id;
    await pool.query(
      "INSERT INTO routing_rules(source_id,destination_id,content_settings) VALUES($1,$2,$3)",
      [sourceId, destinationId, JSON.stringify({ showSignature: false })],
    );
    await pool.query(
      `INSERT INTO destination_periodic_signatures(
        destination_id,enabled,count_every,text,photo_object_path,photo_mime_type,
        photo_filename,photo_size,link_url
      ) VALUES($1,true,3,'توقيع مستقل',$2,'image/jpeg','periodic.jpg',4,$3)`,
      [destinationId, photoPath, linkUrl],
    );

    const contentHash = routeContentSettingsKey(normalizeRouteContentSettings({ showSignature: false }, true));
    for (let index = 0; index < 3; index++) {
      const messageId = (await pool.query(
        `INSERT INTO messages(source_id,source_key,telegram_message_id,text)
         VALUES($1,$2,$3,$4) RETURNING id`,
        [sourceId, `@mz_periodic_src_${suffix}`, index + 1, `periodic message ${index + 1}`],
      )).rows[0].id;
      messageIds.push(messageId);
      const deliveryId = (await pool.query(
        `INSERT INTO message_deliveries(message_id,destination_id,destination_key,status,send_plan,telegram_message_ids)
         VALUES($1,$2,$3,'retrying',$4,$5) RETURNING id`,
        [
          messageId,
          destinationId,
          `@mz_periodic_dst_${suffix}`,
          JSON.stringify([{
            method: "sendMessage", text: `periodic message ${index + 1}`, hideSourceLink: false,
            removeLinks: false, linkPolicyVersion: CURRENT_LINK_POLICY_VERSION, contentSettingsHash: contentHash,
          }]),
          JSON.stringify([9100 + index]),
        ],
      )).rows[0].id;
      await processDelivery(deliveryId, {
        workerEnabled,
        api: async () => assert.fail("Already confirmed message parts must not be sent again"),
      });
    }

    const event = await pool.query(
      `SELECT status,text,photo_object_path,photo_mime_type,photo_filename,photo_size,link_url
       FROM destination_signature_outbox WHERE destination_id=$1`,
      [destinationId],
    );
    assert.equal(event.rows.length, 1);
    assert.equal(event.rows[0].status, "pending");
    assert.equal(event.rows[0].text, "توقيع مستقل");
    assert.equal(event.rows[0].photo_object_path, photoPath);
    assert.equal(event.rows[0].link_url, linkUrl);
    await pool.query(
      `UPDATE destination_signature_outbox
       SET text='توقيع قديم',photo_object_path=NULL,photo_mime_type=NULL,
         photo_filename=NULL,photo_size=NULL,link_url='https://example.org/old'
       WHERE destination_id=$1`,
      [destinationId],
    );
    assert.equal(await processPendingSignature({
      downloadMedia: async (objectPath, mimeType, size) => {
        assert.equal(objectPath, photoPath);
        assert.equal(mimeType, "image/jpeg");
        assert.equal(size, 4);
        return Buffer.from("jpeg");
      },
      api: async (method, body) => {
        apiCalls.push({ method, body });
        return { message_id: 29001 };
      },
    }), true);
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0]?.method, "sendPhoto");
    const form = apiCalls[0]?.body as FormData;
    assert.equal(form.get("chat_id"), `@mz_periodic_dst_${suffix}`);
    assert.equal(form.get("caption"), "توقيع مستقل");
    assert.deepEqual(JSON.parse(String(form.get("reply_markup"))), {
      inline_keyboard: [[{ text: "فتح الرابط", url: linkUrl }]],
    });
    const counter = await pool.query(
      "SELECT messages_since_last_signature FROM destination_signature_state WHERE destination_id=$1",
      [destinationId],
    );
    assert.equal(counter.rows[0].messages_since_last_signature, 0);
    const completed = await pool.query(
      `SELECT status,text,photo_object_path,photo_mime_type,photo_filename,photo_size,link_url
       FROM destination_signature_outbox WHERE destination_id=$1`,
      [destinationId],
    );
    assert.equal(completed.rows[0].status, "sent");
    assert.equal(completed.rows[0].text, "توقيع مستقل");
    assert.equal(completed.rows[0].photo_object_path, photoPath);
    assert.equal(completed.rows[0].link_url, linkUrl);
  } finally {
    if (messageIds.length) await pool.query("DELETE FROM messages WHERE id=ANY($1::int[])", [messageIds]);
    if (sourceId) await pool.query("DELETE FROM source_channels WHERE id=$1", [sourceId]);
    if (destinationId) await pool.query("DELETE FROM destination_channels WHERE id=$1", [destinationId]);
  }
});

test("queued linked content is rebuilt without URLs and sent once, never discarded wholesale", async () => {
  await fixture("Gold rose 2.5% https://example.org/report", async f => {
    await f.savePlan(["Gold rose 2.5% https://example.org/report"]);
    await f.enableFilter();
    const requests: unknown[] = [];
    const api = async (method: string, body: unknown) => {
      requests.push({ method, body });
      return { message_id: 201 };
    };
    await processDelivery(f.id, { api, workerEnabled });
    await processDelivery(f.id, { api, workerEnabled });
    assert.equal(requests.length, 1);
    assert.equal((requests[0] as any).method, "sendMessage");
    assert.equal((requests[0] as any).body.text, "Gold rose 2.5%");
    const state = await f.state();
    assert.equal(state.status, "sent");
    assert.equal(state.translation_status, "not_requested");
    assert.deepEqual(state.telegram_message_ids, [201]);
    assert.equal(state.send_plan[0].removeLinks, true);
    assert.equal(state.send_plan[0].linkPolicyVersion, CURRENT_LINK_POLICY_VERSION);
  });
});

test("a non-linked queued message remains sendable after enabling link removal", async () => {
  await fixture("BUY BTC 80,000", async f => {
    await f.enableFilter();
    let calls = 0;
    await processDelivery(f.id, {
      workerEnabled,
      api: async (method, body) => {
        calls++;
        assert.equal(method, "sendMessage");
        assert.equal((body as Record<string, unknown>).text, "BUY BTC 80,000");
        return { message_id: 301 };
      },
    });
    assert.equal(calls, 1);
    assert.equal((await f.state()).status, "sent");
  });
});

test("link removal preserves hidden-link words but strips their URL formatting", async () => {
  await fixture("Read report", async f => {
    await f.enableFilter();
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method, body) => {
        assert.equal((body as Record<string, unknown>).text, "Read report");
        return { message_id: 401 };
      },
    });
    const state = await f.state();
    assert.equal(state.status, "sent");
    assert.equal(state.send_plan[0].text, "Read report");
    assert(!JSON.stringify(state.send_plan).includes("example.org"));
  }, [{ className: "MessageEntityTextUrl", offset: 5, length: 6, url: "https://example.org" }]);
});

test("resuming a partially sent linked message after filter activation holds it without further sends", async () => {
  await fixture("First part\nhttps://example.org", async f => {
    await f.savePlan(["First part", "https://example.org"], [501]);
    await f.enableFilter();
    await processDelivery(f.id, { api: noSend, workerEnabled });
    const state = await f.state();
    assert.equal(state.status, "held");
    assert.match(state.error, /أُوقف الاستكمال/);
    assert.deepEqual(state.telegram_message_ids, [501]);
    assert.equal(state.send_plan[1].text, "https://example.org");
    const attempts = await pool.query("SELECT status FROM delivery_attempts WHERE delivery_id=$1 AND status='held'", [f.id]);
    assert.equal(attempts.rowCount, 1);
  });
});

test("unchanged partial plans resume at the next part without repeating the confirmed part", async () => {
  await fixture("First part\nSecond part", async f => {
    await f.savePlan(["First part", "Second part"], [601]);
    const texts: unknown[] = [];
    const api = async (_method: string, body: any) => {
      texts.push(body.text);
      return { message_id: 602 };
    };
    await processDelivery(f.id, { api, workerEnabled });
    await processDelivery(f.id, { api, workerEnabled });
    assert.deepEqual(texts, ["Second part"]);
    assert.deepEqual((await f.state()).telegram_message_ids, [601, 602]);
    assert.equal((await f.state()).status, "sent");
  });
});

test("old translated queue plans are rebuilt as original text; partial translations are not continued", async () => {
  await fixture("Gold rose", async f => {
    await f.savePlan(["ارتفع الذهب"], [], true);
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method, body) => {
        assert.equal((body as Record<string, unknown>).text, "Gold rose");
        return { message_id: 701 };
      },
    });
    assert.equal((await f.state()).translation_status, "not_requested");
  });
  await fixture("Gold rose", async f => {
    await f.savePlan(["ارتفع", "الذهب"], [702], true);
    await processDelivery(f.id, { api: noSend, workerEnabled });
    assert.equal((await f.state()).status, "held");
    assert.deepEqual((await f.state()).telegram_message_ids, [702]);
  });
});

test("link-only media posts retain a single media delivery rather than an extra text message", () => {
  assert.deepEqual(createSendPlan("", "", true, false), [{ method: "sendMedia", text: "" }]);
});

test("a queued video retries from its saved file, removes only the source attribution, and sends once", async () => {
  const payload = Buffer.from("saved-video-bytes");
  await fixture("Video details", async f => {
      await f.setText(`Video details https://example.org/report\nSource: ${f.sourceKey}\nhttps://t.me/${f.sourceKey.slice(1)}/1`);
      await f.saveMedia("video", payload, "video/mp4", "market-update.mp4");
      await pool.query("UPDATE routing_rules SET hide_source_link=true WHERE destination_id=(SELECT destination_id FROM message_deliveries WHERE id=$1)", [f.id]);
      const calls: Array<{ method: string; body: any }> = [];
      const api = async (method: string, body: any) => {
        calls.push({ method, body });
        const video = body.get("video") as File;
        assert.equal(video.name, "market-update.mp4");
        assert.deepEqual(Buffer.from(await video.arrayBuffer()), payload);
        assert.equal(body.get("caption"), "Video details https://example.org/report");
        if (calls.length === 1) throw new TelegramApiError("Too Many Requests", 429);
        return { message_id: 801 };
      };
      await processDelivery(f.id, { api, workerEnabled });
      await processDelivery(f.id, { api, workerEnabled });
      await processDelivery(f.id, { api, workerEnabled });
      assert.equal(calls.length, 2);
      assert(calls.every(call => call.method === "sendVideo" && call.body instanceof FormData));
      const state = await f.state();
      assert.equal(state.status, "sent");
      assert.deepEqual(state.telegram_message_ids, [801]);
    },
  );
});

test("a queued document is sent as a Telegram file with its original caption", async () => {
  const payload = Buffer.from("saved-document-bytes");
  await fixture("ملف مهم", async f => {
    await f.saveMedia("file", payload, "application/pdf", "report.pdf");
    const calls: Array<{ method: string; body: any }> = [];
    await processDelivery(f.id, {
      workerEnabled,
      api: async (method, body) => {
        calls.push({ method, body });
        const document = body.get("document") as File;
        assert.equal(document.name, "report.pdf");
        assert.deepEqual(Buffer.from(await document.arrayBuffer()), payload);
        assert.equal(body.get("caption"), "ملف مهم");
        return { message_id: 802 };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "sendDocument");
    assert.equal((await f.state()).status, "sent");
    assert.deepEqual((await f.state()).telegram_message_ids, [802]);
  });
});

test("translation is opt-in and old settings payloads remain valid", async () => {
  const app = express();
  app.use(express.json(), operationsRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const configResponse = await fetch(`${base}/settings`);
    assert.equal(configResponse.status, 200);
    const config = await configResponse.json();
    assert.equal(typeof config.translationEnabled, "boolean");
    assert.equal(config.translationProvider, undefined);
    const enabled = SaveSettingsBody.parse({ ...config, translationEnabled: true });
    assert.equal(enabled.translationEnabled, true);
    const legacy = SaveSettingsBody.parse({
      marketInterval: config.marketInterval,
      marketStaleMinutes: config.marketStaleMinutes,
      timezone: config.timezone,
      maxAttempts: config.maxAttempts,
    });
    assert.equal(legacy.translationEnabled, undefined);
    assert.equal(mergeSettings({ ...config, translationEnabled: true }, legacy).translationEnabled, true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("newly queued English messages are translated before any Telegram send", async () => {
  await fixture("Good morning, market update", async (f) => {
    await f.setTranslationPending();
    let sentText = "";
    let translationCalls = 0;
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        sentText = body.text;
        return { message_id: 912 };
      },
      translate: async (_messageId, text) => {
        translationCalls += 1;
        assert.equal(text, "Good morning, market update");
        return { text: "صباح الخير، تحديث السوق", entities: [], sourceLanguage: "en", translated: true };
      },
    });
    assert.equal(translationCalls, 1);
    assert.equal(sentText, "صباح الخير، تحديث السوق");
    assert.equal((await f.state()).translation_status, "translated_libretranslate");
    assert.equal((await f.state()).status, "sent");
  });
});

test("LibreTranslate completes before the worker calls Telegram", async () => {
  await fixture("The delivery is ready for its destination", async (f) => {
    await f.setTranslationPending();
    const events: string[] = [];
    let sentText = "";
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        events.push("send");
        sentText = body.text;
        return { message_id: 916 };
      },
      translate: async (_messageId, text) => {
        assert.equal(text, "The delivery is ready for its destination");
        events.push("translate");
        return { text: "التسليم جاهز لوجهته", entities: [], sourceLanguage: "en", translated: true };
      },
    });
    assert.deepEqual(events, ["translate", "send"]);
    assert.equal(sentText, "التسليم جاهز لوجهته");
    assert.equal((await f.state()).translation_status, "translated_libretranslate");
  });
});

test("the durable worker translates with configured LibreTranslate and preserves trade tokens", async () => {
  const previousUrl = process.env.TRANSLATE_API_URL;
  const app = express();
  const received: string[] = [];
  app.use(express.json());
  app.post("/translate", (request, response) => {
    const input = request.body as { q: string; source: string; target: string; format: string };
    assert.equal(input.source, "en");
    assert.equal(input.target, "ar");
    assert.equal(input.format, "text");
    assert.equal("api_key" in input, false);
    received.push(input.q);
    response.json({ translatedText: input.q === "Gold prices rose" ? "ارتفعت الأسعار" : "مع" });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  process.env.TRANSLATE_API_URL = `http://127.0.0.1:${address.port}`;
  try {
    await fixture("Gold prices rose 4.2% with BTCUSDT.", async (f) => {
      await f.setTranslationPending();
      let destination = "";
      let sentText = "";
      await processDelivery(f.id, {
        workerEnabled,
        api: async (_method: string, body: any) => {
          destination = body.chat_id;
          sentText = body.text;
          return { message_id: 918 };
        },
      });
      assert.equal((await f.state()).status, "sent");
      assert.equal((await f.state()).translation_status, "translated_libretranslate");
      assert.equal(destination, f.destinationKey);
      assert.equal(sentText, "ارتفعت الأسعار 4.2% مع BTCUSDT.");
      assert.deepEqual(received, ["Gold prices rose", "with"]);
      assert.equal(received.some(chunk => /4\.2%|BTCUSDT/u.test(chunk)), false);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (previousUrl === undefined) delete process.env.TRANSLATE_API_URL;
    else process.env.TRANSLATE_API_URL = previousUrl;
  }
});

test("a fake LibreTranslate outage holds a Bullish message until service recovery", async () => {
  const previousUrl = process.env.TRANSLATE_API_URL;
  const app = express();
  const attemptedQueries: string[] = [];
  let available = false;
  app.use(express.json());
  app.post("/translate", (request, response) => {
    const query = (request.body as { q: string }).q;
    attemptedQueries.push(query);
    assert.equal(query.includes("Bullish"), false, "the financial glossary must run before the provider");
    if (!available) {
      response.status(503).json({ error: "temporary test outage" });
      return;
    }
    response.json({ translatedText: "ارتفعت أسعار الذهب اليوم." });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  process.env.TRANSLATE_API_URL = `http://127.0.0.1:${address.port}`;
  try {
    await fixture("Bullish gold prices rose today.", async f => {
      await f.setTranslationPending();
      const sent: string[] = [];
      const api = async (_method: string, body: any) => {
        sent.push(body.text);
        return { message_id: 917 };
      };

      await processDelivery(f.id, { workerEnabled, api });
      assert.equal(attemptedQueries.length, 4, "LibreTranslate retries temporary 5xx failures");
      assert.deepEqual(sent, [], "the English source must not be sent while translation is unavailable");
      assert.equal((await f.state()).status, "retrying");
      assert.equal((await f.state()).translation_status, "pending_translation");

      available = true;
      await pool.query("UPDATE message_deliveries SET next_attempt_at=now() WHERE id=$1", [f.id]);
      await processDelivery(f.id, { workerEnabled, api });
      assert.deepEqual(sent, ["صعودي ارتفعت أسعار الذهب اليوم."]);
      assert.equal((await f.state()).status, "sent");
      assert.equal((await f.state()).translation_status, "translated_libretranslate");
      assert.ok(attemptedQueries.every(query => query === "gold prices rose today."));
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (previousUrl === undefined) delete process.env.TRANSLATE_API_URL;
    else process.env.TRANSLATE_API_URL = previousUrl;
  }
});

test("newly queued Arabic messages are passed through unchanged", async () => {
  await fixture("نص عربي يبقى كما هو", async (f) => {
    await f.setTranslationPending();
    let sentText = "";
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        sentText = body.text;
        return { message_id: 915 };
      },
      translate: async (_messageId, text) => ({
        text,
        entities: [],
        sourceLanguage: "ar",
        translated: false,
      }),
    });
    assert.equal(sentText, "نص عربي يبقى كما هو");
    assert.equal((await f.state()).translation_status, "unchanged_arabic");
  });
});

test("messages queued before translation is enabled keep the original text", async () => {
  await fixture("Old English message", async (f) => {
    let translationCalls = 0;
    let sentText = "";
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        sentText = body.text;
        return { message_id: 913 };
      },
      translate: async () => {
        translationCalls += 1;
        throw new Error("must not translate previously queued messages");
      },
    });
    assert.equal(translationCalls, 0);
    assert.equal(sentText, "Old English message");
    assert.equal((await f.state()).translation_status, "not_requested");
  });
});

test("LibreTranslate outage keeps the message queued and lets later messages continue", async () => {
  await fixture("English text that must be translated", async (f) => {
    await f.setTranslationPending();
    const sent: string[] = [];
    let translationCalls = 0;
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        sent.push(body.text);
        return { message_id: 914 };
      },
      translate: async () => {
        translationCalls += 1;
        throw new TranslationEngineError("service_unavailable");
      },
    });
    const waiting = await f.state();
    assert.deepEqual(sent, []);
    assert.equal(waiting.status, "retrying");
    assert.equal(waiting.translation_status, "pending_translation");
    assert.match(waiting.error, /لن يُرسل النص دون ترجمة/u);

    await fixture("A later English message while the service recovers", async (next) => {
      await next.setTranslationPending();
      const laterSends: string[] = [];
      await processDelivery(next.id, {
        workerEnabled,
        api: async (_method: string, body: any) => {
          laterSends.push(body.text);
          return { message_id: 915 };
        },
        translate: async () => ({
          text: "رسالة لاحقة مترجمة",
          entities: [],
          sourceLanguage: "en",
          translated: true,
        }),
      });
      assert.deepEqual(laterSends, ["رسالة لاحقة مترجمة"]);
      assert.equal((await next.state()).status, "sent");
    });

    await pool.query("UPDATE message_deliveries SET next_attempt_at=now() WHERE id=$1", [f.id]);
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        sent.push(body.text);
        return { message_id: 916 };
      },
      translate: async () => {
        translationCalls += 1;
        return { text: "أصبحت الترجمة متاحة الآن", entities: [], sourceLanguage: "en", translated: true };
      },
    });
    assert.deepEqual(sent, ["أصبحت الترجمة متاحة الآن"]);
    assert.equal(translationCalls, 2);
    assert.equal((await f.state()).status, "sent");
  });
});

test("HTTP 429 from LibreTranslate leaves the message queued without sending English", async () => {
  const previousUrl = process.env.TRANSLATE_API_URL;
  const app = express();
  app.use(express.json());
  app.post("/translate", (_request, response) => {
    response.set("Retry-After", "2").status(429).json({ error: "rate limit" });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  process.env.TRANSLATE_API_URL = `http://127.0.0.1:${address.port}`;
  try {
    await fixture("Gold prices rose after the latest market update.", async (f) => {
      await f.setTranslationPending();
      const sent: string[] = [];
      await processDelivery(f.id, {
        workerEnabled,
        api: async (_method: string, body: any) => {
          sent.push(body.text);
          return { message_id: 914 };
        },
      });
      assert.deepEqual(sent, []);
      const state = await f.state();
      assert.equal(state.status, "retrying");
      assert.equal(state.translation_status, "pending_translation");
      assert.ok(new Date(state.next_attempt_at).getTime() > Date.now());
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (previousUrl === undefined) delete process.env.TRANSLATE_API_URL;
    else process.env.TRANSLATE_API_URL = previousUrl;
  }
});

test("unsupported-language messages pass through unchanged without blocking delivery", async () => {
  await fixture("Привет мир", async (f) => {
    await f.setTranslationPending();
    const sent: string[] = [];
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        sent.push(body.text);
        return { message_id: 919 };
      },
      translate: async () => { throw new TranslationEngineError("unsupported_language"); },
    });
    assert.deepEqual(sent, ["Привет мир"]);
    assert.equal((await f.state()).status, "sent");
    assert.equal((await f.state()).translation_status, "unchanged_unsupported_language");
  });
});

test("translation fallback sends original only after the configured hold expires", async () => {
  const previousHold = process.env.TRANSLATION_HOLD_MINUTES;
  process.env.TRANSLATION_HOLD_MINUTES = "30";
  try {
    await fixture("A message held until translation becomes unavailable", async (f) => {
      await f.setTranslationPending();
      const sent: string[] = [];
      await processDelivery(f.id, {
        workerEnabled,
        api: async (_method: string, body: any) => {
          sent.push(body.text);
          return { message_id: 920 };
        },
        translate: async () => { throw new TranslationEngineError("service_unavailable"); },
      });
      assert.deepEqual(sent, []);
      assert.equal((await f.state()).status, "retrying");
      await pool.query(
        `UPDATE delivery_attempts SET created_at=now()-interval '31 minutes'
         WHERE id=(
           SELECT id FROM delivery_attempts
           WHERE delivery_id=$1 AND status='processing'
           ORDER BY created_at ASC LIMIT 1
         )`,
        [f.id],
      );
      await pool.query("UPDATE message_deliveries SET next_attempt_at=now() WHERE id=$1", [f.id]);
      let translationCalls = 0;
      await processDelivery(f.id, {
        workerEnabled,
        api: async (_method: string, body: any) => {
          sent.push(body.text);
          return { message_id: 921 };
        },
        translate: async () => {
          translationCalls += 1;
          throw new Error("hold expiration must not make another provider request");
        },
      });
      assert.deepEqual(sent, ["A message held until translation becomes unavailable"]);
      assert.equal(translationCalls, 0);
      assert.equal((await f.state()).status, "sent");
      assert.equal((await f.state()).translation_status, "original_fallback");
    });
  } finally {
    if (previousHold === undefined) delete process.env.TRANSLATION_HOLD_MINUTES;
    else process.env.TRANSLATION_HOLD_MINUTES = previousHold;
  }
});

test("invalid LibreTranslate output stays queued and later messages are still translated", async () => {
  await fixture("An English message with no valid Arabic result yet", async (first) => {
    await first.setTranslationPending();
    const firstSends: string[] = [];
    await processDelivery(first.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        firstSends.push(body.text);
        return { message_id: 916 };
      },
      translate: async () => { throw new TranslationEngineError("invalid_translation"); },
    });

    const waiting = await first.state();
    assert.equal(waiting.status, "retrying");
    assert.equal(waiting.translation_status, "pending_translation");
    assert.deepEqual(firstSends, []);
    assert.match(waiting.error, /لن يُرسل النص دون ترجمة/u);

    await fixture("A later English message after the invalid result", async (next) => {
      await next.setTranslationPending();
      const sent: string[] = [];
      await processDelivery(next.id, {
        workerEnabled,
        api: async (_method: string, body: any) => {
          sent.push(body.text);
          return { message_id: 917 };
        },
        translate: async () => ({
          text: "رسالة تالية مترجمة",
          entities: [],
          sourceLanguage: "en",
          translated: true,
        }),
      });
      assert.deepEqual(sent, ["رسالة تالية مترجمة"]);
      assert.equal((await next.state()).status, "sent");
    });

    await pool.query("UPDATE message_deliveries SET next_attempt_at=now() WHERE id=$1", [first.id]);
    await processDelivery(first.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        firstSends.push(body.text);
        return { message_id: 918 };
      },
      translate: async () => ({
        text: "رسالة إنجليزية تُرجمت بعد المحاولة",
        entities: [],
        sourceLanguage: "en",
        translated: true,
      }),
    });
    assert.deepEqual(firstSends, ["رسالة إنجليزية تُرجمت بعد المحاولة"]);
    assert.equal((await first.state()).status, "sent");
  });
});

test("retryable translation failures remain queued after many attempts", async () => {
  await fixture("English text that must be translated", async (f) => {
    await f.setTranslationPending();
    await pool.query("UPDATE message_deliveries SET attempts=20 WHERE id=$1", [f.id]);
    const sent: string[] = [];
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        sent.push(body.text);
        return { message_id: 915 };
      },
      translate: async () => { throw new TranslationEngineError("service_unavailable"); },
    });
    const state = await f.state();
    assert.deepEqual(sent, []);
    assert.equal(state.status, "retrying");
    assert.equal(state.translation_status, "pending_translation");
  });
});

test("Telegram retries reuse the saved Arabic translation without translating again", async () => {
  await fixture("A translated message after a temporary Telegram error", async (f) => {
    await f.setTranslationPending();
    const sent: string[] = [];
    let translationCalls = 0;
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        sent.push(body.text);
        throw new TelegramApiError("temporary server error", 500);
      },
      translate: async () => {
        translationCalls += 1;
        return {
          text: "رسالة مترجمة محفوظة",
          entities: [],
          sourceLanguage: "en",
          translated: true,
        };
      },
    });
    assert.equal((await f.state()).status, "retrying");
    assert.deepEqual(sent, ["رسالة مترجمة محفوظة"]);
    await pool.query("UPDATE message_deliveries SET next_attempt_at=now() WHERE id=$1", [f.id]);
    await processDelivery(f.id, {
      workerEnabled,
      api: async (_method: string, body: any) => {
        sent.push(body.text);
        return { message_id: 923 };
      },
      translate: async () => { throw new Error("saved translation must not run again"); },
    });
    assert.deepEqual(sent, [
      "رسالة مترجمة محفوظة",
      "رسالة مترجمة محفوظة",
    ]);
    assert.equal(translationCalls, 1);
    assert.equal((await f.state()).status, "sent");
    assert.equal((await f.state()).translation_status, "translated_libretranslate");
  });
});

test("new Telegram messages can be persisted while a different delivery is translating", async () => {
  await fixture("Message being translated slowly", async (f) => {
    await f.setTranslationPending();
    let releaseTranslation!: (result: {
      text: string;
      entities: [];
      sourceLanguage: string;
      translated: boolean;
    }) => void;
    let markTranslationStarted!: () => void;
    const translationStarted = new Promise<void>(resolve => { markTranslationStarted = resolve; });
    const processing = processDelivery(f.id, {
      workerEnabled,
      api: async () => ({ message_id: 924 }),
      translate: async () => {
        markTranslationStarted();
        return new Promise(resolve => { releaseTranslation = resolve; });
      },
    });

    const catchUpMessageId = 2;
    try {
      await translationStarted;
      const sourceRow = (await pool.query("SELECT * FROM source_channels WHERE id=$1", [f.sourceId])).rows[0];
      const message = {
        id: catchUpMessageId,
        message: "Another source message received during translation",
        entities: [],
        noforwards: false,
        media: undefined,
      } as unknown as Api.Message;
      await ingest(channelRow(sourceRow, "source"), message);
      const received = await pool.query(
        "SELECT count(*)::int AS count FROM messages WHERE source_key=$1 AND telegram_message_id=$2",
        [f.sourceKey, catchUpMessageId],
      );
      assert.equal(received.rows[0].count, 1);
    } finally {
      releaseTranslation?.({
        text: "تتم معالجة هذه الرسالة",
        entities: [],
        sourceLanguage: "en",
        translated: true,
      });
      await processing;
      await pool.query("DELETE FROM messages WHERE source_key=$1 AND telegram_message_id=$2", [f.sourceKey, catchUpMessageId]);
    }
    assert.equal((await f.state()).status, "sent");
  });
});

test("restart recovery requeues processing work but never auto-retries an uncertain send", async () => {
  await fixture("Recover processing state", async (f) => {
    await f.setTranslationPending();
    await f.setStatus("processing");
    await recoverInterruptedDeliveries([f.id]);
    assert.equal((await f.state()).status, "retrying");
    let sendCalls = 0;
    await processDelivery(f.id, {
      workerEnabled,
      api: async () => {
        sendCalls += 1;
        return { message_id: 925 };
      },
      translate: async () => ({
        text: "رسالة استعيدت بعد إعادة التشغيل",
        entities: [],
        sourceLanguage: "en",
        translated: true,
      }),
    });
    assert.equal(sendCalls, 1);
    assert.equal((await f.state()).status, "sent");
  });
  await fixture("Do not resend uncertain state", async (f) => {
    await f.setStatus("sending");
    await recoverInterruptedDeliveries([f.id]);
    assert.equal((await f.state()).status, "unknown");
    let sendCalls = 0;
    await processDelivery(f.id, {
      workerEnabled,
      api: async () => {
        sendCalls += 1;
        return { message_id: 926 };
      },
    });
    assert.equal(sendCalls, 0);
    assert.equal((await f.state()).status, "unknown");
  });
});

test("concurrent processing claims a delivery once and sends only once", async () => {
  await fixture("Only one process may deliver this message", async (f) => {
    let sendCalls = 0;
    const api = async () => {
      sendCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 25));
      return { message_id: 927 };
    };
    await Promise.all([
      processDelivery(f.id, { workerEnabled, api }),
      processDelivery(f.id, { workerEnabled, api }),
    ]);
    assert.equal(sendCalls, 1);
    assert.equal((await f.state()).status, "sent");
  });
});

test("four actual LibreTranslate results reach their individually linked destinations", {
  skip: process.env.LIBRETRANSLATE_INTEGRATION_TEST !== "1" ||
    !process.env.TRANSLATE_API_URL,
}, async () => {
  const messages = [
    "Gold prices rose after the latest market update.",
    "Bitcoin remained stable today.",
    "The market opened higher this morning.",
    "Gold prices rose 4.2% with BTCUSDT. Visit https://example.com",
  ];
  const sent: Array<{ destination: string; text: string }> = [];
  const expectedDestinations: string[] = [];
  for (const [index, text] of messages.entries()) {
    await fixture(text, async (f) => {
      await f.setTranslationPending();
      expectedDestinations.push(f.destinationKey);
      await processDelivery(f.id, {
        workerEnabled,
        api: async (_method: string, body: any) => {
          sent.push({ destination: body.chat_id, text: body.text });
          return { message_id: 930 + index };
        },
      });
      assert.equal((await f.state()).status, "sent");
      assert.equal((await f.state()).translation_status, "translated_libretranslate");
      const cache = await pool.query(
        "SELECT translated_text FROM message_translations WHERE provider='libretranslate' AND message_id=(SELECT message_id FROM message_deliveries WHERE id=$1) LIMIT 1",
        [f.id],
      );
      assert.equal(cache.rowCount, 1);
      assert.match(cache.rows[0].translated_text, /\p{Script=Arabic}/u);
    });
  }
  assert.equal(sent.length, messages.length);
  for (const [index, item] of sent.entries()) {
    assert.equal(item.destination, expectedDestinations[index]);
    assert.match(item.text, /\p{Script=Arabic}/u);
    assert.notEqual(item.text, messages[index]);
    if (messages[index].includes("BTCUSDT")) {
      assert.match(item.text, /BTCUSDT\.\s*\p{Script=Arabic}/u);
      assert.match(item.text, /4\.2%/u);
      assert.match(item.text, /https:\/\/example\.com/u);
    }
  }
});

after(async () => {
  await pool.end();
});
