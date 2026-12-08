import { test } from "node:test";
import assert from "node:assert/strict";
import { bootstrapTranslationEnabledOnce } from "../src/lib/translation-bootstrap";

test("translation bootstrap is opt-in and writes only once", async () => {
  const statements: string[] = [];
  const query = async (sql: string) => {
    statements.push(sql);
    return { rowCount: 1 };
  };

  assert.equal(await bootstrapTranslationEnabledOnce(query, false), false);
  assert.equal(statements.length, 0);

  assert.equal(await bootstrapTranslationEnabledOnce(query, true), true);
  assert.equal(statements.length, 1);
  assert.match(statements[0], /argos_translation_bootstrap_v1/);
  assert.match(statements[0], /translationEnabled/);
  assert.match(statements[0], /ON CONFLICT/);
  assert.doesNotMatch(statements[0], /\bDELETE\b|\bTRUNCATE\b/i);

  assert.equal(
    await bootstrapTranslationEnabledOnce(async () => ({ rowCount: 0 }), true),
    false,
  );
});
