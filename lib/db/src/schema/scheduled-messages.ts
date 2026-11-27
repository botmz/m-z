import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { adminSettings } from "./admin";
import { destinationChannels } from "./channels";

/**
 * The base schedule tables predate the Drizzle schema snapshots. Keep their
 * existing columns, checks, and indexes represented here so schema sync is
 * additive and never proposes replacing stored schedules or attachments.
 */
export const scheduledMessages = pgTable("scheduled_messages", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id").notNull().default(1)
    .references(() => adminSettings.id, { onDelete: "cascade" }),
  destinationId: integer("destination_id")
    .references(() => destinationChannels.id, { onDelete: "set null" }),
  title: text("title").notNull().default(""),
  contentKind: text("content_kind").notNull().default("text"),
  text: text("text").notNull().default(""),
  textHtml: text("text_html"),
  caption: text("caption").notNull().default(""),
  captionHtml: text("caption_html"),
  linkUrl: text("link_url"),
  status: text("status").notNull().default("draft"),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  timeZone: text("time_zone").notNull().default("UTC"),
  attempts: smallint("attempts").notNull().default(0),
  maxAttempts: smallint("max_attempts").notNull().default(5),
  telegramMessageIds: jsonb("telegram_message_ids").notNull().default([]),
  lastError: text("last_error"),
  retryRequiresConfirmation: boolean("retry_requires_confirmation").notNull().default(false),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  version: integer("version").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  idempotencyKey: text("idempotency_key"),
  sentPartCount: smallint("sent_part_count").notNull().default(0),
  scheduleType: text("schedule_type").notNull().default("once"),
  startDate: date("start_date", { mode: "string" }).notNull().default(sql`CURRENT_DATE`),
  localTime: text("local_time").notNull().default("00:00"),
  repeatDays: integer("repeat_days").array().notNull().default([]),
  endsOn: date("ends_on", { mode: "string" }),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
}, (table) => [
  check(
    "scheduled_messages_attempts_check",
    sql`${table.attempts} >= 0 AND ${table.maxAttempts} BETWEEN 1 AND 10 AND ${table.sentPartCount} >= 0`,
  ),
  check(
    "scheduled_messages_status_check",
    sql`${table.status} IN ('draft', 'scheduled', 'sending', 'sent', 'failed', 'cancelled')`,
  ),
  index("scheduled_messages_destination_idx").on(table.destinationId),
  index("scheduled_messages_due_idx").on(table.status, table.nextAttemptAt),
  index("scheduled_messages_schedule_due_idx").on(table.status, table.scheduledAt),
  uniqueIndex("scheduled_messages_owner_idempotency_idx").on(table.ownerId, table.idempotencyKey),
  index("scheduled_messages_owner_updated_idx").on(table.ownerId, table.updatedAt),
]);

export const scheduledMessageAttachments = pgTable("scheduled_message_attachments", {
  id: serial("id").primaryKey(),
  scheduledMessageId: integer("scheduled_message_id").notNull()
    .references(() => scheduledMessages.id, { onDelete: "cascade" }),
  objectPath: text("object_path").notNull(),
  generation: text("generation"),
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  contentType: text("content_type").notNull(),
  size: integer("size").notNull(),
  sortOrder: smallint("sort_order").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check(
    "scheduled_message_attachments_kind_check",
    sql`${table.kind} IN ('photo', 'video', 'file')`,
  ),
  check(
    "scheduled_message_attachments_size_check",
    sql`${table.size} > 0 AND ${table.sortOrder} BETWEEN 0 AND 9`,
  ),
  index("scheduled_message_attachments_order_idx").on(table.scheduledMessageId, table.sortOrder),
]);

export const scheduledMessageAttempts = pgTable("scheduled_message_attempts", {
  id: serial("id").primaryKey(),
  scheduledMessageId: integer("scheduled_message_id").notNull()
    .references(() => scheduledMessages.id, { onDelete: "cascade" }),
  deliveryId: integer("delivery_id")
    .references(() => scheduledMessageDeliveries.id, { onDelete: "set null" }),
  status: text("status").notNull(),
  detail: text("detail").notNull(),
  telegramMessageIds: jsonb("telegram_message_ids").notNull().default([]),
  ambiguous: boolean("ambiguous").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("scheduled_message_attempts_delivery_idx").on(table.deliveryId),
]);

export const scheduledMessageTargets = pgTable("scheduled_message_targets", {
  id: serial("id").primaryKey(),
  scheduleId: integer("schedule_id").notNull()
    .references(() => scheduledMessages.id, { onDelete: "cascade" }),
  destinationId: integer("destination_id")
    .references(() => destinationChannels.id, { onDelete: "set null" }),
  destinationKey: text("destination_key").notNull(),
  destinationName: text("destination_name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("scheduled_message_targets_unique").on(table.scheduleId, table.destinationKey),
  index("scheduled_message_targets_schedule").on(table.scheduleId),
]);

export const scheduledMessageDeliveries = pgTable("scheduled_message_deliveries", {
  id: serial("id").primaryKey(),
  scheduleId: integer("schedule_id").notNull()
    .references(() => scheduledMessages.id, { onDelete: "cascade" }),
  destinationId: integer("destination_id")
    .references(() => destinationChannels.id, { onDelete: "set null" }),
  destinationKey: text("destination_key").notNull(),
  destinationName: text("destination_name").notNull(),
  occurrenceAt: timestamp("occurrence_at", { withTimezone: true }).notNull(),
  manual: boolean("manual").notNull().default(false),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  telegramMessageId: integer("telegram_message_id"),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("scheduled_message_delivery_dedup").on(table.scheduleId, table.occurrenceAt, table.destinationKey),
  index("scheduled_message_delivery_queue").on(table.status, table.nextAttemptAt),
]);
