#!/usr/bin/env bash
#
# Pilot Link 中继器一键安装脚本（Ubuntu / Debian）
#
#   curl -fsSL https://download.medpilot.cc/pilot/connector/install.sh \
#     | sudo bash -s -- --domain relay.example.com --email you@example.com
#
# 给了 --domain 时，中继器自己申请并加载证书、直接监听 443 对外提供 wss://，
# 不需要另装 nginx；已经有证书就用 --tls-cert / --tls-key 指定。
# 两样都不给时只在本机 127.0.0.1:8789 明文启动，适合前面已有反向代理的机器。
# 中继器只转发端到端加密的密文，不保存会话，也不持有配对密钥。

set -euo pipefail

VERSION="${PILOT_CONNECTOR_VERSION:-0.7.4}"
BASE_URL="${PILOT_CONNECTOR_BASE_URL:-https://download.medpilot.cc/pilot/connector}"
NODE_VERSION="${NODE_VERSION:-22.12.0}"
NODE_MIRROR="${NODE_MIRROR:-https://nodejs.org/dist}"
INSTALL_DIR="${INSTALL_DIR:-/opt/pilot-connector}"
SERVICE_USER="${SERVICE_USER:-pilot}"
PORT="${PORT:-8789}"
BIND="${BIND:-127.0.0.1}"
# 空值 = 自动生成一条不可猜的路径（/c/<32 位十六进制>）。
WS_PATH="${WS_PATH:-}"
# 空值 = 自动生成一条 home:<32 位十六进制> 准入码。
ACCESS_KEYS="${RELAY_ACCESS_KEYS:-}"
ACCESS_STRICT="${RELAY_ACCESS_STRICT:-0}"
# 留空 = 由 capacity.mjs 按本机 CPU / 空闲内存 / fd 上限算出；显式指定只能往下调。
MAX_CONNECTIONS_PER_IP="${MAX_CONNECTIONS_PER_IP:-}"
MAX_ROOMS="${MAX_ROOMS:-}"
# 中继自己的内存硬顶（MiB）。留空 = 空闲内存的 20%，封顶 512；显式设置不会影响同机其它服务。
RELAY_MEMORY_BUDGET_MB="${RELAY_MEMORY_BUDGET_MB:-}"
# 流量闸门：防大文件传输与滥用。留空 = 用 server.mjs 的默认（1 MiB 单帧、64 MiB/分钟
# 每房间、128 MiB/分钟每来源、15 秒握手超时）。显式设 0 = 关闭该维度。
RELAY_MAX_FRAME_BYTES="${RELAY_MAX_FRAME_BYTES:-}"
RELAY_ROOM_MB_PER_MIN="${RELAY_ROOM_MB_PER_MIN:-}"
RELAY_IP_MB_PER_MIN="${RELAY_IP_MB_PER_MIN:-}"
RELAY_AUTH_TIMEOUT_MS="${RELAY_AUTH_TIMEOUT_MS:-}"
RELAY_MAX_MESSAGES_PER_MINUTE="${RELAY_MAX_MESSAGES_PER_MINUTE:-}"
# TURN 临时凭据（WebRTC 远程桌面）。留空 = 不提供 TURN，/turn-credentials 回 404。
# TURN_SHARED_SECRET 是密钥，会写进 unit 文件（与 RELAY_ACCESS_KEYS 同一做法）。
TURN_SHARED_SECRET="${TURN_SHARED_SECRET:-}"
TURN_HOST="${TURN_HOST:-}"
TURN_URLS="${TURN_URLS:-}"
TURN_TTL_SECONDS="${TURN_TTL_SECONDS:-}"
DOMAIN=""
EMAIL=""
# 已有的证书（不经 certbot 申请时用）。给了任意一个就走 TLS 模式。
TLS_CERT_FILE=""
TLS_KEY_FILE=""
TLS_CA_FILE=""
# 是否显式指定过端口 / 监听地址：TLS 模式下没指定就用 443 与 0.0.0.0。
PORT_SET=0
BIND_SET=0

usage() {
  cat <<'EOF'
用法：install.sh [选项]

  --domain <域名>   让中继器自己申 Let's Encrypt 证书并监听 443 提供 wss://（不需要 nginx）
  --email <邮箱>    申请证书使用的邮箱（与 --domain 同时使用）
  --tls-cert <文件> 已有证书链（fullchain.pem），与 --tls-key 同時使用，不再申请证书
  --tls-key <文件>  已有私钥（privkey.pem）
  --tls-ca <文件>   额外证书链（可选）
  --port <端口>     中继器监听端口（默认 8789；配了证书时默认 443）
  --bind <地址>     监听地址（默认 127.0.0.1；配了证书时默认 0.0.0.0）
  --dir <目录>      安装目录（默认 /opt/pilot-connector）
  --version <版本>  中继器版本（默认 0.7.4）
  --path <路径>     WebSocket 路径（默认自动生成 /c/<32 位十六进制>）
  --access-key <id:secret>  准入码（默认自动生成 home:<随机值>，可逗号分隔多条）
  --strict          强制要求准入码；不加则只记录不拦截（便于灰度）
  --no-nginx        历史参数，现在默认就不装 nginx，保留仅为了兼容旧命令
  -h, --help        显示帮助

环境变量：
  NODE_VERSION     需要安装的 Node.js 版本（默认 22.12.0）
  NODE_MIRROR      Node.js 下载镜像（默认 https://nodejs.org/dist）
  PILOT_CONNECTOR_BASE_URL  安装包与校验文件所在目录
  RELAY_ACCESS_KEYS / RELAY_ACCESS_STRICT
                   与上面同名命令行参数等价，直接写进 systemd 环境变量
  MAX_ROOMS / MAX_CONNECTIONS_PER_IP / RELAY_MEMORY_BUDGET_MB
                   通道容量。默认按本机资源自动算（见 README「通道容量」），
                   显式只能往下调；满载时按最久未使用（LRU）释放，不按天数断连
  RELAY_MAX_FRAME_BYTES / RELAY_ROOM_MB_PER_MIN / RELAY_IP_MB_PER_MIN / RELAY_AUTH_TIMEOUT_MS
  RELAY_MAX_MESSAGES_PER_MINUTE
                   流量闸门。默认 1 MiB 单帧、每房间 64 MiB/分钟、每来源 128 MiB/分钟、
                   15 秒内不握手就断、每连接 900 帧/分钟；设 0 关闭对应维度（见 README「流量闸门」）
  TURN_SHARED_SECRET / TURN_HOST / TURN_URLS / TURN_TTL_SECONDS
                   TURN 临时凭据（WebRTC 远程桌面）。TURN_SHARED_SECRET 留空就不提供；
                   配了它之后 GET /turn-credentials 会发 coturn use-auth-secret 能验的临时账号，
                   TURN_HOST 用来拼默认的 stun:/turn: 地址
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain)
      DOMAIN="${2:-}"
      shift 2
      ;;
    --email)
      EMAIL="${2:-}"
      shift 2
      ;;
    --port)
      PORT="${2:-}"
      PORT_SET=1
      shift 2
      ;;
    --bind)
      BIND="${2:-}"
      BIND_SET=1
      shift 2
      ;;
    --tls-cert)
      TLS_CERT_FILE="${2:-}"
      shift 2
      ;;
    --tls-key)
      TLS_KEY_FILE="${2:-}"
      shift 2
      ;;
    --tls-ca)
      TLS_CA_FILE="${2:-}"
      shift 2
      ;;
    --dir)
      INSTALL_DIR="${2:-}"
      shift 2
      ;;
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --path)
      WS_PATH="${2:-}"
      shift 2
      ;;
    --access-key)
      ACCESS_KEYS="${2:-}"
      shift 2
      ;;
    --strict)
      ACCESS_STRICT=1
      shift
      ;;
    --no-nginx)
      # 历史参数：现在默认就不装 nginx（中继器自己终结 TLS），保留只为旧命令不报错。
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数：$1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "请使用 root 运行（例如 sudo bash install.sh）。" >&2
  exit 1
fi

if [ -n "$DOMAIN" ] && [ -z "$EMAIL" ]; then
  echo "--domain 需要同时提供 --email，用于申请 HTTPS 证书。" >&2
  exit 1
fi

if [ -n "$DOMAIN" ] && ! printf '%s' "$DOMAIN" | grep -Eq '^[A-Za-z0-9.-]+$'; then
  echo "域名格式不正确：$DOMAIN" >&2
  exit 1
fi
if [ -n "$EMAIL" ] && ! printf '%s' "$EMAIL" | grep -Eq '^[^[:space:]@]+@[^[:space:]@]+$'; then
  echo "邮箱格式不正确：$EMAIL" >&2
  exit 1
fi
case "$PORT" in
  ''|*[!0-9]*)
    echo "端口必须是数字：$PORT" >&2
    exit 1
    ;;
esac
if ! printf '%s' "$BIND" | grep -Eq '^[A-Za-z0-9.:-]+$'; then
  echo "监听地址格式不正确：$BIND" >&2
  exit 1
fi

# ---- TLS：给了 --domain 或已有证书，就由中继器自己终结 HTTPS ----
if [ -n "$DOMAIN" ] && { [ -n "$TLS_CERT_FILE" ] || [ -n "$TLS_KEY_FILE" ]; }; then
  echo "--domain 与 --tls-cert / --tls-key 只能选一种：要么让脚本申请证书，要么用已有证书。" >&2
  exit 1
fi
if [ -n "$TLS_CERT_FILE" ] && [ -z "$TLS_KEY_FILE" ]; then
  echo "--tls-cert 需要同时给 --tls-key。" >&2
  exit 1
fi
if [ -n "$TLS_KEY_FILE" ] && [ -z "$TLS_CERT_FILE" ]; then
  echo "--tls-key 需要同时给 --tls-cert。" >&2
  exit 1
fi
if [ -n "$TLS_CERT_FILE" ] && [ ! -r "$TLS_CERT_FILE" ]; then
  echo "读不到证书文件：$TLS_CERT_FILE" >&2
  exit 1
fi
if [ -n "$TLS_KEY_FILE" ] && [ ! -r "$TLS_KEY_FILE" ]; then
  echo "读不到私钥文件：$TLS_KEY_FILE" >&2
  exit 1
fi
# 自己终结 TLS 时中继器就是对外那个进程：没指定端口/地址就用 443 与 0.0.0.0。
if [ -n "$DOMAIN" ] || [ -n "$TLS_CERT_FILE" ]; then
  if [ "$PORT_SET" -eq 0 ]; then PORT=443; fi
  if [ "$BIND_SET" -eq 0 ]; then BIND=0.0.0.0; fi
fi
case "$WS_PATH" in
  /*) ;;
  *)
    echo "WebSocket 路径必须以 / 开头：$WS_PATH" >&2
    exit 1
    ;;
esac

if [ -z "$WS_PATH" ]; then
  WS_PATH="/c/$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi
if [ -z "$ACCESS_KEYS" ]; then
  ACCESS_KEYS="home:$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi
case "$ACCESS_STRICT" in
  0|1) ;;
  *)
    echo "RELAY_ACCESS_STRICT 只能是 0 或 1：$ACCESS_STRICT" >&2
    exit 1
    ;;
esac
if ! printf '%s' "$ACCESS_KEYS" | grep -Eq '^[A-Za-z0-9_-]+:[A-Za-z0-9_-]{16,128}(,[A-Za-z0-9_-]+:[A-Za-z0-9_-]{16,128})*$'; then
  echo "准入码格式不正确，应为 id:secret（secret 至少 16 个字符），多条用逗号分隔：$ACCESS_KEYS" >&2
  exit 1
fi

case "$(uname -s)" in
  Linux) ;;
  *)
    echo "当前脚本只支持 Linux；Windows 请下载 Windows 包并运行 install.ps1。" >&2
    exit 1
    ;;
esac

need_command() {
  command -v "$1" >/dev/null 2>&1
}

if ! need_command curl; then
  if need_command apt-get; then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y curl ca-certificates
  else
    echo "缺少 curl，请先安装后重试。" >&2
    exit 1
  fi
fi

node_ok() {
  need_command node || return 1
  node -e '
    const [major, minor] = process.versions.node.split(".").map(Number)
    process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1)
  ' >/dev/null 2>&1
}

install_node() {
  echo "→ 安装 Node.js v${NODE_VERSION}…"
  case "$(uname -m)" in
    x86_64|amd64) node_arch="x64" ;;
    aarch64|arm64) node_arch="arm64" ;;
    *)
      echo "不支持的 CPU 架构：$(uname -m)；请手动安装 Node.js 22.12+。" >&2
      exit 1
      ;;
  esac
  local package="node-v${NODE_VERSION}-linux-${node_arch}.tar.gz"
  local temp
  temp="$(mktemp -d)"
  curl -fsSL "${NODE_MIRROR}/v${NODE_VERSION}/${package}" -o "${temp}/${package}"
  tar -xzf "${temp}/${package}" -C /usr/local --strip-components=1
  rm -rf "${temp}"
  hash -r
}

if ! node_ok; then
  install_node
fi

if ! need_command systemctl; then
  echo "当前系统没有 systemd，请手动运行 node ${INSTALL_DIR}/server.mjs。" >&2
  exit 1
fi

echo "→ 下载 Pilot Connector v${VERSION}…"
TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TEMP_DIR}"' EXIT
PACKAGE="pilot-connector-${VERSION}-linux.tar.gz"
curl -fsSL "${BASE_URL}/${PACKAGE}" -o "${TEMP_DIR}/${PACKAGE}"
curl -fsSL "${BASE_URL}/${PACKAGE}.sha256" -o "${TEMP_DIR}/${PACKAGE}.sha256"

echo "→ 校验 SHA-256…"
(
  cd "${TEMP_DIR}"
  sha256sum -c "${PACKAGE}.sha256"
)

if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --home "${INSTALL_DIR}" --shell /usr/sbin/nologin "${SERVICE_USER}"
fi

echo "→ 安装到 ${INSTALL_DIR}…"
rm -rf "${INSTALL_DIR}"
install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${INSTALL_DIR}"
tar -xzf "${TEMP_DIR}/${PACKAGE}" -C "${INSTALL_DIR}" --strip-components=1
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}"

# ---- 证书：中继器自己终结 TLS，不再装 nginx ----
if [ -n "${DOMAIN}" ]; then
  echo "→ 申请 Let's Encrypt 证书：${DOMAIN}"
  if ! need_command certbot; then
    if need_command apt-get; then
      apt-get update
      DEBIAN_FRONTEND=noninteractive apt-get install -y certbot
    else
      echo "请手动安装 certbot，或用 --tls-cert / --tls-key 指定已有证书。" >&2
      exit 1
    fi
  fi
  # --standalone：certbot 自己临时占 80 端口做 HTTP-01 验证，不装也不改本机已有站点。
  if ! certbot certonly --standalone --non-interactive --agree-tos -m "${EMAIL}" \
    -d "${DOMAIN}" --cert-name "${DOMAIN}" --keep-until-expiring; then
    echo "证书申请失败：确认 ${DOMAIN} 已解析到本机、80 端口空闲（被占用时用 --tls-cert / --tls-key 指定已有证书）。" >&2
    exit 1
  fi
  LE_DIR="/etc/letsencrypt/live/${DOMAIN}"
  # 中继器以 ${SERVICE_USER} 运行，读不到 /etc/letsencrypt 里 600 的私钥，拷一份到安装目录。
  install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 700 "${INSTALL_DIR}/tls"
  install -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 600 "${LE_DIR}/fullchain.pem" "${INSTALL_DIR}/tls/fullchain.pem"
  install -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 600 "${LE_DIR}/privkey.pem" "${INSTALL_DIR}/tls/privkey.pem"
  TLS_CERT_FILE="${INSTALL_DIR}/tls/fullchain.pem"
  TLS_KEY_FILE="${INSTALL_DIR}/tls/privkey.pem"
  # 续期：certbot.timer 自动续期后跑这个钩子，把新证书盖进安装目录并让中继器热加载（SIGHUP）。
  install -d /etc/letsencrypt/renewal-hooks/deploy
  cat >/etc/letsencrypt/renewal-hooks/deploy/pilot-connector.sh <<EOF
#!/usr/bin/env bash
# certbot 续期后同步证书并让中继器热加载，已建立的连接不断开。
set -euo pipefail
install -o ${SERVICE_USER} -g ${SERVICE_USER} -m 600 ${LE_DIR}/fullchain.pem ${INSTALL_DIR}/tls/fullchain.pem
install -o ${SERVICE_USER} -g ${SERVICE_USER} -m 600 ${LE_DIR}/privkey.pem ${INSTALL_DIR}/tls/privkey.pem
systemctl reload-or-restart pilot-connector
EOF
  chmod 755 /etc/letsencrypt/renewal-hooks/deploy/pilot-connector.sh
fi

NODE_BIN="$(command -v node)"
# 只有运维显式给了值才写进 unit：空值交给 capacity.mjs 按本机资源算。
CAPACITY_ENV=""
for pair in "MAX_ROOMS=${MAX_ROOMS}" "MAX_CONNECTIONS_PER_IP=${MAX_CONNECTIONS_PER_IP}" \
  "RELAY_MEMORY_BUDGET_MB=${RELAY_MEMORY_BUDGET_MB}"; do
  [ -n "${pair#*=}" ] && CAPACITY_ENV="${CAPACITY_ENV}Environment=${pair}"$'\n'
done
# 满载策略固定为 LRU，没有天数阀值，unit 里不再写 RELAY_STALE_DAYS。
# 流量闸门同理：只有显式值才写进 unit，否则由 server.mjs 用默认值并在启动日志打印。
POLICY_ENV=""
for pair in "RELAY_MAX_FRAME_BYTES=${RELAY_MAX_FRAME_BYTES}" \
  "RELAY_ROOM_MB_PER_MIN=${RELAY_ROOM_MB_PER_MIN}" \
  "RELAY_IP_MB_PER_MIN=${RELAY_IP_MB_PER_MIN}" \
  "RELAY_AUTH_TIMEOUT_MS=${RELAY_AUTH_TIMEOUT_MS}" \
  "RELAY_MAX_MESSAGES_PER_MINUTE=${RELAY_MAX_MESSAGES_PER_MINUTE}"; do
  [ -n "${pair#*=}" ] && POLICY_ENV="${POLICY_ENV}Environment=${pair}"$'\n'
done
# TURN 临时凭据同理：没给密钥就不写，端点自然回 404。
TURN_ENV=""
for pair in "TURN_SHARED_SECRET=${TURN_SHARED_SECRET}" "TURN_HOST=${TURN_HOST}" \
  "TURN_URLS=${TURN_URLS}" "TURN_TTL_SECONDS=${TURN_TTL_SECONDS}"; do
  [ -n "${pair#*=}" ] && TURN_ENV="${TURN_ENV}Environment=${pair}"$'\n'
done
# 证书同理：没走 TLS 就不写，中继器自然回到明文监听。
TLS_ENV=""
for pair in "TLS_CERT_FILE=${TLS_CERT_FILE}" "TLS_KEY_FILE=${TLS_KEY_FILE}" \
  "TLS_CA_FILE=${TLS_CA_FILE}"; do
  [ -n "${pair#*=}" ] && TLS_ENV="${TLS_ENV}Environment=${pair}"$'\n'
done
cat >/etc/systemd/system/pilot-connector.service <<EOF
[Unit]
Description=Pilot Link cloud connector
Documentation=https://pilot.medpilot.cc/
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}
# 内网穿透的授权记录要能落盘：安装目录是 ReadOnlyPaths，状态文件改放 systemd 状态目录。
StateDirectory=pilot-connector
Environment=TUNNEL_STATE_FILE=/var/lib/pilot-connector/tunnel-state.json
Environment=NODE_ENV=production
Environment=PORT=${PORT}
Environment=BIND=${BIND}
Environment=WS_PATH=${WS_PATH}
Environment=RELAY_ACCESS_KEYS=${ACCESS_KEYS}
Environment=RELAY_ACCESS_STRICT=${ACCESS_STRICT}
${CAPACITY_ENV}
${POLICY_ENV}${TURN_ENV}${TLS_ENV}ExecStart=${NODE_BIN} ${INSTALL_DIR}/server.mjs
# 续期钩子拷完新证书发 SIGHUP，中继器热替换证书，不断已有连接。
ExecReload=/bin/kill -HUP \$MAINPID
# 443 是特权端口，服务以 ${SERVICE_USER} 运行，靠这两个 capability 才能绑定。
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
Restart=always
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=${INSTALL_DIR}
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
LockPersonality=true
# 每进程的 fd 上限，只影响中继自己，不会分走 nginx / 站点 / SSH 的额度。
# 默认值只有 1024，会把容量压到 170 条通道；这里显式放开，容量仍由内存与 CPU 兜住。
LimitNOFILE=65535
# 最后一道闸门：容量预算（RELAY_MEMORY_BUDGET_MB）算的是自管理房间内存，
# 万一有泄漏，cgroup 先杀死中继自己，不会把同机的 nginx / 站点拖进 OOM。
MemoryHigh=256M
MemoryMax=384M

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now pilot-connector

# 健康检查跟着启动方式走：明文用 http，自己终结 TLS 就用 https。
health_check() {
  if [ -z "${TLS_CERT_FILE}" ]; then
    curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1
  elif [ -n "${DOMAIN}" ]; then
    # 证书是给域名申请的，用 --resolve 把域名指到本机，不需要 --insecure。
    curl -fsS --resolve "${DOMAIN}:${PORT}:127.0.0.1" "https://${DOMAIN}:${PORT}/healthz" >/dev/null 2>&1
  else
    curl -fsSk "https://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1
  fi
}

echo "→ 等待健康检查…"
healthy=0
for _ in $(seq 1 30); do
  if health_check; then
    healthy=1
    break
  fi
  sleep 0.5
done

if [ "${healthy}" -ne 1 ]; then
  echo "中继器没有通过健康检查。查看日志：journalctl -u pilot-connector -n 80 --no-pager" >&2
  exit 1
fi

if [ -n "${TLS_CERT_FILE}" ]; then
  # 自己终结 TLS：没有 nginx，也没有第二个端口，连接串直接用 443 的 wss://。
  URL_HOST="${DOMAIN:-你的域名}"
  URL_PORT=""
  if [ "${PORT}" != "443" ]; then URL_PORT=":${PORT}"; fi
  echo ""
  echo "✓ 中继器已就绪：wss://${URL_HOST}${URL_PORT}${WS_PATH}#k=${ACCESS_KEYS}"
  if [ "${ACCESS_STRICT}" -eq 1 ]; then
    echo "  准入码已强制生效（RELAY_ACCESS_STRICT=1）。把上面整条连接串粘到 Pilot 的「手机连接 → 自建中继器 → 中继地址」。"
  else
    echo "  准入码目前只记录不拦截（RELAY_ACCESS_STRICT=0）。把上面整条连接串粘到 Pilot 的中继地址，"
    echo "  确认各端都能连上后，把 /etc/systemd/system/pilot-connector.service 里的 RELAY_ACCESS_STRICT 改成 1，"
    echo "  再执行 systemctl daemon-reload && systemctl restart pilot-connector。"
  fi
  echo "  #k= 之后是准入码，不要单独发出去；换密码就改这里的 RELAY_ACCESS_KEYS 并重启。"
  echo "  安全组 / 防火墙需放行 ${PORT}/tcp（三条通道都走这一个端口）；穿透数据端口（TUNNEL_PORT_RANGE）另需单独放行。"
  if [ -n "${DOMAIN}" ]; then
    echo "  证书已交给 certbot 自动续期：续期后钩子会拷新证书并让中继器热加载，不用重启服务。"
  fi
else
  echo ""
  echo "✓ 中继器已启动：http://${BIND}:${PORT}${WS_PATH}"
  echo "  手机连接要求 wss://。中继器自己就能终结 TLS，不用再装 nginx："
  echo "    · 有域名：重跑安装脚本并加 --domain <域名> --email <邮箱>（脚本申请证书并改听 443）；"
  echo "    · 已有证书：加 --tls-cert <fullchain.pem> --tls-key <privkey.pem> 重跑。"
  echo "  把 wss://你的域名${WS_PATH}#k=${ACCESS_KEYS} 填到 Pilot 的中继地址。"
fi

echo "  服务管理：systemctl status pilot-connector / journalctl -u pilot-connector -f"
