-- Additive and idempotent: scheduled-message and cleanup data already exists
-- in some development databases, so never drop, truncate, or recreate it.
CREATE TABLE IF NOT EXISTS "scheduled_messages" (
  "id" serial PRIMARY KEY NOT NULL,
  "owner_id" integer DEFAULT 1 NOT NULL REFERENCES "admin_settings"("id") ON DELETE CASCADE,
  "destination_id" integer REFERENCES "destination_channels"("id") ON DELETE SET NULL,
  "text" text DEFAULT '' NOT NULL,
  "text_html" text,
  "caption" text DEFAULT '' NOT NULL,
  "caption_html" text,
  "status" text DEFAULT 'draft' NOT NULL,
  "scheduled_at" timestamp with time zone,
  "next_attempt_at" timestamp with time zone,
  "time_zone" text DEFAULT 'UTC' NOT NULL,
  "attempts" smallint DEFAULT 0 NOT NULL,
  "max_attempts" smallint DEFAULT 5 NOT NULL,
  "telegram_message_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "last_error" text,
  "retry_requires_confirmation" boolean DEFAULT false NOT NULL,
  "claimed_at" timestamp with time zone,
  "sent_at" timestamp with time zone,
  "deleted_at" timestamp with time zone,
  "version" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "idempotency_key" text,
  "sent_part_count" smallint DEFAULT 0 NOT NULL,
  "title" text DEFAULT '' NOT NULL,
  "content_kind" text DEFAULT 'text' NOT NULL,
  "link_url" text,
  "schedule_type" text DEFAULT 'once' NOT NULL,
  "start_date" date DEFAULT CURRENT_DATE NOT NULL,
  "local_time" text DEFAULT '00:00' NOT NULL,
  "repeat_days" integer[] DEFAULT '{}'::integer[] NOT NULL,
  "ends_on" date,
  "last_run_at" timestamp with time zone,
  CONSTRAINT "scheduled_messages_attempts_check"
    CHECK ("attempts" >= 0 AND "max_attempts" BETWEEN 1 AND 10 AND "sent_part_count" >= 0),
  CONSTRAINT "scheduled_messages_status_check"
    CHECK ("status" IN ('draft', 'scheduled', 'sending', 'sent', 'failed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "owner_id" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "destination_id" integer;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "text" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "text_html" text;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "caption" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "caption_html" text;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'draft' NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "scheduled_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "next_attempt_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "time_zone" text NOT NULL DEFAULT 'UTC';
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "attempts" smallint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "max_attempts" smallint DEFAULT 5 NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "telegram_message_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "last_error" text;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "retry_requires_confirmation" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "claimed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "sent_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "idempotency_key" text;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "sent_part_count" smallint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "title" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "content_kind" text DEFAULT 'text' NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "link_url" text;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "schedule_type" text DEFAULT 'once' NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "start_date" date DEFAULT CURRENT_DATE NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "local_time" text DEFAULT '00:00' NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "repeat_days" integer[] DEFAULT '{}'::integer[] NOT NULL;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "ends_on" date;
--> statement-breakpoint
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "last_run_at" timestamp with time zone;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_messages_owner_id_admin_settings_id_fk') THEN
    ALTER TABLE "scheduled_messages" ADD CONSTRAINT "scheduled_messages_owner_id_admin_settings_id_fk"
      FOREIGN KEY ("owner_id") REFERENCES "admin_settings"("id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_messages_destination_id_destination_channels_id_fk') THEN
    ALTER TABLE "scheduled_messages" ADD CONSTRAINT "scheduled_messages_destination_id_destination_channels_id_fk"
      FOREIGN KEY ("destination_id") REFERENCES "destination_channels"("id") ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_messages_attempts_check') THEN
    ALTER TABLE "scheduled_messages" ADD CONSTRAINT "scheduled_messages_attempts_check"
      CHECK ("attempts" >= 0 AND "max_attempts" BETWEEN 1 AND 10 AND "sent_part_count" >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_messages_status_check') THEN
    ALTER TABLE "scheduled_messages" ADD CONSTRAINT "scheduled_messages_status_check"
      CHECK ("status" IN ('draft', 'scheduled', 'sending', 'sent', 'failed', 'cancelled'));
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "scheduled_message_attachments" (
  "id" serial PRIMARY KEY NOT NULL,
  "scheduled_message_id" integer NOT NULL REFERENCES "scheduled_messages"("id") ON DELETE CASCADE,
  "object_path" text NOT NULL,
  "generation" text,
  "kind" text NOT NULL,
  "name" text NOT NULL,
  "content_type" text NOT NULL,
  "size" integer NOT NULL,
  "sort_order" smallint NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "scheduled_message_attachments_kind_check" CHECK ("kind" IN ('photo', 'video', 'file')),
  CONSTRAINT "scheduled_message_attachments_size_check"
    CHECK ("size" > 0 AND "sort_order" BETWEEN 0 AND 9)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "scheduled_message_attempts" (
  "id" serial PRIMARY KEY NOT NULL,
  "scheduled_message_id" integer NOT NULL REFERENCES "scheduled_messages"("id") ON DELETE CASCADE,
  "status" text NOT NULL,
  "detail" text NOT NULL,
  "telegram_message_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "ambiguous" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "scheduled_message_targets" (
  "id" serial PRIMARY KEY NOT NULL,
  "schedule_id" integer NOT NULL REFERENCES "scheduled_messages"("id") ON DELETE CASCADE,
  "destination_id" integer REFERENCES "destination_channels"("id") ON DELETE SET NULL,
  "destination_key" text NOT NULL,
  "destination_name" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "scheduled_message_deliveries" (
  "id" serial PRIMARY KEY NOT NULL,
  "schedule_id" integer NOT NULL REFERENCES "scheduled_messages"("id") ON DELETE CASCADE,
  "destination_id" integer REFERENCES "destination_channels"("id") ON DELETE SET NULL,
  "destination_key" text NOT NULL,
  "destination_name" text NOT NULL,
  "occurrence_at" timestamp with time zone NOT NULL,
  "manual" boolean DEFAULT false NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "telegram_message_id" integer,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "scheduled_messages_owner_idempotency_idx"
  ON "scheduled_messages" USING btree ("owner_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_messages_destination_idx"
  ON "scheduled_messages" USING btree ("destination_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_messages_due_idx"
  ON "scheduled_messages" USING btree ("status","next_attempt_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_messages_owner_updated_idx"
  ON "scheduled_messages" USING btree ("owner_id","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_message_attachments_order_idx"
  ON "scheduled_message_attachments" USING btree ("scheduled_message_id","sort_order");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "scheduled_message_targets_unique"
  ON "scheduled_message_targets" USING btree ("schedule_id","destination_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_message_targets_schedule"
  ON "scheduled_message_targets" USING btree ("schedule_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "scheduled_message_delivery_dedup"
  ON "scheduled_message_deliveries" USING btree ("schedule_id","occurrence_at","destination_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_message_delivery_queue"
  ON "scheduled_message_deliveries" USING btree ("status","next_attempt_at");
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "content_purged" boolean DEFAULT false NOT NULL;