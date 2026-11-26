import {
  boolean,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { destinationChannels } from "./channels";

export const scheduledMessages = pgTable("scheduled_messages", {
  id: serial("id").primaryKey(),
  title: text("title").notNull().default(""),
  contentKind: text("content_kind").notNull(),
  text: text("text").notNull().default(""),
  linkUrl: text("link_url"),
  mediaObjectPath: text("media_object_path"),
  mediaMimeType: text("media_mime_type"),
  mediaFilename: text("media_filename"),
  mediaSize: integer("media_size"),
  scheduleType: text("schedule_type").notNull(),
  timezone: text("timezone").notNull(),
  startDate: date("start_date", { mode: "string" }).notNull(),
  localTime: text("local_time").notNull(),
  repeatDays: integer("repeat_days").array().notNull().default([]),
  endsOn: date("ends_on", { mode: "string" }),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  status: text("status").notNull().default("scheduled"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("scheduled_messages_due").on(table.status, table.nextRunAt),
]);

export const scheduledMessageTargets = pgTable("scheduled_message_targets", {
  id: serial("id").primaryKey(),
  scheduleId: integer("schedule_id").notNull().references(() => scheduledMessages.id, { onDelete: "cascade" }),
  destinationId: integer("destination_id").references(() => destinationChannels.id, { onDelete: "set null" }),
  destinationKey: text("destination_key").notNull(),
  destinationName: text("destination_name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("scheduled_message_targets_unique").on(table.scheduleId, table.destinationKey),
  index("scheduled_message_targets_schedule").on(table.scheduleId),
]);

export const scheduledMessageDeliveries = pgTable("scheduled_message_deliveries", {
  id: serial("id").primaryKey(),
  scheduleId: integer("schedule_id").notNull().references(() => scheduledMessages.id, { onDelete: "cascade" }),
  destinationId: integer("destination_id").references(() => destinationChannels.id, { onDelete: "set null" }),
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
