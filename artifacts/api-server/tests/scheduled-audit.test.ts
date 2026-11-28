import assert from "node:assert/strict";
import test from "node:test";
import { writeScheduledAuditBestEffort } from "../src/lib/scheduled-audit";

test("a post-commit audit failure does not turn a saved schedule into a failed request", async () => {
  const failure = new Error("audit table unavailable");
  let loggedFailure: unknown;

  await writeScheduledAuditBestEffort(
    async () => {
      throw failure;
    },
    (error) => {
      loggedFailure = error;
    },
  );

  assert.equal(loggedFailure, failure);
});

test("successful schedule audit does not report a warning", async () => {
  let warned = false;
  await writeScheduledAuditBestEffort(
    async () => undefined,
    () => {
      warned = true;
    },
  );
  assert.equal(warned, false);
});
