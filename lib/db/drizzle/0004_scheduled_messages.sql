CREATE TABLE "scheduled_message_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"schedule_id" integer NOT NULL,
	"destination_id" integer,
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
CREATE TABLE "scheduled_message_targets" (
	"id" serial PRIMARY KEY NOT NULL,
	"schedule_id" integer NOT NULL,
	"destination_id" integer,
	"destination_key" text NOT NULL,
	"destination_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scheduled_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"content_kind" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"link_url" text,
	"media_object_path" text,
	"media_mime_type" text,
	"media_filename" text,
	"media_size" integer,
	"schedule_type" text NOT NULL,
	"timezone" text NOT NULL,
	"start_date" date NOT NULL,
	"local_time" text NOT NULL,
	"repeat_days" integer[] DEFAULT '{}' NOT NULL,
	"ends_on" date,
	"next_run_at" timestamp with time zone NOT NULL,
	"last_run_at" timestamp with time zone,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "scheduled_message_deliveries" ADD CONSTRAINT "scheduled_message_deliveries_schedule_id_scheduled_messages_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."scheduled_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_message_deliveries" ADD CONSTRAINT "scheduled_message_deliveries_destination_id_destination_channels_id_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."destination_channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_message_targets" ADD CONSTRAINT "scheduled_message_targets_schedule_id_scheduled_messages_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."scheduled_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_message_targets" ADD CONSTRAINT "scheduled_message_targets_destination_id_destination_channels_id_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."destination_channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scheduled_message_delivery_dedup" ON "scheduled_message_deliveries" USING btree ("schedule_id","occurrence_at","destination_key");--> statement-breakpoint
CREATE INDEX "scheduled_message_delivery_queue" ON "scheduled_message_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "scheduled_message_targets_unique" ON "scheduled_message_targets" USING btree ("schedule_id","destination_key");--> statement-breakpoint
CREATE INDEX "scheduled_message_targets_schedule" ON "scheduled_message_targets" USING btree ("schedule_id");--> statement-breakpoint
CREATE INDEX "scheduled_messages_due" ON "scheduled_messages" USING btree ("status","next_run_at");