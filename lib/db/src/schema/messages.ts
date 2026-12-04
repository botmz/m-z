import { pgTable, serial, text, integer, timestamp, boolean, uniqueIndex, index, jsonb, primaryKey, customType } from "drizzle-orm/pg-core";
import { sourceChannels, destinationChannels } from "./channels";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export const messages = pgTable("messages", {
  id: serial("id").primaryKey(),
  sourceId: integer("source_id").references(() => sourceChannels.id, { onDelete: "set null" }),
  sourceKey: text("source_key").notNull(),
  telegramMessageId: integer("telegram_message_id").notNull(),
  mediaGroupId: text("media_group_id"),
  contentPurged: boolean("content_purged").notNull().default(false),
  text: text("text").notNull(),
  hasPhoto: boolean("has_photo").notNull().default(false),
  mediaKind: text("media_kind").notNull().default("none"),
  mediaData: bytea("media_data"),
  mediaMimeType: text("media_mime_type"),
  mediaFilename: text("media_filename"),
  entities: jsonb("entities").notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("messages_dedup").on(t.sourceKey, t.telegramMessageId),
  uniqueIndex("messages_album_group_unique").on(t.sourceKey, t.mediaGroupId),
]);
export const messageAlbumItems = pgTable("message_album_items", {
  id: serial("id").primaryKey(),
  messageId: integer("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  sourceKey: text("source_key").notNull(),
  telegramMessageId: integer("telegram_message_id").notNull(),
  mediaKind: text("media_kind").notNull(),
  mediaData: bytea("media_data").notNull(),
  mediaMimeType: text("media_mime_type").notNull(),
  mediaFilename: text("media_filename").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("message_album_items_source_message_unique").on(t.sourceKey, t.telegramMessageId),
  index("message_album_items_message_order").on(t.messageId, t.telegramMessageId),
]);
export const messageTranslations = pgTable("message_translations", {
  messageId: integer("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  targetLanguage: text("target_language").notNull(),
  inputHash: text("input_hash").notNull(),
  status: text("status").notNull(),
  translatedText: text("translated_text"),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({
  name: "message_translations_key",
  columns: [t.messageId, t.provider, t.model, t.targetLanguage, t.inputHash],
})]);
export const messageDeliveries = pgTable("message_deliveries", {
  id: serial("id").primaryKey(),
  messageId: integer("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  destinationId: integer("destination_id").references(() => destinationChannels.id, { onDelete: "set null" }),
  destinationKey: text("destination_key").notNull(),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  sentPartCount: integer("sent_part_count").notNull().default(0),
  translationStatus: text("translation_status").notNull().default("not_requested"),
  renderedText: text("rendered_text"),
  sendPlan: jsonb("send_plan"),
  error: text("error"),
  telegramMessageIds: jsonb("telegram_message_ids").notNull().default([]),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("deliveries_dedup").on(t.messageId, t.destinationKey), index("deliveries_queue").on(t.status, t.nextAttemptAt)]);
export const deliveryAttempts = pgTable("delivery_attempts", {
  id: serial("id").primaryKey(),
  deliveryId: integer("delivery_id").notNull().references(() => messageDeliveries.id, { onDelete: "cascade" }),
  status: text("status").notNull(),
  detail: text("detail"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export const destinationSignatureState = pgTable("destination_signature_state", {
  destinationId: integer("destination_id").primaryKey().references(() => destinationChannels.id, { onDelete: "cascade" }),
  messagesSinceLastSignature: integer("messages_since_last_signature").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export const destinationPeriodicSignatures = pgTable("destination_periodic_signatures", {
  destinationId: integer("destination_id").primaryKey().references(() => destinationChannels.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  countEvery: integer("count_every").notNull().default(5),
  text: text("text").notNull().default(""),
  photoObjectPath: text("photo_object_path"),
  photoMimeType: text("photo_mime_type"),
  photoFilename: text("photo_filename"),
  photoSize: integer("photo_size"),
  linkUrl: text("link_url"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export const destinationSignatureOutbox = pgTable("destination_signature_outbox", {
  id: serial("id").primaryKey(),
  destinationId: integer("destination_id").notNull().references(() => destinationChannels.id, { onDelete: "cascade" }),
  triggerDeliveryId: integer("trigger_delivery_id").notNull().references(() => messageDeliveries.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  photoObjectPath: text("photo_object_path"),
  photoMimeType: text("photo_mime_type"),
  photoFilename: text("photo_filename"),
  photoSize: integer("photo_size"),
  linkUrl: text("link_url"),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  telegramMessageId: integer("telegram_message_id"),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("destination_signature_outbox_trigger_delivery_unique").on(t.triggerDeliveryId),
  index("destination_signature_outbox_queue").on(t.status, t.nextAttemptAt),
]);
