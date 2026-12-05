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

    const preview = await fetch(`${url}/${destinationId}/media`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), image);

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
    await pool.query("DELETE FROM destination_channels WHERE id=$1", [destinationId]);
    await pool.query("DELETE FROM destination_channels WHERE id=$1", [legacyDestinationId]);
  }
});
