# 涂鸦街区 (Doodle District) - 静态站点 + 联机中继服务器
# nginx 提供静态文件，并把 /relay 的 WebSocket 转发给同一容器内的 Node 中继 (server/relay.js)
FROM nginx:1.27-alpine

RUN apk add --no-cache nodejs

# 站点文件复制到 nginx 默认站点目录；中继服务器单独放，不对外提供源码
COPY . /usr/share/nginx/html
RUN mkdir -p /srv/relay && mv /usr/share/nginx/html/server/relay.js /srv/relay/relay.js && rm -rf /usr/share/nginx/html/server

# 静态资源缓存策略：vendor 下的是不可变库文件，长缓存；其余短缓存
RUN printf 'map $http_upgrade $connection_upgrade {\n\
    default upgrade;\n\
    "" close;\n\
}\n\
server {\n\
    listen 80;\n\
    server_name _;\n\
    root /usr/share/nginx/html;\n\
    index index.html;\n\
    gzip on;\n\
    gzip_types text/plain text/css application/javascript application/json image/svg+xml;\n\
    location /vendor/ {\n\
        expires 30d;\n\
        add_header Cache-Control "public, immutable";\n\
    }\n\
    location /relay {\n\
        proxy_pass http://127.0.0.1:8920;\n\
        proxy_http_version 1.1;\n\
        proxy_set_header Upgrade $http_upgrade;\n\
        proxy_set_header Connection $connection_upgrade;\n\
        proxy_set_header Host $host;\n\
        proxy_read_timeout 120s;\n\
        proxy_send_timeout 120s;\n\
        proxy_buffering off;\n\
    }\n\
    location / {\n\
        try_files $uri $uri/ /index.html;\n\
    }\n\
}\n' > /etc/nginx/conf.d/default.conf

# 中继在后台运行，退出后自动重启；nginx 在前台
RUN printf '#!/bin/sh\n\
(while true; do node /srv/relay/relay.js; echo "relay exited, restarting" >&2; sleep 1; done) &\n\
exec nginx -g "daemon off;"\n' > /docker-entrypoint-relay.sh && chmod +x /docker-entrypoint-relay.sh

ENV RELAY_HOST=127.0.0.1 RELAY_PORT=8920 RELAY_MAX_PLAYERS=50
EXPOSE 80
CMD ["/docker-entrypoint-relay.sh"]
