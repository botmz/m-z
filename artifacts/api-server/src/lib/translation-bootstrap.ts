const ENABLE_TRANSLATION_ONCE_SQL = `
WITH first_start AS (
  INSERT INTO app_settings(key, value)
  VALUES ('argos_translation_bootstrap_v1', 'true'::jsonb)
  ON CONFLICT (key) DO NOTHING
  RETURNING 1
)
INSERT INTO app_settings(key, value)
SELECT 'settings',
  COALESCE((SELECT value FROM app_settings WHERE key = 'settings'), '{}'::jsonb)
    || '{"translationEnabled": true}'::jsonb
FROM first_start
ON CONFLICT (key) DO UPDATE
  SET value = app_settings.value || EXCLUDED.value
RETURNING key
`;

type QueryResult = { rowCount: number | null };
type Query = (sql: string) => Promise<QueryResult>;

export async function bootstrapTranslationEnabledOnce(
  query: Query,
  enabled: boolean,
): Promise<boolean> {
  if (!enabled) return false;
  const result = await query(ENABLE_TRANSLATION_ONCE_SQL);
  return (result.rowCount ?? 0) > 0;
}
