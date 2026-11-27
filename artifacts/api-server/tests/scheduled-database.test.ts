import assert from "node:assert/strict";
import { after, test } from "node:test";
import { pool } from "../src/lib/store";

test("PostgreSQL deduplicates scheduled deliveries by message, occurrence, and destination", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: admins } = await client.query<{ id: number }>(
      "SELECT id FROM admin_settings ORDER BY id LIMIT 1",
    );
    assert.ok(admins[0], "development database must contain the configured admin");
    const { rows: schedules } = await client.query<{ id: number }>(
      `INSERT INTO scheduled_messages(owner_id,text,status,time_zone,scheduled_at)
       VALUES($1,'schedule integration fixture','draft','UTC',now()+interval '1 day')
       RETURNING id`,
      [admins[0].id],
    );
    const scheduleId = schedules[0]!.id;
    const occurrenceAt = new Date("2030-01-02T03:04:05.000Z");
    const insert = () => client.query(
      `INSERT INTO scheduled_message_deliveries
        (schedule_id,destination_id,destination_key,destination_name,occurrence_at,manual,status,next_attempt_at)
       VALUES($1,NULL,'@schedule_test','Scheduled test', $2,true,'pending',now())
       ON CONFLICT(schedule_id,occurrence_at,destination_key) DO NOTHING
       RETURNING id`,
      [scheduleId, occurrenceAt],
    );

    const first = await insert();
    const duplicate = await insert();
    assert.equal(first.rowCount, 1);
    assert.equal(duplicate.rowCount, 0);
    const deliveryId = first.rows[0]!.id;
    await client.query(
      `INSERT INTO scheduled_message_attempts
        (scheduled_message_id,delivery_id,status,detail,telegram_message_ids,ambiguous)
       VALUES($1,$2,'sent','mock delivery history','[901]'::jsonb,false)`,
      [scheduleId, deliveryId],
    );
    const history = await client.query<{ detail: string }>(
      "SELECT detail FROM scheduled_message_attempts WHERE delivery_id=$1",
      [deliveryId],
    );
    assert.equal(history.rows[0]?.detail, "mock delivery history");
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
});

after(async () => {
  await pool.end();
});
