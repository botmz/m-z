#!/usr/bin/env bash
# Isolated integration test. Never uses the owner's DATABASE_URL or Telegram credentials.
set -euo pipefail
cd "$(dirname "$0")/.."

PG_BIN="$(dirname "$(command -v initdb)")"
TEST_ROOT="$(mktemp -d /tmp/mz-startup-test.XXXXXX)"
PG_PORT=55439
API_PORT=18939
API_PID=""
EXPECTED_MIGRATIONS="$(node -p 'JSON.parse(require("node:fs").readFileSync("lib/db/drizzle/meta/_journal.json","utf8")).entries.length')"

cleanup() {
  if [[ -n "$API_PID" ]]; then
    kill "$API_PID" 2>/dev/null || true
    wait "$API_PID" 2>/dev/null || true
  fi
  "$PG_BIN/pg_ctl" -D "$TEST_ROOT/db" -m fast stop >/dev/null 2>&1 || true
}
trap cleanup EXIT

"$PG_BIN/initdb" -D "$TEST_ROOT/db" --auth=trust --username=mz_test >"$TEST_ROOT/initdb.log"
"$PG_BIN/pg_ctl" -D "$TEST_ROOT/db" -l "$TEST_ROOT/postgres.log" \
  -o "-h 127.0.0.1 -p $PG_PORT -k $TEST_ROOT" -w start >/dev/null

sql() {
  "$PG_BIN/psql" -h 127.0.0.1 -p "$PG_PORT" -U mz_test -d postgres \
    -v ON_ERROR_STOP=1 -qAtc "$1"
}

start_api() {
  env -i PATH="$PATH" NODE_ENV=production PORT="$API_PORT" \
    MZ_AUTO_MIGRATE=true SERVE_WEB_UI=true \
    MEDIA_DIR="$TEST_ROOT/media" \
    DATABASE_URL="postgresql://mz_test@127.0.0.1:$PG_PORT/postgres" \
    SESSION_SECRET=isolated-test-only-session-secret-at-least-32-characters \
    ADMIN_INITIAL_PASSWORD=isolated-test-only-owner-password \
    node artifacts/api-server/dist/index.mjs >>"$TEST_ROOT/api.log" 2>&1 &
  API_PID=$!
  for attempt in $(seq 1 45); do
    if curl --fail --silent "http://127.0.0.1:$API_PORT/api/healthz" >/dev/null; then
      curl --fail --silent "http://127.0.0.1:$API_PORT/login" -o "$TEST_ROOT/login.html"
      cmp -s "$TEST_ROOT/login.html" artifacts/mz-telegram/dist/public/index.html
      asset_path="$(grep -oE '/assets/[^\" ]+\.(js|css)' "$TEST_ROOT/login.html" | head -n 1)"
      test -n "$asset_path"
      curl --fail --silent "http://127.0.0.1:$API_PORT$asset_path" -o "$TEST_ROOT/frontend-asset"
      test -s "$TEST_ROOT/frontend-asset"
      curl --fail --silent "http://127.0.0.1:$API_PORT/api/mz/auth" |
        node -e 'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => { if (JSON.parse(s).configured !== true) process.exit(1); });'
      return
    fi
    if ! kill -0 "$API_PID" 2>/dev/null; then break; fi
    sleep 1
  done
  cat "$TEST_ROOT/api.log"
  return 1
}

stop_api() {
  kill "$API_PID"
  wait "$API_PID" || true
  API_PID=""
}

start_api
test "$(sql "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")" = "21"
test "$(sql 'SELECT count(*) FROM drizzle.__drizzle_migrations')" = "$EXPECTED_MIGRATIONS"
test "$(sql 'SELECT count(*) FROM admin_settings WHERE id=1 AND length(password_hash)>0')" = "1"
sql "INSERT INTO app_settings(key,value) VALUES ('startup_test_marker','\"preserved\"'::jsonb)" >/dev/null
original_hash="$(sql 'SELECT password_hash FROM admin_settings WHERE id=1')"
echo "PASS: fresh database migrated; 21 application tables exist; admin initialization succeeded."

stop_api
env -i PATH="$PATH" NODE_ENV=test \
  DATABASE_URL="postgresql://mz_test@127.0.0.1:$PG_PORT/postgres" \
  MEDIA_DIR="$TEST_ROOT/media" \
  pnpm --filter @workspace/api-server run test
echo "PASS: API integration and worker tests passed on the disposable PostgreSQL database."
start_api

origin="http://127.0.0.1:$API_PORT"
cookie_jar="$TEST_ROOT/cookies.txt"
curl --fail --silent --show-error -c "$cookie_jar" \
  -H "Origin: $origin" -H "Content-Type: application/json" \
  -d '{"password":"isolated-test-only-owner-password"}' "$origin/api/mz/auth" >/dev/null

empty_weekday_status="$(curl --silent --show-error --max-time 15 -b "$cookie_jar" \
  -o "$TEST_ROOT/empty-weekdays.json" -w '%{http_code}' \
  -X POST -H "Origin: $origin" -H "Content-Type: application/json" \
  -d '{"title":"Weekday validation test","contentKind":"text","text":"validation only","linkUrl":null,"mediaObjectPath":null,"mediaMimeType":null,"mediaFilename":null,"mediaSize":null,"destinationIds":[-2147483647],"scheduleType":"weekly","timezone":"UTC","startDate":"2026-11-01","localTime":"08:00","repeatDays":[],"endsOn":null}' \
  "$origin/api/mz/scheduled-messages")"
test "$empty_weekday_status" = "400"
grep -Fq "اختر يوماً واحداً على الأقل للتكرار الأسبوعي" "$TEST_ROOT/empty-weekdays.json"

route_source_id="$(sql "INSERT INTO source_channels(name,username,enabled) VALUES ('Routing API source','@routing_api_source',true) RETURNING id")"
route_destination_id="$(sql "INSERT INTO destination_channels(name,username,enabled) VALUES ('Routing API destination','@routing_api_destination',true) RETURNING id")"
unrelated_source_id="$(sql "INSERT INTO source_channels(name,username,enabled) VALUES ('Unrelated routing source','@unrelated_routing_source',true) RETURNING id")"
unrelated_destination_id="$(sql "INSERT INTO destination_channels(name,username,enabled) VALUES ('Unrelated routing destination','@unrelated_routing_destination',true) RETURNING id")"
sql "INSERT INTO routing_rules(source_id,destination_id) VALUES ($unrelated_source_id,$unrelated_destination_id)" >/dev/null
scheduled_lock_status=""
for attempt in $(seq 1 20); do
  scheduled_lock_status="$(sql 'SELECT pg_try_advisory_lock(128006,2)')"
  [[ "$scheduled_lock_status" == "f" ]] && break
  sleep 0.2
done
test "$scheduled_lock_status" = "f"
curl --fail --silent --show-error --max-time 15 -b "$cookie_jar" \
  -X PUT -H "Origin: $origin" -H "Content-Type: application/json" \
  -d "{\"destinationIds\":[-$route_destination_id]}" \
  "$origin/api/mz/channels/$route_source_id/routing" >/dev/null
test "$(sql "SELECT destination_id FROM routing_rules WHERE source_id=$route_source_id")" = "$route_destination_id"
test "$(sql "SELECT destination_id FROM routing_rules WHERE source_id=$unrelated_source_id")" = "$unrelated_destination_id"
route_error_status="$(curl --silent --show-error --max-time 15 -b "$cookie_jar" \
  -o "$TEST_ROOT/routing-error.json" -w '%{http_code}' \
  -X PUT -H "Origin: $origin" -H "Content-Type: application/json" \
  -d '{"destinationIds":[-2147483647]}' \
  "$origin/api/mz/channels/$route_source_id/routing")"
test "$route_error_status" = "400"
grep -Fq "إحدى قنوات الوجهة المحددة غير موجودة" "$TEST_ROOT/api.log"
! grep -Fq "isolated-test-only-session-secret-at-least-32-characters" "$TEST_ROOT/api.log"
! grep -Fq "isolated-test-only-owner-password" "$TEST_ROOT/api.log"
echo "PASS: routing API saves with scheduled-worker lock held, preserves unrelated routes, and logs a safe actionable error."
echo "PASS: API rejects weekly schedules with no selected weekday."

upload_file="$TEST_ROOT/upload.png"
printf 'authenticated-upload-test' >"$upload_file"
upload_size="$(wc -c <"$upload_file" | tr -d ' ')"
upload_response="$(curl --fail --silent --show-error -b "$cookie_jar" \
  -H "Origin: $origin" -H "Content-Type: application/json" \
  -d "{\"name\":\"upload-test.png\",\"size\":$upload_size,\"contentType\":\"image/png\"}" \
  "$origin/api/mz/scheduled-messages/upload-url")"
upload_url="$(printf '%s' "$upload_response" | node -e 'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => console.log(JSON.parse(s).uploadUrl));')"
object_path="$(printf '%s' "$upload_response" | node -e 'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => console.log(JSON.parse(s).objectPath));')"
curl --fail --silent --show-error -X PUT -b "$cookie_jar" \
  -H "Origin: $origin" -H "Content-Type: image/png" \
  --data-binary "@$upload_file" "$upload_url" >/dev/null
test -s "$TEST_ROOT/media/scheduled/$(basename "$object_path")"
upload_schedule_id="$(sql "INSERT INTO scheduled_messages(owner_id,title,content_kind,text,status,time_zone,schedule_type,start_date,local_time) VALUES (1,'Upload endpoint test','photo','Uploaded test','draft','UTC','once',CURRENT_DATE,'00:00') RETURNING id")"
sql "INSERT INTO scheduled_message_attachments(scheduled_message_id,object_path,kind,name,content_type,size,sort_order) VALUES ($upload_schedule_id,'$object_path','photo','upload-test.png','image/png',$upload_size,0)" >/dev/null
curl --fail --silent --show-error -b "$cookie_jar" \
  "$origin/api/mz/scheduled-messages/$upload_schedule_id/media" -o "$TEST_ROOT/preview.png"
cmp -s "$upload_file" "$TEST_ROOT/preview.png"
echo "PASS: authenticated media upload, schedule attachment, and protected preview use MEDIA_DIR."

destination_id="$(sql "INSERT INTO destination_channels(name,username,enabled) VALUES ('Restart test','@scheduled_restart_test',true) RETURNING id")"
weekday="$(sql 'SELECT extract(dow from now())::int')"
schedule_id="$(sql "INSERT INTO scheduled_messages(owner_id,destination_id,title,content_kind,text,status,scheduled_at,time_zone,schedule_type,start_date,local_time,repeat_days) VALUES (1,$destination_id,'Restart recovery test','photo','restart fixture','scheduled',now()-interval '1 minute','UTC','weekly',CURRENT_DATE,'00:00',ARRAY[$weekday]) RETURNING id")"
sql "INSERT INTO scheduled_message_targets(schedule_id,destination_id,destination_key,destination_name) VALUES ($schedule_id,$destination_id,'@scheduled_restart_test','Restart test')" >/dev/null
media_name="00000000-0000-4000-8000-000000000001.png"
mkdir -p "$TEST_ROOT/media/scheduled"
printf 'restart-persistent-media' >"$TEST_ROOT/media/scheduled/$media_name"
media_size="$(wc -c <"$TEST_ROOT/media/scheduled/$media_name" | tr -d ' ')"
sql "INSERT INTO scheduled_message_attachments(scheduled_message_id,object_path,kind,name,content_type,size,sort_order) VALUES ($schedule_id,'/media/scheduled/$media_name','photo','restart.png','image/png',$media_size,0)" >/dev/null

for attempt in $(seq 1 30); do
  delivery_status="$(sql "SELECT status FROM scheduled_message_deliveries WHERE schedule_id=$schedule_id ORDER BY id LIMIT 1")"
  [[ "$delivery_status" == "retrying" ]] && break
  sleep 1
done
test "$delivery_status" = "retrying"
test "$(sql "SELECT count(*) FROM scheduled_message_deliveries WHERE schedule_id=$schedule_id")" = "1"
test "$(sql "SELECT repeat_days::text FROM scheduled_messages WHERE id=$schedule_id")" = "{$weekday}"
test "$(sql "SELECT schedule_type FROM scheduled_messages WHERE id=$schedule_id")" = "weekly"
next_weekly_run="$(sql "SELECT scheduled_at::text FROM scheduled_messages WHERE id=$schedule_id")"
test "$(sql "SELECT scheduled_at>now() FROM scheduled_messages WHERE id=$schedule_id")" = "t"

stop_api
start_api
test "$(sql 'SELECT count(*) FROM drizzle.__drizzle_migrations')" = "$EXPECTED_MIGRATIONS"
test "$(sql 'SELECT password_hash FROM admin_settings WHERE id=1')" = "$original_hash"
sleep 2
test "$(sql "SELECT count(*) FROM scheduled_message_deliveries WHERE schedule_id=$schedule_id")" = "1"
test "$(sql "SELECT status FROM scheduled_message_deliveries WHERE schedule_id=$schedule_id")" = "retrying"
test "$(sql "SELECT repeat_days::text FROM scheduled_messages WHERE id=$schedule_id")" = "{$weekday}"
test "$(sql "SELECT scheduled_at::text FROM scheduled_messages WHERE id=$schedule_id")" = "$next_weekly_run"
test -s "$TEST_ROOT/media/scheduled/$media_name"
echo "PASS: selected weekly days and next run survive a server restart without duplicate queue rows."
echo "PASS: repeat startup keeps the existing admin and migration history."

# Simulate an existing database initialized by manual SQL without a Drizzle journal.
# This is exclusively the disposable local cluster created above.
stop_api
sql 'TRUNCATE drizzle.__drizzle_migrations' >/dev/null
start_api
test "$(sql 'SELECT count(*) FROM drizzle.__drizzle_migrations')" = "$EXPECTED_MIGRATIONS"
test "$(sql "SELECT value #>> '{}' FROM app_settings WHERE key='startup_test_marker'")" = "preserved"
test "$(sql 'SELECT password_hash FROM admin_settings WHERE id=1')" = "$original_hash"
test "$(sql "SELECT count(*) FROM scheduled_message_deliveries WHERE schedule_id=$schedule_id")" = "1"
test -s "$TEST_ROOT/media/scheduled/$media_name"
echo "PASS: untracked existing schema is adopted without losing settings or replacing the admin."
grep -E 'Applying PostgreSQL migrations|migrations applied|Server listening' "$TEST_ROOT/api.log"
