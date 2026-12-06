import assert from "node:assert/strict";
import { after, test } from "node:test";
import { pool, clearAuditLogs } from "../src/lib/store";

test("clearing stored audit logs keeps one event describing the cleanup", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO audit_logs(level,category,message) VALUES('info','test','temporary cleanup fixture')",
    );

    const deletedCount = await clearAuditLogs(client);
    const { rows } = await client.query<{ category: string; message: string }>(
      "SELECT category,message FROM audit_logs WHERE category='logs'",
    );

    assert.ok(deletedCount >= 1);
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.message, /تم تفريغ السجل/);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
});

after(async () => {
  await pool.end();
});
