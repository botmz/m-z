CREATE TABLE IF NOT EXISTS "destination_signature_outbox" (
	"id" serial PRIMARY KEY NOT NULL,
	"destination_id" integer NOT NULL,
	"trigger_delivery_id" integer NOT NULL,
	"text" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"telegram_message_id" integer,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "destination_signature_state" (
	"destination_id" integer PRIMARY KEY NOT NULL,
	"messages_since_last_signature" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'destination_signature_outbox_destination_id_destination_channels_id_fk') THEN
    ALTER TABLE "destination_signature_outbox" ADD CONSTRAINT "destination_signature_outbox_destination_id_destination_channels_id_fk"
      FOREIGN KEY ("destination_id") REFERENCES "public"."destination_channels"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'destination_signature_outbox_trigger_delivery_id_message_deliveries_id_fk') THEN
    ALTER TABLE "destination_signature_outbox" ADD CONSTRAINT "destination_signature_outbox_trigger_delivery_id_message_deliveries_id_fk"
      FOREIGN KEY ("trigger_delivery_id") REFERENCES "public"."message_deliveries"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'destination_signature_state_destination_id_destination_channels_id_fk') THEN
    ALTER TABLE "destination_signature_state" ADD CONSTRAINT "destination_signature_state_destination_id_destination_channels_id_fk"
      FOREIGN KEY ("destination_id") REFERENCES "public"."destination_channels"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "destination_signature_outbox_trigger_delivery_unique" ON "destination_signature_outbox" USING btree ("trigger_delivery_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "destination_signature_outbox_queue" ON "destination_signature_outbox" USING btree ("status","next_attempt_at");