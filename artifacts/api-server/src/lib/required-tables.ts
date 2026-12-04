export const requiredDatabaseTables = [
  "admin_settings",
  "admin_sessions",
  "audit_logs",
  "source_channels",
  "destination_channels",
  "routing_rules",
  "messages",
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
] as const;

export function findMissingDatabaseTables(foundTables: readonly string[]): string[] {
  const found = new Set(foundTables);
  return requiredDatabaseTables.filter((table) => !found.has(table));
}
