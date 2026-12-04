CREATE TABLE IF NOT EXISTS "destination_periodic_signatures" (
	"destination_id" integer PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"count_every" integer DEFAULT 5 NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"photo_object_path" text,
	"photo_mime_type" text,
	"photo_filename" text,
	"photo_size" integer,
	"link_url" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "destination_signature_outbox" ADD COLUMN IF NOT EXISTS "photo_object_path" text;--> statement-breakpoint
ALTER TABLE "destination_signature_outbox" ADD COLUMN IF NOT EXISTS "photo_mime_type" text;--> statement-breakpoint
ALTER TABLE "destination_signature_outbox" ADD COLUMN IF NOT EXISTS "photo_filename" text;--> statement-breakpoint
ALTER TABLE "destination_signature_outbox" ADD COLUMN IF NOT EXISTS "photo_size" integer;--> statement-breakpoint
ALTER TABLE "destination_signature_outbox" ADD COLUMN IF NOT EXISTS "link_url" text;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'destination_periodic_signatures_destination_id_destination_channels_id_fk') THEN
    ALTER TABLE "destination_periodic_signatures" ADD CONSTRAINT "destination_periodic_signatures_destination_id_destination_channels_id_fk"
      FOREIGN KEY ("destination_id") REFERENCES "public"."destination_channels"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;