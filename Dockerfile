# Written by blitz.cloud for this project. It is yours now: blitz.cloud
# builds from it as it is, and you can change it like any other file.
########## Build stage ##########
FROM node:22-bookworm-slim AS builder
WORKDIR /app

RUN npm install -g pnpm@10.26.1
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*

COPY . .

RUN pnpm install --frozen-lockfile
RUN python3 -m pip install --break-system-packages --only-binary=:all: --no-cache-dir --target /app/.argos-packages -r requirements-argos.txt
RUN python3 artifacts/api-server/python/download_argos_model.py /tmp/translate-en_ar-1_0.argosmodel

ENV PORT=8080
ENV BASE_PATH=/

RUN pnpm --filter @workspace/mz-telegram build
RUN pnpm --filter @workspace/api-server build

########## Final stage ##########
FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends nginx python3 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /app /app
COPY --from=builder /tmp/translate-en_ar-1_0.argosmodel /app/argos-model/translate-en_ar-1_0.argosmodel
ENV ARGOS_BUNDLED_MODEL_FILE=/app/argos-model/translate-en_ar-1_0.argosmodel

RUN mkdir -p /tmp/nginx/client_temp /tmp/nginx/proxy_temp /tmp/nginx/fastcgi_temp /tmp/nginx/uwsgi_temp /tmp/nginx/scgi_temp \
    && chown -R 1000:1000 /tmp/nginx /app

RUN cat > /etc/nginx/nginx.conf <<'EOF'
worker_processes 1;
pid /tmp/nginx/nginx.pid;
error_log /dev/stderr;

events {
    worker_connections 1024;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;

    client_body_temp_path /tmp/nginx/client_temp;
    proxy_temp_path /tmp/nginx/proxy_temp;
    fastcgi_temp_path /tmp/nginx/fastcgi_temp;
    uwsgi_temp_path /tmp/nginx/uwsgi_temp;
    scgi_temp_path /tmp/nginx/scgi_temp;

    access_log off;

    server {
        listen 8080;

        root /app/artifacts/mz-telegram/dist/public;
        index index.html;

        location /api/ {
            proxy_pass http://127.0.0.1:3000/api/;
            proxy_set_header Host $host;
        }

        location / {
            try_files $uri $uri/ /index.html;
        }
    }
}
EOF

ENV PORT=8080
ENV MZ_AUTO_MIGRATE=true
EXPOSE 8080

# Start as root only to fix ownership of the mounted volume (root-owned by
# default), then drop to uid 1000 for the actual processes.
RUN cat > /entrypoint.sh <<'EOF'
#!/bin/sh
echo "entrypoint: uid=$(id -u) MEDIA_DIR=${MEDIA_DIR:-unset}"
if [ "$(id -u)" = "0" ]; then
  for d in "$MEDIA_DIR" /data; do
    if [ -n "$d" ] && [ -d "$d" ]; then
      chown -R 1000:1000 "$d" || echo "entrypoint: chown failed for $d"
    fi
  done
  exec setpriv --reuid=1000 --regid=1000 --init-groups /supervise.sh
fi
exec /supervise.sh
EOF
# Runs API + nginx; if either dies the container exits so Railway restarts it.
RUN cat > /supervise.sh <<'EOF'
#!/bin/sh
PORT=3000 node --enable-source-maps /app/artifacts/api-server/dist/index.mjs &
API=$!
nginx -g 'daemon off;' &
WEB=$!
trap 'kill $API $WEB 2>/dev/null; exit 0' TERM INT
while kill -0 $API 2>/dev/null && kill -0 $WEB 2>/dev/null; do sleep 2; done
echo "supervise: a process exited (api=$API web=$WEB); stopping container"
kill $API $WEB 2>/dev/null
exit 1
EOF
RUN chmod +x /entrypoint.sh /supervise.sh

CMD ["/entrypoint.sh"]
