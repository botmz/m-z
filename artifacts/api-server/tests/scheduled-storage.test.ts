import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import type { PoolClient } from "@workspace/db";
import {
  createScheduledUploadUrl,
  deleteScheduledObject,
  downloadScheduledMedia,
  receiveScheduledMediaUpload,
  verifyScheduledUpload,
} from "../src/lib/scheduled-storage";
import { cleanupCompletedScheduledMedia, sendScheduledMessageWithApi } from "../src/lib/scheduled-worker";

const originalMediaDir = process.env.MEDIA_DIR;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  if (originalMediaDir === undefined) delete process.env.MEDIA_DIR;
  else process.env.MEDIA_DIR = originalMediaDir;
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

test("local media uploads, is verified and sent, then is removed after send succeeds", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "mz-scheduled-media-"));
  temporaryDirectories.push(directory);
  process.env.MEDIA_DIR = directory;

  const signed = await createScheduledUploadUrl("image/png", "https://dashboard.example");
  assert.equal(signed.maxSize, 10_000_000);
  const uploadToken = new URL(signed.uploadUrl).pathname.split("/").at(-1)!;
  const uploadId = uploadToken.split(".")[0]!;
  const media = Buffer.from("mock scheduled image");
  await receiveScheduledMediaUpload(uploadToken, "image/png", Readable.from([media]));
  await verifyScheduledUpload(signed.objectPath, "image/png", media.length);

  let sent = false;
  const response = await sendScheduledMessageWithApi(
    {
      content_kind: "photo",
      text: "Test scheduled image",
      link_url: null,
      object_path: signed.objectPath,
      content_type: "image/png",
      filename: "scheduled.png",
      size: media.length,
    },
    "@scheduled_test",
    {
      loadMedia: downloadScheduledMedia,
      api: async (method, body) => {
        assert.equal(method, "sendPhoto");
        assert.ok(body instanceof FormData);
        const uploaded = body.get("photo");
        assert.ok(uploaded instanceof Blob);
        assert.deepEqual(Buffer.from(await uploaded.arrayBuffer()), media);
        await access(path.join(directory, "scheduled", `${uploadId}.png`));
        sent = true;
        return { message_id: 123 };
      },
    },
  );
  assert.equal(response.message_id, 123);
  assert.equal(sent, true);

  const cleanupCalls: string[] = [];
  const fakeClient = {
    query: async (statement: string, values?: unknown[]) => {
      cleanupCalls.push(statement);
      if (statement.includes("SELECT DISTINCT a.object_path")) {
        return { rows: [{ object_path: signed.objectPath }] };
      }
      assert.deepEqual(values, [signed.objectPath]);
      return { rows: [] };
    },
  } as unknown as PoolClient;
  await cleanupCompletedScheduledMedia(fakeClient, async (objectPath) => {
    cleanupCalls.push(`delete:${objectPath}`);
    await deleteScheduledObject(objectPath);
  });

  assert.equal(cleanupCalls[1], `delete:${signed.objectPath}`);
  assert.equal(cleanupCalls.length, 2, "cleanup removes the file but does not delete attachment records");
  assert.match(cleanupCalls[0]!, /s\.status='sent' AND s\.scheduled_at IS NULL/);
  await assert.rejects(access(path.join(directory, "scheduled", `${uploadId}.png`)));
});

test("cleanup keeps media until every schedule using it is complete", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "mz-scheduled-media-"));
  temporaryDirectories.push(directory);
  process.env.MEDIA_DIR = directory;
  const signed = await createScheduledUploadUrl("video/mp4", "https://dashboard.example");
  const uploadToken = new URL(signed.uploadUrl).pathname.split("/").at(-1)!;
  const uploadId = uploadToken.split(".")[0]!;
  await receiveScheduledMediaUpload(uploadToken, "video/mp4", Readable.from([Buffer.from("video")]));

  let deleteCalled = false;
  const fakeClient = {
    query: async (statement: string) => {
      assert.match(statement, /NOT EXISTS/);
      return { rows: [] };
    },
  } as unknown as PoolClient;
  await cleanupCompletedScheduledMedia(fakeClient, async () => {
    deleteCalled = true;
  });
  assert.equal(deleteCalled, false);
  await access(path.join(directory, "scheduled", `${uploadId}.mp4`));
});
