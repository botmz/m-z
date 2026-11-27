ALTER TABLE "scheduled_message_attempts" ADD COLUMN IF NOT EXISTS "delivery_id" integer;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_message_attempts_delivery_id_scheduled_message_deliveries_id_fk') THEN
    ALTER TABLE "scheduled_message_attempts" ADD CONSTRAINT "scheduled_message_attempts_delivery_id_scheduled_message_deliveries_id_fk"
      FOREIGN KEY ("delivery_id") REFERENCES "scheduled_message_deliveries"("id") ON DELETE SET NULL;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_message_attempts_delivery_idx" ON "scheduled_message_attempts" USING btree ("delivery_id");