import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findMissingDatabaseTables,
  requiredDatabaseTables,
} from "../src/lib/required-tables";

test("the required application schema includes the admin login tables", () => {
  assert.ok(requiredDatabaseTables.includes("admin_settings"));
  assert.ok(requiredDatabaseTables.includes("admin_sessions"));
  assert.ok(requiredDatabaseTables.includes("audit_logs"));
});

test("schema verification reports missing admin and application tables", () => {
  assert.deepEqual(findMissingDatabaseTables(["admin_sessions", "messages"]), [
    "admin_settings",
    "audit_logs",
    "source_channels",
    "destination_channels",
    "routing_rules",
    "message_deliveries",
    "delivery_attempts",
    "destination_signature_state",
    "destination_signature_outbox",
    "destination_periodic_signatures",
    "app_settings",
    "market_prices",
    "message_translations",
    "message_album_items",
    "scheduled_messages",
    "scheduled_message_attachments",
    "scheduled_message_attempts",
    "scheduled_message_targets",
    "scheduled_message_deliveries",
  ]);
});

test("schema verification succeeds when all required tables exist", () => {
  assert.deepEqual(findMissingDatabaseTables([...requiredDatabaseTables]), []);
});
