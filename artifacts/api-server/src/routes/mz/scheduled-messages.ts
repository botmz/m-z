import { Router, type IRouter } from "express";
import {
  CreateScheduledMediaUploadBody,
  CreateScheduledMediaUploadResponse,
  CreateScheduledMessageBody,
  CreateScheduledMessageResponse,
  DeleteScheduledMessageParams,
  DeleteScheduledMessageResponse,
  GetScheduledMessageMediaParams,
  GetScheduledMessagesResponse,
  RetryScheduledDeliveryBody,
  RetryScheduledDeliveryParams,
  RetryScheduledDeliveryResponse,
  SendScheduledMessageNowParams,
  SendScheduledMessageNowResponse,
  UpdateScheduledMessageBody,
  UpdateScheduledMessageParams,
  UpdateScheduledMessageResponse,
  UpdateScheduledMessageStatusBody,
  UpdateScheduledMessageStatusParams,
  UpdateScheduledMessageStatusResponse,
} from "@workspace/api-zod";
import {
  createScheduledUploadUrl,
  receiveScheduledMediaUpload,
  streamScheduledMedia,
} from "../../lib/scheduled-storage";
import {
  createScheduledMessage,
  deleteScheduledMessage,
  listScheduledMessages,
  queueScheduledMessageNow,
  retryScheduledDelivery,
  setScheduledMessageStatus,
  updateScheduledMessage,
} from "../../lib/scheduled-service";
import { pool } from "../../lib/store";

export const scheduledMessagesRouter: IRouter = Router();

scheduledMessagesRouter.get("/scheduled-messages", async (_req, res) => {
  res.json(GetScheduledMessagesResponse.parse(await listScheduledMessages()));
});

scheduledMessagesRouter.post("/scheduled-messages/upload-url", async (req, res) => {
  const metadata = CreateScheduledMediaUploadBody.parse(req.body);
  if (metadata.contentType.startsWith("image/") && metadata.size > 10_000_000) {
    res.status(400).json({ error: "الحد الأقصى لحجم الصورة 10 ميغابايت" });
    return;
  }
  const origin = req.get("origin") ?? `${req.protocol}://${req.get("host")}`;
  const result = await createScheduledUploadUrl(metadata.contentType, origin);
  res.json(CreateScheduledMediaUploadResponse.parse({
    ...result,
    maxSize: metadata.contentType.startsWith("image/") ? 10_000_000 : 45_000_000,
  }));
});

scheduledMessagesRouter.put("/scheduled-messages/upload/:uploadId", async (req, res) => {
  const contentType = req.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  await receiveScheduledMediaUpload(req.params.uploadId!, contentType, req);
  res.status(204).end();
});

scheduledMessagesRouter.post("/scheduled-messages", async (req, res) => {
  const input = CreateScheduledMessageBody.parse(req.body);
  res.status(201).json(CreateScheduledMessageResponse.parse(await createScheduledMessage(input)));
});

scheduledMessagesRouter.put("/scheduled-messages/:id", async (req, res) => {
  const { id } = UpdateScheduledMessageParams.parse(req.params);
  const input = UpdateScheduledMessageBody.parse(req.body);
  res.json(UpdateScheduledMessageResponse.parse(await updateScheduledMessage(id, input)));
});

scheduledMessagesRouter.delete("/scheduled-messages/:id", async (req, res) => {
  const { id } = DeleteScheduledMessageParams.parse(req.params);
  res.json(DeleteScheduledMessageResponse.parse(await deleteScheduledMessage(id)));
});

scheduledMessagesRouter.patch("/scheduled-messages/:id/status", async (req, res) => {
  const { id } = UpdateScheduledMessageStatusParams.parse(req.params);
  const { status } = UpdateScheduledMessageStatusBody.parse(req.body);
  res.json(UpdateScheduledMessageStatusResponse.parse(await setScheduledMessageStatus(id, status)));
});

scheduledMessagesRouter.post("/scheduled-messages/:id/send-now", async (req, res) => {
  const { id } = SendScheduledMessageNowParams.parse(req.params);
  res.json(SendScheduledMessageNowResponse.parse(await queueScheduledMessageNow(id)));
});

scheduledMessagesRouter.post("/scheduled-messages/deliveries/:deliveryId/retry", async (req, res) => {
  const { deliveryId } = RetryScheduledDeliveryParams.parse(req.params);
  const { confirmPossibleDuplicate } = RetryScheduledDeliveryBody.parse(req.body);
  res.json(RetryScheduledDeliveryResponse.parse(
    await retryScheduledDelivery(deliveryId, confirmPossibleDuplicate),
  ));
});

scheduledMessagesRouter.get("/scheduled-messages/:id/media", async (req, res) => {
  const { id } = GetScheduledMessageMediaParams.parse(req.params);
  const { rows } = await pool.query(
    `SELECT a.object_path,a.content_type
     FROM scheduled_message_attachments a
     JOIN scheduled_messages s ON s.id=a.scheduled_message_id
     WHERE s.id=$1 AND s.deleted_at IS NULL
     ORDER BY a.sort_order,a.id LIMIT 1`,
    [id],
  );
  const attachment = rows[0];
  if (!attachment?.object_path || !attachment.content_type) {
    res.status(404).json({ error: "لا يوجد ملف لهذه الرسالة" });
    return;
  }
  await streamScheduledMedia(attachment.object_path, attachment.content_type, res);
});
