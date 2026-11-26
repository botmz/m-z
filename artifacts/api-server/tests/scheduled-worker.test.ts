import assert from "node:assert/strict";
import test from "node:test";
import {
  scheduledTextForSend,
  sendScheduledMessageWithApi,
} from "../src/lib/scheduled-worker";

test("scheduled plain text is passed through byte-for-byte without translation or filtering", () => {
  const original = "English update: BTC rose 2%. https://example.com/news  \nKeep spacing.";
  assert.equal(scheduledTextForSend("text", original, null), original);
});

test("scheduled links append the selected URL without changing the supplied text", () => {
  assert.equal(
    scheduledTextForSend("link", "Read this update", "https://example.com/article"),
    "Read this update\nhttps://example.com/article",
  );
  assert.equal(
    scheduledTextForSend("link", "", "https://example.com/article"),
    "https://example.com/article",
  );
});

test("mock Bot API receives a photo caption exactly as entered", async () => {
  let captured: { method: string; body: Record<string, unknown> | FormData } | undefined;
  await sendScheduledMessageWithApi(
    {
      content_kind: "photo",
      text: "English caption with https://example.com  ",
      link_url: null,
      media_object_path: "/objects/scheduled/00000000-0000-4000-8000-000000000000",
      media_mime_type: "image/jpeg",
      media_filename: "market.jpg",
      media_size: 4,
    },
    "@test_channel",
    {
      loadMedia: async () => Buffer.from("test"),
      api: async (method, body) => {
        captured = { method, body };
        return { message_id: 1 };
      },
    },
  );

  assert.equal(captured?.method, "sendPhoto");
  assert.ok(captured?.body instanceof FormData);
  assert.equal(captured?.body.get("chat_id"), "@test_channel");
  assert.equal(captured?.body.get("caption"), "English caption with https://example.com  ");
  assert.equal((captured?.body.get("photo") as File).name, "market.jpg");
});
