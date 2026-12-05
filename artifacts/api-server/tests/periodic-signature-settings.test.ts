import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import express from "express";
import { pool } from "../src/lib/store";
import { periodicSignaturesRouter } from "../src/routes/mz/periodic-signatures";
import { scheduledMessagesRouter } from "../src/routes/mz/scheduled-messages";

const app = express();
app.use(express.json());
app.use("/api/mz", scheduledMessagesRouter);
app.use("/api/mz", periodicSignaturesRouter);
const server = app.listen(0, "127.0.0.1");
after(() => new Promise<void>((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
}));

test("periodic signature settings are saved per destination and reject non-HTTPS links", async () => {
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const previousMediaDir = process.env.MEDIA_DIR;
  const mediaDir = await mkdtemp(path.join(os.tmpdir(), "mz-periodic-signatures-"));
  process.env.MEDIA_DIR = mediaDir;
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const suffix = `${process.pid}_${Date.now()}`;
  const destinationId = (await pool.query(
    "INSERT INTO destination_channels(name,username,enabled,config) VALUES($1,$2,true,$3) RETURNING id",
    [`periodic settings ${suffix}`, `@mz_periodic_settings_${suffix}`, JSON.stringify({
      signatureEnabled: false,
      suffix: "",
    })],
  )).rows[0].id as number;
  let sourceId: number | undefined;
  let messageId: number | undefined;
  let deliveryId: number | undefined;
  const legacyDestinationId = (await pool.query(
    "INSERT INTO destination_channels(name,username,enabled,config) VALUES($1,$2,true,$3) RETURNING id",
    [`legacy periodic settings ${suffix}`, `@mz_legacy_periodic_${suffix}`, JSON.stringify({ suffix: "legacy signature" })],
  )).rows[0].id as number;
  const url = `http://127.0.0.1:${address.port}/api/mz/periodic-signatures`;
  const image = Buffer.from("periodic-signature-image-fixture");
  const emptyPhoto = {
    photoObjectPath: null,
    photoMimeType: null,
    photoFilename: null,
    photoSize: null,
  };
  try {
    sourceId = (await pool.query(
      "INSERT INTO source_channels(name,username,enabled,config) VALUES($1,$2,true,$3) RETURNING id",
      [`periodic settings source ${suffix}`, `@mz_periodic_settings_source_${suffix}`, JSON.stringify({})],
    )).rows[0].id as number;
    messageId = (await pool.query(
      `INSERT INTO messages(source_id,source_key,telegram_message_id,text)
       VALUES($1,$2,1,'test message') RETURNING id`,
      [sourceId, `@mz_periodic_settings_source_${suffix}`],
    )).rows[0].id as number;
    deliveryId = (await pool.query(
      `INSERT INTO message_deliveries(
         message_id,destination_id,destination_key,status,send_plan,telegram_message_ids
       ) VALUES($1,$2,$3,'sent','[]'::jsonb,'[]'::jsonb) RETURNING id`,
      [messageId, destinationId, `@mz_periodic_settings_${suffix}`],
    )).rows[0].id as number;
    await pool.query(
      "INSERT INTO destination_signature_state(destination_id,messages_since_last_signature) VALUES($1,4)",
      [destinationId],
    );
    await pool.query(
      `INSERT INTO destination_signature_outbox(
         destination_id,trigger_delivery_id,text,link_url,status
       ) VALUES($1,$2,'old link only','https://example.org/old','pending')`,
      [destinationId, deliveryId],
    );

    const uploadResponse = await fetch(`http://127.0.0.1:${address.port}/api/mz/scheduled-messages/upload-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "periodic.png", size: image.length, contentType: "image/png" }),
    });
    assert.equal(uploadResponse.status, 200);
    const upload = await uploadResponse.json() as {
      uploadUrl: string;
      objectPath: string;
      maxSize: number;
    };
    assert.ok(image.length <= upload.maxSize);
    const uploaded = await fetch(upload.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: image,
    });
    assert.equal(uploaded.ok, true);

    const response = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: [{
          destinationId,
          enabled: true,
          countEvery: 12,
          text: "رسالة مستقلة",
          photoObjectPath: upload.objectPath,
          photoMimeType: "image/png",
          photoFilename: "periodic.png",
          photoSize: image.length,
          linkUrl: "https://example.org/channel",
        }],
      }),
    });
    assert.equal(response.status, 200);
    const saved = await response.json() as Array<Record<string, unknown>>;
    const row = saved.find((setting) => setting.destinationId === destinationId);
    assert.ok(row);
    assert.equal(row.enabled, true);
    assert.equal(row.countEvery, 12);
    assert.equal(row.text, "رسالة مستقلة");
    assert.equal(row.linkUrl, "https://example.org/channel");
    assert.equal(row.photoObjectPath, upload.objectPath);
    const resetCounter = await pool.query(
      "SELECT messages_since_last_signature FROM destination_signature_state WHERE destination_id=$1",
      [destinationId],
    );
    assert.equal(resetCounter.rows[0].messages_since_last_signature, 0);
    const oldQueuedSignature = await pool.query(
      "SELECT status FROM destination_signature_outbox WHERE destination_id=$1",
      [destinationId],
    );
    assert.equal(oldQueuedSignature.rows[0].status, "cancelled");

    const preview = await fetch(`${url}/${destinationId}/media`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), image);

    await pool.query(
      `UPDATE destination_signature_state
       SET messages_since_last_signature=4 WHERE destination_id=$1`,
      [destinationId],
    );
    await pool.query(
      `UPDATE destination_signature_outbox
       SET status='pending',text='stale text',photo_object_path=NULL,photo_mime_type=NULL,
         photo_filename=NULL,photo_size=NULL,link_url='https://example.org/old'
       WHERE destination_id=$1`,
      [destinationId],
    );
    const sameIntervalSave = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: [{
          destinationId,
          enabled: true,
          countEvery: 12,
          text: "رسالة مستقلة",
          photoObjectPath: upload.objectPath,
          photoMimeType: "image/png",
          photoFilename: "periodic.png",
          photoSize: image.length,
          linkUrl: "https://example.org/channel",
        }],
      }),
    });
    assert.equal(sameIntervalSave.status, 200);
    const refreshedQueuedSignature = await pool.query(
      `SELECT status,text,photo_object_path,photo_mime_type,photo_filename,photo_size,link_url
       FROM destination_signature_outbox WHERE destination_id=$1`,
      [destinationId],
    );
    assert.deepEqual(refreshedQueuedSignature.rows[0], {
      status: "pending",
      text: "رسالة مستقلة",
      photo_object_path: upload.objectPath,
      photo_mime_type: "image/png",
      photo_filename: "periodic.png",
      photo_size: image.length,
      link_url: "https://example.org/channel",
    });
    const preservedCounter = await pool.query(
      "SELECT messages_since_last_signature FROM destination_signature_state WHERE destination_id=$1",
      [destinationId],
    );
    assert.equal(preservedCounter.rows[0].messages_since_last_signature, 4);

    const invalid = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: [{
          destinationId,
          enabled: true,
          countEvery: 12,
          text: "رسالة مستقلة",
          ...emptyPhoto,
          linkUrl: "http://example.org/not-secure",
        }],
      }),
    });
    assert.equal(invalid.status, 400);

    const readback = await fetch(url);
    const settings = await readback.json() as Array<Record<string, unknown>>;
    const persisted = settings.find((setting) => setting.destinationId === destinationId);
    assert.ok(persisted);
    assert.equal(persisted.countEvery, 12);
    assert.equal(persisted.linkUrl, "https://example.org/channel");
    const legacy = settings.find((setting) => setting.destinationId === legacyDestinationId);
    assert.ok(legacy);
    assert.equal(legacy.enabled, true);
    assert.equal(legacy.countEvery, 5);
    assert.equal(legacy.text, "legacy signature");
  } finally {
    if (previousMediaDir === undefined) delete process.env.MEDIA_DIR;
    else process.env.MEDIA_DIR = previousMediaDir;
    await rm(mediaDir, { recursive: true, force: true });
    if (deliveryId) await pool.query("DELETE FROM message_deliveries WHERE id=$1", [deliveryId]);
    if (messageId) await pool.query("DELETE FROM messages WHERE id=$1", [messageId]);
    if (sourceId) await pool.query("DELETE FROM source_channels WHERE id=$1", [sourceId]);
    await pool.query("DELETE FROM destination_channels WHERE id=$1", [destinationId]);
    await pool.query("DELETE FROM destination_channels WHERE id=$1", [legacyDestinationId]);
  }
});
