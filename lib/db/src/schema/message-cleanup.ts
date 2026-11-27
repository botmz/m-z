import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

// These tables already contain cleanup history and upload references. They are
// modeled here to keep schema synchronization from proposing their removal.
export const messageCleanupRuns = pgTable("message_cleanup_runs", {
  id: serial("id").primaryKey(),
  trigger: text("trigger").notNull(),
  status: text("status").notNull().default("running"),
  retentionDays: integer("retention_days").notNull(),
  messagesScrubbed: integer("messages_scrubbed").notNull().default(0),
  translationsDeleted: integer("translations_deleted").notNull().default(0),
  filesDeleted: integer("files_deleted").notNull().default(0),
  bytesReleased: bigint("bytes_released", { mode: "number" }).notNull().default(0),
  retainedUnconfirmed: integer("retained_unconfirmed").notNull().default(0),
  failedFiles: integer("failed_files").notNull().default(0),
  error: text("error"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
}, (table) => [
  check("message_cleanup_runs_retention_check", sql`${table.retentionDays} BETWEEN 1 AND 365`),
  check("message_cleanup_runs_status_check", sql`${table.status} IN ('running', 'completed', 'partial', 'failed')`),
  check("message_cleanup_runs_trigger_check", sql`${table.trigger} IN ('manual', 'automatic')`),
  index("message_cleanup_runs_started_idx").on(table.startedAt),
]);

export const messageCleanupUploads = pgTable("message_cleanup_uploads", {
  objectPath: text("object_path").primaryKey(),
  generation: text("generation"),
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  contentType: text("content_type").notNull(),
  size: integer("size").notNull(),
  state: text("state").notNull().default("tracked"),
  lastError: text("last_error"),
  uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (table) => [
  check("message_cleanup_uploads_size_check", sql`${table.size} > 0`),
  check("message_cleanup_uploads_state_check", sql`${table.state} IN ('tracked', 'deleting', 'deleted')`),
  index("message_cleanup_uploads_state_age_idx").on(table.state, table.uploadedAt),
]);
