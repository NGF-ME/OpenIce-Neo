#!/usr/bin/env bash
# 构建镜像并从头走一遍：没设置 → 不设口令完成设置 → 加上口令 → 聊天 → 删掉重建容器。模型用容器里的假服务，不连外网。
# 用法：bash .github/check-container.sh。会新建并在最后删掉自己的容器和卷。
set -euo pipefail
cd "$(dirname "$0")/.."

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-openice-neo-check}"
# 端口要小于 32768：Linux 会把更大的端口随机分给普通连接和 Docker 的 DNS，偶尔会撞上。
export OPENICE_PORT="${OPENICE_PORT:-22080}" OPENICE_API_PORT="${OPENICE_API_PORT:-22081}"
web="http://127.0.0.1:$OPENICE_PORT" api="http://127.0.0.1:$OPENICE_API_PORT"
work="$(mktemp -d)"
trap 'status=$?; [ $status -eq 0 ] || docker compose logs --no-color; docker compose down --volumes --rmi local; rm -rf "$work"; exit $status' EXIT

fail() { echo "没有通过：$*" >&2; exit 1; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
expect() { [ "$2" = "$3" ] || fail "$1：应为 $2，实际 $3"; echo "通过：$1"; }
inside() { docker compose exec -T openice "$@"; }

docker compose up --detach --build --wait --wait-timeout 120
expect '没设置时设置页能打开' 200 "$(code "$web/setup.html")"
expect '没设置时的状态' setup "$(curl -s "$web/api/setup/status" | sed -E 's/.*"state":"([a-z]+)".*/\1/')"
expect '没设置时不提供聊天接口' 503 "$(code "$web/api/state")"
expect '不是 root' 1000 "$(inside id -u | tr -d '\r')"
for path in tests .git .github README.md data/openice.db secrets/api-key; do
  inside test ! -e "/app/$path" || fail "镜像里有不该有的 $path"
done
echo '通过：镜像里没有测试、Git 记录、数据和密钥'

inside sh -c 'cat > /tmp/fake-model.mjs' < .github/fake-model.mjs
docker compose exec --detach openice node /tmp/fake-model.mjs
cat > "$work/setup.json" <<'JSON'
{
  "service": { "type": "custom", "base_url": "http://127.0.0.1:9100/v1", "model": "fake-model" },
  "persona_name": "测试",
  "timezone": "Asia/Shanghai"
}
JSON
docker compose cp "$work/setup.json" openice:/tmp/setup.json
result="$(inside node scripts/setup.mjs --config /tmp/setup.json --test)" || fail "没有完成设置：$result"
case "$result" in *no_access_password*) echo '通过：不设口令也能完成设置，并提示风险' ;; *) fail "没有提示不设口令的风险：$result" ;; esac

# 等到不带口令访问时返回指定的状态码。
until_code() {
  for _ in $(seq 60); do
    [ "$(code "$web/api/state")" = "$1" ] && return
    sleep 1
  done
  fail "$2"
}
until_code 200 '设置完成后没有进入聊天'
expect '没有口令时拒绝其他网站' 403 "$(code -H 'Origin: https://other.example' "$web/api/state")"
expect '没有口令时拒绝名单外的域名' 403 "$(code -H 'Host: other.example' "$web/api/state")"

export CHECK_TOKEN="check-token-$RANDOM$RANDOM"
echo '{ "access_token_env": "CHECK_TOKEN" }' > "$work/token.json"
docker compose cp "$work/token.json" openice:/tmp/token.json
docker compose exec -T -e CHECK_TOKEN openice node scripts/setup.mjs --config /tmp/token.json
until_code 401 '加上口令以后没有生效'
echo '通过：不带口令拿不到聊天'
expect '带口令可以' 200 "$(code -H "Authorization: Bearer $CHECK_TOKEN" "$web/api/state")"
expect '首页能打开' 200 "$(code "$web/")"
reply="$(curl -s -H "Authorization: Bearer $CHECK_TOKEN" -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"你好"}]}' "$api/v1/chat/completions")"
case "$reply" in *合成回复*) echo '通过：能聊天' ;; *) fail "聊天的返回不对：$reply" ;; esac

started=$SECONDS
docker compose down
[ $((SECONDS - started)) -lt 40 ] || fail '停得太慢'
docker compose up --detach --wait --wait-timeout 120
until_code 401 '重建容器后没有进入聊天'
saved="$(curl -s -H "Authorization: Bearer $CHECK_TOKEN" "$web/api/state")"
case "$saved" in *合成回复*) echo '通过：重建容器后设置和聊天都还在' ;; *) fail '重建容器后聊天不见了' ;; esac

inside rm secrets/access-token
docker compose restart
state=''
for _ in $(seq 60); do
  state="$(curl -s "$web/api/setup/status" | sed -E 's/.*"state":"([a-z]+)".*/\1/')" || true
  [ "$state" = setup ] && break
  sleep 1
done
expect '设过的口令丢了就退回设置页，不开放聊天' 'setup 503' "$state $(code "$web/api/state")"
