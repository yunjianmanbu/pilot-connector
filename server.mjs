#!/usr/bin/env node
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { planCapacity, describeCapacity } from './capacity.mjs'
import { createTunnelManager } from './tunnel.mjs'
import { loadTls } from './tls.mjs'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import { isIP } from 'node:net'
import { get as httpsGet } from 'node:https'

// 控制台显示版本用：发布包里 package.json 与 server.mjs 同目录，读不到就留空。
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || ''
  } catch {
    return ''
  }
})()

/** 读 /etc/os-release 的 PRETTY_NAME（如「OpenCloudOS 9.2」）；Windows / macOS 读不到就留空。 */
function readOsName() {
  try {
    const text = readFileSync('/etc/os-release', 'utf8')
    const match = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(text)
    return match ? match[1].trim() : ''
  } catch {
    return ''
  }
}

// 中继器自身的系统信息：进程启动后不会变，算一次就够（控制台每次刷新都会带上）。
const HOST_INFO = (() => {
  const cpus = os.cpus()
  return {
    hostname: os.hostname(),
    osName: readOsName(),
    osType: os.type(),
    kernel: os.release(),
    platform: os.platform(),
    arch: os.arch(),
    cpuModel: String(cpus[0]?.model || '').trim(),
    cpuCount: cpus.length,
    totalMemMiB: Math.round(os.totalmem() / 1024 / 1024),
    nodeVersion: process.version,
  }
})()

// 控制台里的「公网 IP」：中继器自己报出它以谁的身份对外，三个来源按可信度排：
//   1. RELAY_PUBLIC_IP 环境变量：运维显式指定（NAT 后地址不确定时用这个）；
//   2. 出网探测：问一个回显本机出口地址的端点，云主机 NAT 后只有它是对的；
//   3. 网卡上的非回环 IPv4：离线时兜底，云主机上通常只拿到内网地址。
// 探测失败不报错、不阻塞启动，控制台照常打开，只是来源标成「网卡地址」。
// RELAY_PUBLIC_IP_PROBE=off 可以彻底关掉出网探测（离线部署、测试）。
const PUBLIC_IP_ENV = String(process.env.RELAY_PUBLIC_IP || '').trim()
const PUBLIC_IP_PROBE_URL = String(process.env.RELAY_PUBLIC_IP_PROBE_URL || '').trim()
// 探测端点按可达性排：国内云主机上 api.ipify.org 往往连不上（远程中继实测超时），
// ip.3322.net / myip.ipip.net / ifconfig.me 能直出 IPv4，ipify 只留作海外兜底。
// 设置 RELAY_PUBLIC_IP_PROBE_URL 后只用指定的那一个。
const PUBLIC_IP_PROBE_URLS = PUBLIC_IP_PROBE_URL
  ? [PUBLIC_IP_PROBE_URL]
  : ['https://ip.3322.net', 'https://myip.ipip.net', 'https://ifconfig.me/ip', 'https://api.ipify.org']
const PUBLIC_IP_PROBE_OFF = /^(off|0|false|no)$/i.test(String(process.env.RELAY_PUBLIC_IP_PROBE || '').trim())
const PUBLIC_IP_PROBE_INTERVAL_MS = 30 * 60 * 1000
const publicIpState = { ip: '', source: '' }

/** 内网 / 回环 / 链路本地 / 运营商 NAT 地址：这些不能当公网 IP 展示。 */
function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

/** 网卡上第一个非回环 IPv4；对公网可达的优先，否则退而取第一个内网地址。 */
function interfaceIpv4() {
  // 容器 / 受限沙箱里 uv_interface_addresses 可能整个失败（远程 OpenCloudOS 上就是
  // 「Unknown system error」），这里只用于展示，取不到就留空，绝不能让启动挂掉。
  let interfaces
  try {
    interfaces = os.networkInterfaces()
  } catch {
    return ''
  }
  const addresses = []
  for (const entries of Object.values(interfaces || {})) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      addresses.push(entry.address)
    }
  }
  return addresses.find((ip) => !isPrivateIpv4(ip)) || addresses[0] || ''
}

function setPublicIp(ip, source) {
  if (!ip || isIP(ip) === 0) return
  publicIpState.ip = ip
  publicIpState.source = source
}

// 从响应正文里取第一个公网 IPv4：各家格式不一（纯 IP、ipip.net 的中文说明），
// 统一抽第一个地址并排掉内网 / 回环，抽不到算这次探测失败。
function ipv4FromText(text) {
  const match = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(String(text || ''))
  if (!match || isIP(match[1]) !== 4 || isPrivateIpv4(match[1])) return ''
  return match[1]
}

/** 问一个端点要出口地址；任何异常、超时、非 200 都回空串，绝不往外抛。 */
function fetchPublicIpCandidate(url, done) {
  let settled = false
  const finish = (value) => {
    if (settled) return
    settled = true
    done(value)
  }
  let request
  try {
    request = httpsGet(url, { timeout: 5000 }, (response) => {
      if (response.statusCode !== 200) {
        response.resume()
        finish('')
        return
      }
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        if (text.length < 200) text += chunk
      })
      response.on('end', () => finish(ipv4FromText(text)))
      response.on('error', () => finish(''))
    })
  } catch {
    finish('')
    return
  }
  request.on('timeout', () => {
    request.destroy()
    finish('')
  })
  request.on('error', () => finish(''))
}

/** 依次问候选端点，拿到第一个公网 IP 就停；全失败就静默结束，等下一轮定时再试。 */
function probePublicIp(index = 0) {
  if (PUBLIC_IP_PROBE_OFF || index >= PUBLIC_IP_PROBE_URLS.length) return
  fetchPublicIpCandidate(PUBLIC_IP_PROBE_URLS[index], (ip) => {
    if (ip) setPublicIp(ip, 'probe')
    else probePublicIp(index + 1)
  })
}

if (PUBLIC_IP_ENV && isIP(PUBLIC_IP_ENV) !== 0) {
  setPublicIp(PUBLIC_IP_ENV, 'env')
} else {
  setPublicIp(interfaceIpv4(), 'interface') // interfaceIpv4 内部已吞掉取网卡失败，不会抛
  probePublicIp()
  const probeTimer = setInterval(probePublicIp, PUBLIC_IP_PROBE_INTERVAL_MS)
  probeTimer.unref?.()
}

/**
 * Pilot cloud connector.
 *
 * A blind WebSocket relay for Pilot Link. The desktop opens an outbound host
 * channel to a room; a phone joins the same room. The relay only forwards
 * opaque frames, keeps no conversation data, and never receives E2E keys.
 *
 * Two independent gates stand in front of that: a secret WebSocket path
 * (`WS_PATH`, unguessable instead of the default `/connector`) and an optional
 * admission code (`RELAY_ACCESS_KEYS` / `RELAY_ACCESS_STRICT`) carried as
 * `access` on relay.hello. The code never reaches the E2E layer, is not a
 * per-room secret, and is checked before any room is created.
 *
 * Protocol (all frames are JSON):
 *   client -> relay.hello   { role: 'host'|'phone', room, key, protocol, access?, device? }
 *     device 可选：{ model, platform, system?, app? }，只用于中继控制台展示设备型号，
 *     旧客户端不带也能连；不带时控制台退回解析 User-Agent（手机 WebView 的机型）。
 *   relay  -> relay.ready   { role, protocol }
 *   phone  -> relay.frame   { data: <opaque frame> }
 *   relay  -> host          { type:'relay.frame', cid, data }
 *   host   -> relay.send    { cid, data }
 *   relay  -> phone         <data verbatim>
 *   host   -> relay.close   { cid, code, reason }
 *   relay  -> host          { type:'relay.peer-open'|'relay.peer-close', cid }
 *   relay  -> client        { type:'relay.error', message, fatal? }
 *
 * 普通 HTTP（不是 WebSocket）：
 *   GET /capacity         这台中继还能开多少条通道（公开）
 *   GET /healthz          运维快照（只在该机上看）
 *   GET /turn-credentials WebRTC 远程桌面用的 TURN 临时账号（配了 TURN_SHARED_SECRET 才有）
 */

// TLS 由中继器自己终结（见 tls.mjs）：配了证书就直接对外提供 https / wss://，
// 不用再在前面放 nginx；没配就仍是明文 http，老部署加了反代的行为不变。
let TLS = null
try {
  TLS = loadTls(process.env)
} catch (error) {
  console.error(`pilot-connector: TLS 配置有误，未启动：${error.message}`)
  process.exit(1)
}
// 自己终结 TLS 时它就是对外的那个进程，所以默认监听所有网卡的 443；
// 明文模式下仍沿用原来的回环地址与 8787，交给反向代理转发。
const PORT = Number(process.env.PORT || (TLS ? 443 : 8787))
const BIND = process.env.BIND || (TLS ? '0.0.0.0' : '127.0.0.1')
const WS_PATH = process.env.WS_PATH || '/connector'
// 一个中继器三条通道，各走各的路径、各算各的账：
//   WS_PATH          手机连接电脑的中继房间（房间通道，限流最紧）
//   DESKTOP_WS_PATH  远程桌面通道：Pilot 与 Pilot 之间的远程控制 / 投屏
//   TUNNEL_WS_PATH   内网穿透通道：内网穿透插件（见 tunnel.mjs）
const DESKTOP_WS_PATH = process.env.DESKTOP_WS_PATH || '/desktop'
const TUNNEL_WS_PATH = process.env.TUNNEL_WS_PATH || '/tunnel'
// 远程桌面通道复用房间协议，但房间标识在内部加前缀、单独一个命名空间：同一台
// 中继器上房间通道与远程桌面通道互不相通，同一个房间号不会两条通道串台。
const DESKTOP_ROOM_PREFIX = 'desk:'

// 通道容量按本机 CPU / 空闲内存 / fd 上限算出（见 capacity.mjs）。环境变量只能
// 往下调：想把上限开得更高，要么换机器，要么给中继单独限内存，不能靠调大数字去
// 挤同机的 nginx、站点与 SSH。
const CAPACITY = planCapacity({
  requestedRooms: process.env.MAX_ROOMS,
  requestedPerIp: process.env.MAX_CONNECTIONS_PER_IP,
  memoryBudgetMiB: process.env.RELAY_MEMORY_BUDGET_MB,
})
const MAX_ROOMS = CAPACITY.maxRooms
// 通道不按时间断：没有「挂着几天就清掉」的定时器，一条连接只要对端还在连就一直留着。
// 只有真的没有空位时才释放，并且挑「最久没有业务往来」的那条（见 evictLeastRecentlyUsedRooms）。
// 心跳只证明 socket 活着，不刷新使用时间：一条挂着很久没转发过一帧的通道算最久未用。
const MAX_PHONES_PER_ROOM = 4
// 单帧上限与桌面端 BRIDGE_MAX_FRAME_BYTES（1 MiB）对齐：手机端文件传输按 128 KiB
// 分片（pilot-link/lib/files.js 的 FILE_CHUNK_SIZE），base64 后约 175 KiB，所以 1 MiB
// 覆盖正常业务，更大的单帧不是这个协议该承担的。ws 层用 maxPayload 兜底，应用层再判
// 一次是为了能给出 4010 与可读原因，而不是让对端看到无声的 1009。环境变量只能往下调。
const MAX_FRAME_BYTES = readNumberEnv(process.env.RELAY_MAX_FRAME_BYTES, 1024 * 1024, {
  min: 16 * 1024,
})
// 每连接每分钟帧数，0 = 关闭这一道（同分钟的字节闸门仍然生效）。
// 默认 900 是按手机端同步消息的节奏定的；远程桌面回落到中继时每帧都是一帧，
// 远高于这个节奏，自建者要跑这类用法需要显式调大。
const MAX_MESSAGES_PER_MINUTE = readNumberEnv(process.env.RELAY_MAX_MESSAGES_PER_MINUTE, 900, {
  allowOff: true,
})
// 远程桌面通道的帧数闸门单独算：一帧屏幕可能是几百 KiB、一秒好几帧，房间通道
// 那套 900 帧/分钟一跑远程桌面就顶到，所以这条通道默认不限帧（0 = 关闭），要限
// 再用环境变量打开。它只服务持有房间密钥的两台自己人的电脑。
const DESKTOP_MAX_MESSAGES_PER_MINUTE = readNumberEnv(
  process.env.RELAY_DESKTOP_MAX_MESSAGES_PER_MINUTE,
  0,
  { allowOff: true }
)
const PENDING_PHONE_MS = 90_000

// ---- 流量闸门：限制大文件传输 ----
// 单帧上限拦不住「把大文件切成一万个小帧」。真正约束大文件传输的是每分钟字节数，
// 房间与来源两个维度同时生效，取先到者：
//   - 每房间 64 MiB/分钟（约 1 MiB/s）：100 MB 文件约 1.6 分钟，传照片/备份够用；
//   - 每来源地址 128 MiB/分钟（约 2 MiB/s）：一间办公室共用一个出口时，恶意一方
//     最多吃 2 MiB/s，打不满服务器带宽，也不会把同机其他服务挤掉。
// 0 = 关闭该维度（自建者自己承担）。
const BANDWIDTH_WINDOW_MS = 60_000
const ROOM_BYTES_PER_WINDOW = readMiBPerWindowEnv(process.env.RELAY_ROOM_MB_PER_MIN, 64)
const IP_BYTES_PER_WINDOW = readMiBPerWindowEnv(process.env.RELAY_IP_MB_PER_MIN, 128)
// 远程桌面通道的字节闸门（每通道 / 每来源），默认 0 = 关闭。房间通道那套
// 64 MiB/分钟是给大文件传输定的；远程桌面是实时画面，默认不拿它去卡。
const DESKTOP_ROOM_BYTES_PER_WINDOW = readMiBPerWindowEnv(process.env.RELAY_DESKTOP_MB_PER_MIN, 0)
const DESKTOP_IP_BYTES_PER_WINDOW = readMiBPerWindowEnv(process.env.RELAY_DESKTOP_IP_MB_PER_MIN, 0)
// host 离线时暂存的控制帧也要有字节上限：32 帧 × 1 MiB 曾是单房间 32 MiB 的内存开口。
const MAX_PENDING_BYTES = 256 * 1024
// 连上却不握手的连接只占 fd：15 秒内没有 relay.hello 就断。nginx 那侧读超时是 3600s，
// 挡不住这种「只连不说」的占位。0 = 关闭。
const AUTH_TIMEOUT_MS = readNumberEnv(process.env.RELAY_AUTH_TIMEOUT_MS, 15_000, { allowOff: true })
// 同一来源在一个窗口里累计 5 次越界就暂停接入 30 分钟：脚本反复调参不该持续打满闸门，
// 误伤的正常用户最多等一个窗口。
const ABUSE_HITS_TO_BAN = 5
const BAN_MS = 30 * 60_000
// A desktop relay socket can drop for a second or two without the desktop
// itself going away. Keep phone sockets alive for a short grace period so a
// transient host reconnect does not show up as "电脑已离线" on every phone.
const HOST_GRACE_CONFIG = Number(process.env.HOST_GRACE_MS)
const HOST_GRACE_MS =
  Number.isFinite(HOST_GRACE_CONFIG) && HOST_GRACE_CONFIG >= 0 ? HOST_GRACE_CONFIG : 30_000
// While the host is away, buffer only control frames (hello / proof /
// pair.join). Business frames are dropped so a request cannot execute after
// the phone has already timed out and shown an error to the user.
const MAX_PENDING_FRAMES = 32
// 控制台展示用的远程桌面通道「在线」保鲜期：被控端靠 timer 发 active:false，
// 这条兜底只防异常退出留下假会话，比被控端的心跳间隔宽得多。
const DESKTOP_PRESENCE_TTL_MS = 120_000
const HEARTBEAT_MS = 25_000
// Mobile links regularly miss a single pong. Terminating on the first miss
// looks like a random disconnect on the phone; tolerate a few in a row.
const HEARTBEAT_MISS_LIMIT = 3
const ROOM_RE = /^(?:[A-Za-z0-9_-]{16,128}|\d{9})$/
// 9 位数字房间专供桌面端「唯一码直连」：手机只持有唯一码（= 房间名），
// 房间密钥由电脑端私有，所以允许 phone 用唯一码本身作 key 免密加入。
const CODE_ROOM_RE = /^\d{9}$/
const KEY_RE = /^[A-Za-z0-9_-]{22,128}$/
const ID_RE = /^[A-Za-z0-9_-]{8,80}$/
// `id:secret`. The id names a device or a household so one code can be revoked
// without touching the others; the secret is the part that matters.
const ACCESS_KEY_RE = /^([A-Za-z0-9_-]{1,32}):([A-Za-z0-9_-]{16,128})$/

// ---- Abuse containment ----
// The connector never reads frame payloads, so an operator's only levers are
// connection accounting and a static blocklist. That is a deliberate limit:
// investigating what a source was transferring would break the blind-relay
// promise for every other user. MAX_CONNECTIONS_PER_IP=0 disables the cap.
// 默认值由 capacity.mjs 按本机资源给出（64..512）：一台电脑加几部手机只需要
// 个位数，给到上百是为了让整间办公室共用出口 IP 时，后连的设备不会把先连的挤掉。
const MAX_CONNECTIONS_PER_IP = CAPACITY.maxPerIp
const IP_CONNECTION_LIMIT = MAX_CONNECTIONS_PER_IP > 0 ? MAX_CONNECTIONS_PER_IP : 0
const BLOCKED_IPS = new Set(
  String(process.env.RELAY_BLOCK_IPS || '')
    .split(',')
    .map((value) => normalizeIp(value.trim()))
    .filter(Boolean)
)
const ipConnections = new Map()
// 每个来源地址当前窗口的字节数与越界次数。键只在有流量时存在，心跳里清理过期项。
const sourceBudget = new Map()
const abuseStats = { bandwidth: 0, banned: 0, authTimeout: 0, pendingDropped: 0 }

// ---- L1 admission ----
// Deliberately weak and deliberately simple: one shared code per device group,
// no accounts, no enrolment. It keeps a leaked URL from turning the relay into
// free bandwidth. It does NOT protect message contents (E2E does) and it does
// not survive someone handing over the full connection string.
const ACCESS_KEYS = new Map()
const ACCESS_STRICT = parseFlag(process.env.RELAY_ACCESS_STRICT)
const accessStats = { anonymous: 0, rejected: 0 }
const ANONYMOUS_LOG_INTERVAL_MS = 60_000
let lastAnonymousLogAt = 0

const rooms = new Map()
// 满载淘汰的累计计数，只出现在 /healthz 与日志里，不保留任何房间标识。
const capacityStats = { evictedRooms: 0, evictedSockets: 0 }

/**
 * 读一个数值型环境变量：未设或非法时回落默认值；allowOff 时显式 0 表示关闭该闸门。
 * 不能直接 `Number(raw) * scale`：未设时 Number(undefined) 是 NaN，乘出来的 0 会被当成
 * 「已关闭」，于是闸门静默变成「任何帧都超限」——这个错误实际发生过。
 */
function readNumberEnv(raw, fallback, { min = 1, allowOff = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return fallback
  if (n === 0) return allowOff ? 0 : fallback
  return Math.max(min, Math.floor(n))
}

/** 以 MiB/分钟读闸门，返回每窗口字节数；0 = 关闭该闸门。 */
function readMiBPerWindowEnv(raw, fallbackMiB) {
  const mib = readNumberEnv(raw, fallbackMiB, { min: 1, allowOff: true })
  return mib === 0 ? 0 : mib * 1024 * 1024
}

function parseFlag(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return text === '1' || text === 'true' || text === 'yes' || text === 'on'
}

for (const entry of String(process.env.RELAY_ACCESS_KEYS || '').split(',')) {
  const text = entry.trim()
  if (!text) continue
  const match = ACCESS_KEY_RE.exec(text)
  if (!match) {
    console.error(
      '[pilot-connector] RELAY_ACCESS_KEYS 里的条目格式不正确，应为 id:secret（secret 至少 16 个字符）：' +
        text.slice(0, 40),
    )
    process.exit(1)
  }
  if (ACCESS_KEYS.has(match[1])) {
    console.error(`[pilot-connector] RELAY_ACCESS_KEYS 里 id 重复：${match[1]}`)
    process.exit(1)
  }
  ACCESS_KEYS.set(match[1], match[2])
}
if (ACCESS_STRICT && ACCESS_KEYS.size === 0) {
  // Strict mode with no codes is an outage, not a policy: refuse to start
  // instead of silently locking every device out.
  console.error('[pilot-connector] RELAY_ACCESS_STRICT 已开启但没有配置 RELAY_ACCESS_KEYS')
  process.exit(1)
}

// TURN 临时凭据（WebRTC 远程桌面用）。算法与 coturn 的 use-auth-secret 一致：
// username = "<过期 unix 秒>:<随机 id>"，credential = base64(HMAC-SHA1(secret, username))。
// TURN_SHARED_SECRET 为空 = 不提供 TURN（老部署行为不变），端点回 404。
// urls 来自 TURN_URLS，或用 TURN_HOST 拼默认的 stun/turn 两条。
const TURN_SHARED_SECRET = String(process.env.TURN_SHARED_SECRET || '').trim()
const TURN_TTL_SECONDS = Math.min(
  3600,
  readNumberEnv(process.env.TURN_TTL_SECONDS, 600, { min: 60 }),
)
const TURN_URLS = (() => {
  const explicit = String(process.env.TURN_URLS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  if (explicit.length > 0) return explicit
  const host = String(process.env.TURN_HOST || '').trim()
  if (!host) return []
  return [`stun:${host}:3478`, `turn:${host}:3478?transport=udp`]
})()
// 每个来源每分钟能领几次：公开端点，不设闸门等于把转发带宽敞开给扫描器。
const TURN_CREDENTIALS_PER_MINUTE = readNumberEnv(process.env.TURN_CREDENTIALS_PER_MINUTE, 20, {
  allowOff: true,
})
const turnCredBuckets = new Map()

/** 记一次领取；超出该来源每分钟配额返回 false。0 = 关闭这一道。 */
function takeTurnCredSlot(ip) {
  if (TURN_CREDENTIALS_PER_MINUTE === 0) return true
  const now = Date.now()
  const bucket = turnCredBuckets.get(ip)
  if (!bucket || now - bucket.since >= 60_000) {
    // 顺手清掉过期桶：来源地址不固定时这张表会长，但只留最近一分钟的。
    if (turnCredBuckets.size > 2000) {
      for (const [key, value] of turnCredBuckets) {
        if (now - value.since >= 60_000) turnCredBuckets.delete(key)
      }
    }
    turnCredBuckets.set(ip, { since: now, count: 1 })
    return true
  }
  if (bucket.count >= TURN_CREDENTIALS_PER_MINUTE) return false
  bucket.count += 1
  return true
}

function normalizeIp(value) {
  const ip = String(value || '')
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

function isLoopback(ip) {
  return ip === '::1' || ip === 'localhost' || ip.startsWith('127.')
}

/**
 * The address the connection is accounted against.
 * Behind nginx / Caddy the socket is always the proxy, so trust the *last*
 * X-Forwarded-For entry (the one the proxy appended) — a client-supplied
 * header cannot move the count onto someone else. Direct (non-loopback)
 * connections are accounted by their own address.
 */
function clientIp(request) {
  const remote = normalizeIp(request.socket?.remoteAddress)
  if (!isLoopback(remote)) return remote
  const forwarded = String(request.headers['x-forwarded-for'] || '')
    .split(',')
    .map((value) => normalizeIp(value.trim()))
    .filter(Boolean)
  return forwarded.length ? forwarded[forwarded.length - 1] : remote
}

function takeIpSlot(ip) {
  const used = ipConnections.get(ip) || 0
  if (IP_CONNECTION_LIMIT && used >= IP_CONNECTION_LIMIT) return false
  ipConnections.set(ip, used + 1)
  return true
}

function releaseIpSlot(ip) {
  if (!ip) return
  const used = (ipConnections.get(ip) || 0) - 1
  if (used > 0) ipConnections.set(ip, used)
  else ipConnections.delete(ip)
}

/** 归还一条已建 WebSocket 的来源槽位，保证只归还一次（淘汰与正常断开都会走到）。 */
function releaseSocketSlot(socket) {
  if (!socket || socket.slotReleased) return
  socket.slotReleased = true
  releaseIpSlot(socket.clientIp)
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left), 'utf8')
  const b = Buffer.from(String(right), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** 取（或滚动）一个来源的当前计费窗口。 */
function sourceWindow(ip, now = Date.now()) {
  let entry = sourceBudget.get(ip)
  if (!entry) {
    entry = { start: now, bytes: 0, hits: 0, bannedUntil: 0 }
    sourceBudget.set(ip, entry)
    return entry
  }
  if (now - entry.start >= BANDWIDTH_WINDOW_MS) {
    entry.start = now
    entry.bytes = 0
    entry.hits = 0
  }
  return entry
}

function isBanned(ip, now = Date.now()) {
  const entry = sourceBudget.get(ip)
  return Boolean(entry && entry.bannedUntil > now)
}

/** /healthz 用：当前被暂停接入的来源个数。 */
function countBannedSources(now = Date.now()) {
  let count = 0
  for (const entry of sourceBudget.values()) {
    if (entry.bannedUntil > now) count += 1
  }
  return count
}

/**
 * 给一帧计费，越界返回 'room' | 'ip'，正常返回 ''。
 * 越界只记一次违规（随后调用方立刻断开这条连接），所以一个连接反复超限会累加
 * hits，而正常用户偶发一次不会；累计到 ABUSE_HITS_TO_BAN 就临时封这个来源。
 */
function chargeBandwidth(socket, room, bytes, now = Date.now()) {
  if (!(bytes > 0)) return ''
  // 远程桌面通道的「最近活动」与累计流量：被控端在远程桌面窗口处理请求期间会声明
  // 这条通道有人在用（relay.channel），控制台据此展示，不影响任何计费判断。
  if (room?.desktop) {
    room.desktop.lastAt = now
    room.desktop.bytes = (room.desktop.bytes || 0) + bytes
  }
  if (room) room.totalBytes = (room.totalBytes || 0) + bytes
  // 两条通道各算各的账：房间通道用 64 MiB / 128 MiB/分钟，远程桌面通道用
  // DESKTOP_* 那组（默认 0 = 关闭）。
  const desktopLane = socket.lane === 'desktop'
  const roomBudget = desktopLane ? DESKTOP_ROOM_BYTES_PER_WINDOW : ROOM_BYTES_PER_WINDOW
  const ipBudget = desktopLane ? DESKTOP_IP_BYTES_PER_WINDOW : IP_BYTES_PER_WINDOW
  let over = ''
  if (roomBudget && room) {
    if (!room.bytesStart || now - room.bytesStart >= BANDWIDTH_WINDOW_MS) {
      room.bytesStart = now
      room.bytesUsed = 0
    }
    room.bytesUsed = (room.bytesUsed || 0) + bytes
    if (room.bytesUsed > roomBudget) over = 'room'
  }
  if (ipBudget && socket.clientIp) {
    const entry = sourceWindow(socket.clientIp, now)
    entry.bytes += bytes
    if (entry.bytes > ipBudget && !over) over = 'ip'
  }
  if (!over) return ''
  abuseStats.bandwidth += 1
  if (!socket.clientIp) return over
  const entry = sourceWindow(socket.clientIp, now)
  entry.hits += 1
  if (entry.hits >= ABUSE_HITS_TO_BAN && entry.bannedUntil <= now) {
    entry.bannedUntil = now + BAN_MS
    abuseStats.banned += 1
    console.warn(
      `[pilot-connector] 来源 ${socket.clientIp} 在一个窗口内 ${entry.hits} 次超出流量上限，` +
        `暂停接入 ${Math.round(BAN_MS / 60_000)} 分钟`
    )
  }
  return over
}

/**
 * Decide whether this socket may take part in the room protocol.
 *
 * With no codes configured the relay behaves exactly like 0.2.2 (open), so a
 * self-hoster who never opts in sees no change. With codes configured but
 * strict off, an anonymous (or wrong-code) socket is still admitted so a
 * rollout cannot lock out devices that have not been updated yet; it is only
 * counted and logged. Strict rejects the handshake with 4009.
 */
function authorize(socket, value) {
  if (ACCESS_KEYS.size === 0) return true
  const text = typeof value === 'string' ? value.trim() : ''
  if (text) {
    const match = ACCESS_KEY_RE.exec(text)
    const expected = match ? ACCESS_KEYS.get(match[1]) : undefined
    if (expected && safeEqual(expected, match[2])) {
      socket.accessId = match[1]
      return true
    }
    accessStats.rejected += 1
    reject(socket, '连接器准入码不正确')
    return false
  }
  if (ACCESS_STRICT) {
    accessStats.rejected += 1
    reject(socket, '连接器要求准入码')
    return false
  }
  accessStats.anonymous += 1
  const now = Date.now()
  if (now - lastAnonymousLogAt >= ANONYMOUS_LOG_INTERVAL_MS) {
    lastAnonymousLogAt = now
    const ip = normalizeIp(socket.clientIp || '') || 'unknown'
    console.warn(
      `[pilot-connector] 收到无准入码的连接（来源 ${ip}），当前 RELAY_ACCESS_STRICT=0 仍放行；` +
        '各端都更新后请把它设为 1。',
    )
  }
  return true
}

function json(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(text)
}

function send(socket, frame) {
  if (socket.readyState !== WebSocket.OPEN) return false
  try {
    socket.send(JSON.stringify(frame))
    return true
  } catch {
    return false
  }
}

function sendRaw(socket, text) {
  if (socket.readyState !== WebSocket.OPEN) return false
  try {
    socket.send(text)
    return true
  } catch {
    return false
  }
}

function closeSocket(socket, code, reason) {
  try {
    socket.close(code, String(reason || '').slice(0, 120))
  } catch {
    try {
      socket.terminate()
    } catch {
      // ignore
    }
  }
}

function reject(socket, message, code = 4009, fatal = true) {
  send(socket, { type: 'relay.error', message: String(message).slice(0, 200), fatal })
  closeSocket(socket, code, message)
}

function createRoom(roomId, key, lane = 'relay') {
  // 满载时才腾位置：释放最久没有业务往来的房间，释放不出来才真的判满。
  if (rooms.size >= MAX_ROOMS) evictLeastRecentlyUsedRooms(rooms.size - MAX_ROOMS + 1)
  if (rooms.size >= MAX_ROOMS) return null
  const now = Date.now()
  const room = {
    id: roomId,
    key,
    // 'relay' = 手机连接电脑的房间通道；'desktop' = 远程桌面通道（/desktop）。
    lane,
    host: null,
    // Identifies one desktop process across relay-socket reconnects. A new
    // value means the desktop restarted, so phones must re-authenticate.
    hostInstance: '',
    hostGraceTimer: null,
    pending: [],
    pendingBytes: 0,
    phones: new Map(),
    createdAt: now,
    // 最后一次业务帧（不是心跳）的时间；满载淘汰只看这个。
    lastActiveAt: now,
  }
  rooms.set(roomId, room)
  return room
}

function clearPending(room) {
  room.pending.length = 0
  room.pendingBytes = 0
}

function clearHostGrace(room) {
  if (room.hostGraceTimer) clearTimeout(room.hostGraceTimer)
  room.hostGraceTimer = null
}

function deleteRoomIfEmpty(room) {
  if (!room.host && room.phones.size === 0 && rooms.get(room.id) === room) {
    clearHostGrace(room)
    clearPending(room)
    rooms.delete(room.id)
  }
}

function touchRoom(room) {
  if (room) room.lastActiveAt = Date.now()
}

const EVICT_MESSAGE = '通道已满，这条连接是最久未使用的，已释放，请重新连接'

/** 关掉一个房间和它两端的 socket。只清本进程内存里的记录，不落盘、不记房间标识。 */
function evictRoom(room, message) {
  if (rooms.get(room.id) !== room) return false
  clearHostGrace(room)
  const text = String(message || EVICT_MESSAGE).slice(0, 120)
  for (const phone of room.phones.values()) {
    clearTimeout(phone.pendingTimer)
    send(phone.socket, { type: 'relay.error', message: text })
    closeSocket(phone.socket, 4006, text)
  }
  room.phones.clear()
  clearPending(room)
  if (room.host) {
    const host = room.host
    room.host = null
    send(host, { type: 'relay.error', message: text })
    closeSocket(host, 4006, text)
  }
  rooms.delete(room.id)
  return true
}

/**
 * 满载时按「最久没有业务往来」腾位置，返回释放了几个房间。
 *
 * 这里没有时间阈值：一条通道挂多久都保留，只在真的没空位时才动它，而且先挑
 * `lastActiveAt` 最早的那条——刚建立、刚转发过帧的排到后面，不会被优先拆掉。
 * 容量上限本身仍由 capacity.mjs 按本机资源算出。
 */
function evictLeastRecentlyUsedRooms(need = 1) {
  const count = Math.min(Math.max(0, Math.trunc(need)), rooms.size)
  if (count === 0) return 0
  const targets = [...rooms.values()]
    .sort((left, right) => (left.lastActiveAt || 0) - (right.lastActiveAt || 0))
    .slice(0, count)
  let evicted = 0
  for (const room of targets) {
    if (evictRoom(room, EVICT_MESSAGE)) evicted += 1
  }
  if (evicted > 0) {
    capacityStats.evictedRooms += evicted
    console.log(
      `pilot-connector has no free room: released ${evicted} least-recently-used channel(s) to admit a new one`
    )
  }
  return evicted
}

/**
 * 单个来源地址满载时，按同样规则释放它名下最久未用的连接，再决定要不要拒绝。
 * 不按时间筛：这个地址开了几年也一样，只要占满上限就先让出最久没用过的那条。
 */
function evictLeastRecentlyUsedSocketsForIp(ip, need = 1) {
  const count = Math.max(1, Math.trunc(need))
  const candidates = []
  for (const socket of wss.clients) {
    if (socket.clientIp !== ip) continue
    candidates.push(socket)
  }
  if (candidates.length === 0) return 0
  candidates.sort(
    (left, right) => (left.lastActiveAt || 0) - (right.lastActiveAt || 0)
  )
  let evicted = 0
  for (const socket of candidates) {
    if (evicted >= count) break
    try {
      socket.terminate()
    } catch {
      // ignore
    }
    // 直接归还槽位：close 事件是异步的，等它就接不住这一条新连接了。
    releaseSocketSlot(socket)
    evicted += 1
  }
  if (evicted > 0) {
    capacityStats.evictedSockets += evicted
    console.log(
      `pilot-connector released ${evicted} least-recently-used socket(s) to admit a new one`
    )
  }
  return evicted
}

function resetPhones(room, message) {
  const text = String(message || '电脑已重新连接，请稍后重试').slice(0, 120)
  for (const phone of room.phones.values()) {
    clearTimeout(phone.pendingTimer)
    send(phone.socket, { type: 'relay.error', message: text })
    closeSocket(phone.socket, 4001, text)
  }
  room.phones.clear()
  clearPending(room)
}

function flushPending(room) {
  if (!room.host) return
  // 先摘掉数组再清计数：clearPending 会把它清空，直接传引用会一帧都发不出去。
  const pending = room.pending
  room.pending = []
  room.pendingBytes = 0
  for (const item of pending) {
    if (!room.phones.has(item.cid)) continue
    send(room.host, { type: 'relay.frame', cid: item.cid, data: item.data })
  }
}

function hostPeerOpen(room, phone) {
  if (!room.host) return
  send(room.host, { type: 'relay.peer-open', cid: phone.cid })
}

function hostPeerClose(room, phone) {
  if (!room.host) return
  send(room.host, { type: 'relay.peer-close', cid: phone.cid })
}

function attachPhone(room, socket) {
  if (room.phones.size >= MAX_PHONES_PER_ROOM) {
    reject(socket, '这个配对已有太多连接，请稍后重试')
    return null
  }
  const phone = {
    cid: randomUUID(),
    socket,
    pendingTimer: null,
  }
  phone.pendingTimer = setTimeout(() => {
    if (!room.host) {
      send(socket, { type: 'relay.error', message: '电脑当前离线，请确认 Pilot 已开启' })
      closeSocket(socket, 4001, 'host offline')
    }
  }, PENDING_PHONE_MS)
  room.phones.set(phone.cid, phone)
  socket.cid = phone.cid
  socket.room = room
  socket.role = 'phone'
  touchRoom(room)
  send(socket, { type: 'relay.ready', role: 'phone', protocol: 1 })
  hostPeerOpen(room, phone)
  return phone
}

function attachHost(room, socket, hostInstance) {
  const previous = room.host
  const sameDesktop = Boolean(hostInstance) && hostInstance === room.hostInstance
  const hadPhones = room.phones.size > 0
  clearHostGrace(room)
  if (previous && previous !== socket) {
    // A reconnecting desktop replaces its old half-dead socket. The old close
    // handler checks room.host before touching room state.
    room.host = socket
    send(previous, { type: 'relay.error', message: '连接器已建立新的主机通道', fatal: true })
    closeSocket(previous, 4001, 'replaced')
  } else {
    room.host = socket
  }
  room.hostInstance = hostInstance
  socket.room = room
  socket.role = 'host'
  touchRoom(room)
  send(socket, { type: 'relay.ready', role: 'host', protocol: 1 })
  if (!hadPhones) return
  if (!sameDesktop) {
    // The desktop process restarted. Phone sockets point at the old process
    // state, so ask them to reconnect and authenticate against the new one.
    resetPhones(room, '电脑已重新连接，请稍后重试')
    return
  }
  flushPending(room)
  for (const phone of room.phones.values()) hostPeerOpen(room, phone)
}

function handleHello(socket, frame) {
  const role = frame.role
  const roomId = frame.room
  const key = frame.key
  if (role !== 'host' && role !== 'phone') {
    reject(socket, '连接器身份不正确')
    return
  }
  if (typeof roomId !== 'string' || !ROOM_RE.test(roomId)) {
    reject(socket, '连接器房间标识不正确')
    return
  }
  if (!authorize(socket, frame.access)) return
  const device = parseDeviceInfo(frame.device)
  if (device) socket.device = device
  const lane = socket.lane === 'desktop' ? 'desktop' : 'relay'
  // 远程桌面通道的房间在内部带前缀，不会与房间通道里同号的房间撞在一起。
  const roomKeyId = lane === 'desktop' ? `${DESKTOP_ROOM_PREFIX}${roomId}` : roomId
  const codeRoom = CODE_ROOM_RE.test(roomId)
  const hostInstance =
    role === 'host' && typeof frame.hostInstance === 'string' && ID_RE.test(frame.hostInstance)
      ? frame.hostInstance
      : ''
  const codePhone = role === 'phone' && codeRoom && key === roomId
  if (!codePhone && (typeof key !== 'string' || !KEY_RE.test(key))) {
    reject(socket, '连接器房间密钥不正确')
    return
  }
  // 唯一码房间的 host 必须带本进程实例标识：中继靠它区分「同一台电脑的
  // relay-socket 重连」（允许替换旧 socket）与「另一个声称是 host 的连接」。
  if (role === 'host' && codeRoom && !hostInstance) {
    reject(socket, '连接器主机标识不正确')
    return
  }
  let room = rooms.get(roomKeyId)
  // 已有电脑在线时，只允许同一桌面实例重连替换。否则任何拿到唯一码的人用
  // 任意密钥发 relay.hello 就能踢掉真正在服务的电脑（对方还会收到 fatal
  // 错误并停止重连），等于凭唯一码把已建立的连接打断。这里 fatal=false，
  // 让被拒的一方自行退避，现有连接不受影响。
  if (room && role === 'host' && codeRoom && room.host && room.hostInstance !== hostInstance) {
    reject(socket, '这个通道已有电脑在连接', 4009, false)
    return
  }
  // 手机先到、电脑后到：空密钥占位房间由持真密钥的 host 认领。
  if (room && role === 'host' && !room.key && typeof key === 'string' && KEY_RE.test(key)) {
    room.key = key
  }
  if (room && !codePhone && room.key !== key) {
    reject(socket, '连接器房间密钥不匹配')
    return
  }
  if (!room) {
    room = createRoom(roomKeyId, codePhone ? '' : key, lane)
    if (!room) {
      // fatal=false：满载是暂时的，客户端应退避后重试，而不是永久停掉中继。
      reject(socket, '连接器繁忙，请稍后重试', 4009, false)
      return
    }
  }
  socket.authed = true
  clearTimeout(socket.authTimer)
  socket.authTimer = null
  if (role === 'host') {
    attachHost(room, socket, hostInstance)
  } else {
    const phone = attachPhone(room, socket)
    if (phone) {
      socket.phone = phone
    }
  }
}

function handlePhoneFrame(socket, frame) {
  const room = socket.room
  if (!room || socket.role !== 'phone') return
  const data = frame.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return
  touchRoom(room)
  if (!room.host) {
    // Keep the phone link alive while the host reconnects. The phone's own
    // app-level ping is answered here; the relay only echoes liveness, never
    // business data.
    if (data.type === 'ping') {
      send(socket, { type: 'pong', t: Date.now() })
      return
    }
    if (data.type === 'hello' || data.type === 'hello.proof' || data.type === 'pair.join') {
      // 控制帧也吃内存：host 离线时暂存的是完整 data，所以除了条数还要卡字节。
      const size = Buffer.byteLength(JSON.stringify(data))
      if (
        room.pending.length < MAX_PENDING_FRAMES &&
        (room.pendingBytes || 0) + size <= MAX_PENDING_BYTES
      ) {
        room.pending.push({ cid: socket.cid, data, at: Date.now() })
        room.pendingBytes = (room.pendingBytes || 0) + size
      } else {
        abuseStats.pendingDropped += 1
      }
    }
    return
  }
  send(room.host, { type: 'relay.frame', cid: socket.cid, data })
}

function handleHostFrame(socket, frame) {
  const room = socket.room
  if (!room || socket.role !== 'host' || room.host !== socket) return
  const cid = frame.cid
  if (typeof cid !== 'string' || !ID_RE.test(cid)) return
  const phone = room.phones.get(cid)
  if (!phone) return
  touchRoom(room)
  if (frame.type === 'relay.send') {
    const data = frame.data
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    let text
    try {
      text = JSON.stringify(data)
    } catch {
      return
    }
    if (Buffer.byteLength(text) > MAX_FRAME_BYTES) return
    sendRaw(phone.socket, text)
    return
  }
  if (frame.type === 'relay.close') {
    const code = Number.isSafeInteger(frame.code) ? Math.min(4999, Math.max(1000, frame.code)) : 1000
    closeSocket(phone.socket, code, frame.reason || 'closed by host')
  }
}

function handleMessage(socket, raw) {
  if (socket.rateStart === undefined || Date.now() - socket.rateStart > 60_000) {
    socket.rateStart = Date.now()
    socket.rateCount = 0
  }
  socket.rateCount += 1
  // 帧数闸门按通道算：房间通道默认 900 帧/分钟，远程桌面通道默认不限（0）。
  const desktopLane = socket.lane === 'desktop'
  const frameLimit = desktopLane ? DESKTOP_MAX_MESSAGES_PER_MINUTE : MAX_MESSAGES_PER_MINUTE
  if (frameLimit > 0 && socket.rateCount > frameLimit) {
    closeSocket(socket, 4008, 'rate limit')
    return
  }
  // 大文件限制的最后一道：单帧在 maxPayload 内，一分钟也能发出上百 MiB。
  const frameBytes = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.length
  const overBudget = chargeBandwidth(socket, socket.room, frameBytes)
  if (overBudget) {
    const budgetBytes =
      overBudget === 'ip'
        ? desktopLane
          ? DESKTOP_IP_BYTES_PER_WINDOW
          : IP_BYTES_PER_WINDOW
        : desktopLane
          ? DESKTOP_ROOM_BYTES_PER_WINDOW
          : ROOM_BYTES_PER_WINDOW
    const budgetMiB = Math.round(budgetBytes / 1024 / 1024)
    reject(
      socket,
      overBudget === 'ip'
        ? `这个网络地址的中继流量已超过每分钟 ${budgetMiB} MiB，请稍后重试或改用局域网直连`
        : `这条通道的中继流量已超过每分钟 ${budgetMiB} MiB，大文件请走局域网直连`,
      4010,
      // fatal=false：限速是按分钟窗口算的，下一分钟就恢复。若标成致命，
      // 桌面端会 stopped=true 再也不重连，用户必须手动重启手机连接才能恢复。
      false
    )
    return
  }
  let frame
  try {
    frame = JSON.parse(raw.toString('utf8'))
  } catch {
    reject(socket, '消息格式不正确')
    return
  }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    reject(socket, '消息格式不正确')
    return
  }
  if (!socket.authed) {
    if (frame.type !== 'relay.hello') {
      reject(socket, '请先完成连接器握手')
      return
    }
    socket.helloAttempts = (socket.helloAttempts || 0) + 1
    if (socket.helloAttempts > 6) {
      reject(socket, '握手次数过多')
      return
    }
    handleHello(socket, frame)
    return
  }
  if (socket.role === 'phone') {
    if (frame.type === 'relay.frame') handlePhoneFrame(socket, frame)
    return
  }
  if (socket.role === 'host') {
    if (frame.type === 'relay.send' || frame.type === 'relay.close') {
      handleHostFrame(socket, frame)
    } else if (frame.type === 'relay.channel') {
      handleHostChannel(socket, frame)
    }
  }
}

/**
 * 被控端声明「远程桌面通道正在使用」。中继不读业务帧内容，这条声明是控制台看到
 * 远程桌面会话的唯一来源；被控端窗口关掉或长时间不做声，声明自然失效。
 */
function handleHostChannel(socket, frame) {
  const room = socket.room
  if (!room || socket.role !== 'host' || room.host !== socket) return
  if (frame.channel !== 'remote-desktop') return
  if (frame.active === true) {
    const previous = room.desktop
    room.desktop = {
      active: true,
      since: previous?.active ? previous.since : Date.now(),
      lastAt: Date.now(),
      bytes: previous?.active ? previous.bytes || 0 : 0,
    }
    touchRoom(room)
  } else {
    room.desktop = null
  }
}

function handleClose(socket) {
  socket.authed = false
  const room = socket.room
  if (!room) return
  if (socket.role === 'host') {
    if (room.host !== socket) return
    room.host = null
    room.desktop = null
    if (room.phones.size === 0) {
      clearPending(room)
      deleteRoomIfEmpty(room)
      return
    }
    clearHostGrace(room)
    room.hostGraceTimer = setTimeout(() => {
      room.hostGraceTimer = null
      if (room.host || rooms.get(room.id) !== room) return
      resetPhones(room, '电脑已离线，稍后会自动重连')
      deleteRoomIfEmpty(room)
    }, HOST_GRACE_MS)
    room.hostGraceTimer.unref?.()
  } else if (socket.role === 'phone') {
    const phone = socket.phone
    if (phone && room.phones.get(phone.cid) === phone) {
      clearTimeout(phone.pendingTimer)
      room.phones.delete(phone.cid)
      hostPeerClose(room, phone)
    }
  }
  deleteRoomIfEmpty(room)
}

// ---- 中继控制台（/console 与 /admin/api/*）----
// 房间标识不外泄：控制台看到的是打码后的 id，操作（断开）靠一次性映射 key。
// 映射只在进程内存里，重启即失效，删掉的房间也会在下一次刷新时从映射里清掉。
const adminRoomKeys = new Map()

function maskRoomId(roomId) {
  const text = String(roomId)
  if (text.length <= 6) return `${text.slice(0, 1)}***`
  return `${text.slice(0, 3)}…${text.slice(-2)}`
}

function adminRoomKeyFor(roomId) {
  for (const [key, id] of adminRoomKeys) {
    if (id === roomId) return key
  }
  const key = randomBytes(6).toString('hex')
  adminRoomKeys.set(key, roomId)
  return key
}

// 设备信息：控制台展示「设备型号」。
// 客户端在 relay.hello 里报 device（可选），没报就从 User-Agent 猜一个；
// 字段只收短字符串并去掉控制字符，避免控制台被注入换行或超长文本撑爆。
function cleanDeviceField(value, max = 60) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function parseDeviceInfo(raw) {
  if (typeof raw === 'string') {
    const model = cleanDeviceField(raw, 80)
    return model ? { model, platform: '', system: '', app: '' } : null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const model = cleanDeviceField(raw.model) || cleanDeviceField(raw.name)
  const platform = cleanDeviceField(raw.platform, 24)
  const system = cleanDeviceField(raw.system, 60)
  const app = cleanDeviceField(raw.app, 48)
  if (!model && !platform && !system && !app) return null
  return { model, platform, system, app }
}

/** 手机 WebView 的 User-Agent 带机型（Android 13; V2241A）或设备代际（iPhone）。 */
function deviceFromUserAgent(userAgent) {
  const text = cleanDeviceField(userAgent, 300)
  if (!text) return null
  const ios = /\((iPhone|iPad|iPod)[^)]*OS\s+([\d_]+)/.exec(text)
  if (ios) {
    return {
      model: ios[1],
      platform: 'ios',
      system: `iOS ${ios[2].replace(/_/g, '.')}`,
      app: '',
    }
  }
  const android = /Android\s+([\d.]+)(?:;\s*([^;)]+))?/i.exec(text)
  if (android) {
    let model = cleanDeviceField(android[2] || '', 40)
    // 新版 Chrome 把机型缩成 "K"，语言代码（zh-CN）也不是机型。
    if (/^(k|wv|mobile|tablet)$/i.test(model) || /^[a-z]{2}-[a-z]{2}$/i.test(model)) model = ''
    return {
      model: model || 'Android 设备',
      platform: 'android',
      system: `Android ${android[1]}`,
      app: '',
    }
  }
  return null
}

/** 这条连接是谁：hello 里报的设备优先，否则退回 User-Agent。 */
function socketDevice(socket) {
  if (socket?.device) return socket.device
  return deviceFromUserAgent(socket?.userAgent)
}

function deviceLabel(device) {
  if (!device) return ''
  return [device.model, device.system, device.app].filter(Boolean).join(' · ').slice(0, 120)
}

// 控制台里一条对端的可读信息：设备型号、来源、什么时候连上、连了多久、多久没有业务帧。
// 只给带 RELAY_ADMIN_TOKEN 的管理接口用，不会出现在 /capacity、/healthz 这类对外接口里。
function adminPeerView(socket, now) {
  if (!socket) return null
  const device = socketDevice(socket)
  return {
    ip: socket.clientIp || '',
    device: deviceLabel(device),
    deviceModel: device?.model || '',
    platform: device?.platform || '',
    system: device?.system || '',
    app: device?.app || '',
    connectedAt: socket.connectedAt || 0,
    connectedMs: Math.max(0, now - (socket.connectedAt || now)),
    idleMs: Math.max(0, now - (socket.lastActiveAt || now)),
  }
}

function adminPhoneViews(room, now) {
  const list = []
  for (const phone of room.phones.values()) {
    const view = adminPeerView(phone.socket, now)
    list.push({
      id: String(phone.cid || '').slice(0, 8),
      ip: view?.ip || '',
      device: view?.device || '',
      deviceModel: view?.deviceModel || '',
      platform: view?.platform || '',
      system: view?.system || '',
      app: view?.app || '',
      connectedAt: view?.connectedAt || 0,
      connectedMs: view?.connectedMs || 0,
      idleMs: view?.idleMs || 0,
    })
  }
  return list
}

/** 当前一分钟窗口里这条通道已经转发了多少 MiB（窗口过期算 0）。 */
function adminWindowMiB(room, now) {
  if (!room.bytesStart || now - room.bytesStart >= BANDWIDTH_WINDOW_MS) return 0
  return Math.round(((room.bytesUsed || 0) / 1024 / 1024) * 100) / 100
}

function adminRelayOverview(now) {
  for (const [key, roomId] of adminRoomKeys) {
    if (!rooms.has(roomId)) adminRoomKeys.delete(key)
  }
  let hosts = 0
  let phones = 0
  let relayRooms = 0
  let bytes = 0
  let windowMiB = 0
  const items = []
  for (const room of rooms.values()) {
    // 远程桌面通道的房间单独一个页签，不往房间通道的计数里掺。
    if (room.lane === 'desktop') continue
    relayRooms += 1
    if (room.host) hosts += 1
    phones += room.phones.size
    const roomBytes = room.totalBytes || 0
    const roomWindow = adminWindowMiB(room, now)
    bytes += roomBytes
    windowMiB += roomWindow
    items.push({
      key: adminRoomKeyFor(room.id),
      id: maskRoomId(room.id),
      // 9 位数字是唯一码房间（手机输码配对），其余是密钥房间（Pilot Link 配对）。
      kind: CODE_ROOM_RE.test(room.id) ? 'code' : 'key',
      host: Boolean(room.host),
      phones: room.phones.size,
      idleMs: Math.max(0, now - (room.lastActiveAt || now)),
      createdAt: room.createdAt || 0,
      ageMs: Math.max(0, now - (room.createdAt || now)),
      bytes: roomBytes,
      windowMiB: roomWindow,
      hostInfo: adminPeerView(room.host, now),
      phoneItems: adminPhoneViews(room, now),
    })
  }
  items.sort((left, right) => left.idleMs - right.idleMs)
  return {
    rooms: relayRooms,
    hosts,
    phones,
    maxRooms: MAX_ROOMS,
    free: Math.max(0, MAX_ROOMS - rooms.size),
    evicted: {
      rooms: capacityStats.evictedRooms,
      sockets: capacityStats.evictedSockets,
    },
    totals: {
      bytes,
      windowMiB: Math.round(windowMiB * 100) / 100,
    },
    policy: {
      roomMiBPerMinute: ROOM_BYTES_PER_WINDOW
        ? Math.round(ROOM_BYTES_PER_WINDOW / 1024 / 1024)
        : 0,
      sourceMiBPerMinute: IP_BYTES_PER_WINDOW
        ? Math.round(IP_BYTES_PER_WINDOW / 1024 / 1024)
        : 0,
      messagesPerMinute: MAX_MESSAGES_PER_MINUTE,
    },
    items,
  }
}

function adminDesktopOverview(now) {
  const items = []
  // 控制端连着但被控端不在线的房间数：那是控制端在等被控端上线（90 秒后中继会把它踢掉），
  // 不是一场远程桌面会话，单独计数，不混进会话列表。
  let waiting = 0
  for (const room of rooms.values()) {
    // 远程桌面通道（/desktop）：被控端（host）在线、控制端（phones）连着才算一场会话。
    // 被控端在每个房间都有一条双生桌面房间，光有 host 不算会话，否则控制台会把
    // 每一台在线的电脑都当成正在被远程控制；只有控制端也不算，控制端会持续重连，
    // 把待连的请求列出来会让同一台电脑显示成好几台设备。
    if (room.lane === 'desktop') {
      if (room.phones.size === 0) continue
      if (!room.host) {
        waiting += room.phones.size
        continue
      }
      items.push({
        key: adminRoomKeyFor(room.id),
        id: maskRoomId(room.id.slice(DESKTOP_ROOM_PREFIX.length)),
        host: Boolean(room.host),
        controllers: room.phones.size,
        createdAt: room.createdAt || 0,
        sinceMs: Math.max(0, now - room.createdAt),
        idleMs: Math.max(0, now - (room.lastActiveAt || now)),
        bytes: room.totalBytes || 0,
        hostInfo: adminPeerView(room.host, now),
        controllerItems: adminPhoneViews(room, now),
      })
      continue
    }
    // 旧版被控端（连在房间通道上）：靠 relay.channel 声明「远程桌面在用」。
    const desktop = room.desktop
    if (!desktop?.active) continue
    // 声明有保鲜期：被控端异常退出没来得及发 active:false 时不会永远挂着一个假会话。
    if (now - (desktop.lastAt || now) > DESKTOP_PRESENCE_TTL_MS) continue
    items.push({
      key: adminRoomKeyFor(room.id),
      id: maskRoomId(room.id),
      createdAt: desktop.since || 0,
      sinceMs: Math.max(0, now - desktop.since),
      idleMs: Math.max(0, now - (desktop.lastAt || now)),
      bytes: desktop.bytes || 0,
    })
  }
  items.sort((left, right) => left.sinceMs - right.idleMs)
  return { active: items.length, waiting, items }
}

/** 中继器进程本身的状态：版本、运行时长、内存、连接数、策略上限。只走管理接口。 */
function adminServerOverview(now) {
  const memory = process.memoryUsage()
  const startedAt = Math.round(now - process.uptime() * 1000)
  return {
    version: VERSION,
    startedAt,
    uptimeMs: Math.max(0, now - startedAt),
    // 中继器自己报出对外的公网 IP 与它所在整台机器的信息：控制台「中继器进程」区靠
    // 这两项回答「这台中继在哪、什么版本、跑了多久、什么系统」。
    publicIp: publicIpState.ip,
    publicIpSource: publicIpState.source,
    host: { ...HOST_INFO, loadavg: os.loadavg().map((value) => Math.round(value * 100) / 100) },
    rssMiB: Math.round(memory.rss / 1024 / 1024),
    heapUsedMiB: Math.round(memory.heapUsed / 1024 / 1024),
    memoryBudgetMiB: CAPACITY.memoryBudgetMiB,
    connections: wss.clients.size,
    sources: ipConnections.size,
    blockedSources: countBannedSources(now),
    tls: Boolean(TLS),
    turn: { configured: Boolean(TURN_SHARED_SECRET), urls: TURN_URLS.length },
    access: {
      strict: ACCESS_STRICT,
      codes: ACCESS_KEYS.size,
      anonymous: accessStats.anonymous,
      rejected: accessStats.rejected,
    },
    abuse: { ...abuseStats },
    limits: {
      maxRooms: MAX_ROOMS,
      maxPhonesPerRoom: MAX_PHONES_PER_ROOM,
      maxConnectionsPerIp: IP_CONNECTION_LIMIT,
      maxFrameBytes: MAX_FRAME_BYTES,
      maxMessagesPerMinute: MAX_MESSAGES_PER_MINUTE,
      roomMiBPerMinute: ROOM_BYTES_PER_WINDOW
        ? Math.round(ROOM_BYTES_PER_WINDOW / 1024 / 1024)
        : 0,
      sourceMiBPerMinute: IP_BYTES_PER_WINDOW
        ? Math.round(IP_BYTES_PER_WINDOW / 1024 / 1024)
        : 0,
    },
  }
}

function adminKickRoom(key) {
  const roomId = adminRoomKeys.get(key)
  if (!roomId) return false
  adminRoomKeys.delete(key)
  const room = rooms.get(roomId)
  if (!room) return false
  return evictRoom(room, '管理员在中继器控制台断开了这条通道')
}

const tunnel = createTunnelManager({
  env: process.env,
  authorize,
  relayOverview: adminRelayOverview,
  desktopOverview: adminDesktopOverview,
  serverOverview: adminServerOverview,
  kickRoom: adminKickRoom,
})

const handleRequest = (request, response) => {
  let pathname = '/'
  try {
    pathname = new URL(request.url || '/', 'http://pilot.local').pathname
  } catch {
    response.writeHead(400)
    response.end()
    return
  }
  // 公开的容量快照：只回答「这台中继还能开多少条通道」。客户端（桌面端的中继
  // 选择、官网状态页）用它显示空闲位数，所以默认不鉴权、允许跨域。
  // RSS、abuse、access 这些运营数据留在 /healthz，只给运维在那台机器上看——
  // 把它们一起公开，等于把「谁在被封、几点有人在配对」交给任何扫描器。
  if (request.method === 'GET' && pathname === '/capacity') {
    const text = JSON.stringify({
      ok: true,
      app: 'pilot-connector',
      rooms: rooms.size,
      maxRooms: MAX_ROOMS,
      free: Math.max(0, MAX_ROOMS - rooms.size),
      updatedAt: new Date().toISOString(),
    })
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
    })
    response.end(text)
    return
  }

  // WebRTC 远程桌面的 TURN 临时账号。客户端拿着它去连 coturn，媒体就能在对称 NAT 下
  // 转发；过期时间由 coturn 按 username 里的时间戳校验，这里不存任何账号。
  // 与 /capacity 一样公开、允许跨域（网页端也要能取），但不带任何运营数据。
  if (request.method === 'GET' && pathname === '/turn-credentials') {
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
    }
    const refuse = (status, message) => {
      const body = JSON.stringify({ ok: false, app: 'pilot-connector', error: message })
      response.writeHead(status, { ...headers, 'Content-Length': Buffer.byteLength(body) })
      response.end(body)
    }
    if (!TURN_SHARED_SECRET) {
      refuse(404, '这台中继没有配置 TURN')
      return
    }
    if (TURN_URLS.length === 0) {
      refuse(503, '这台中继配置了 TURN 密钥，但没有 TURN_URLS 或 TURN_HOST')
      return
    }
    if (!takeTurnCredSlot(clientIp(request))) {
      refuse(429, '领取 TURN 账号太频繁，请稍后再试')
      return
    }
    const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS}:${randomBytes(6).toString('hex')}`
    const credential = createHmac('sha1', TURN_SHARED_SECRET).update(username).digest('base64')
    const body = JSON.stringify({
      ok: true,
      app: 'pilot-connector',
      urls: TURN_URLS,
      username,
      credential,
      ttl: TURN_TTL_SECONDS,
    })
    response.writeHead(200, { ...headers, 'Content-Length': Buffer.byteLength(body) })
    response.end(body)
    return
  }

  if (request.method === 'GET' && pathname === '/healthz') {
    let hosts = 0
    let phones = 0
    let oldestIdleMs = 0
    const now = Date.now()
    for (const room of rooms.values()) {
      if (room.host) hosts += 1
      phones += room.phones.size
      const idle = now - room.lastActiveAt
      if (idle > oldestIdleMs) oldestIdleMs = idle
    }
    json(response, 200, {
      ok: true,
      app: 'pilot-connector',
      rooms: rooms.size,
      hosts,
      phones,
      sources: ipConnections.size,
      blockedSources: BLOCKED_IPS.size,
      capacity: {
        maxRooms: MAX_ROOMS,
        maxPerIp: IP_CONNECTION_LIMIT,
        // 满载策略只有一种：按最久未使用释放，没有时间阈值。
        evictPolicy: 'lru',
        memoryBudgetMiB: CAPACITY.memoryBudgetMiB,
        fdBudget: CAPACITY.fdBudget,
        oldestIdleMs,
        clamped: CAPACITY.clamped,
        // 运维核对「开了多少通道、吃了多少内存」靠这两个数，不用登机器看 ps。
        perRoomBytes: CAPACITY.perRoomBytes,
        rssMiB: Math.round(process.memoryUsage().rss / 1024 / 1024),
        heapUsedMiB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      },
      evicted: {
        rooms: capacityStats.evictedRooms,
        sockets: capacityStats.evictedSockets,
      },
      tunnels: tunnel.summary(),
      policy: {
        maxFrameBytes: MAX_FRAME_BYTES,
        roomMiBPerMinute: ROOM_BYTES_PER_WINDOW ? Math.round(ROOM_BYTES_PER_WINDOW / 1024 / 1024) : 0,
        sourceMiBPerMinute: IP_BYTES_PER_WINDOW
          ? Math.round(IP_BYTES_PER_WINDOW / 1024 / 1024)
          : 0,
        messagesPerMinute: MAX_MESSAGES_PER_MINUTE,
        pendingBytes: MAX_PENDING_BYTES,
        authTimeoutMs: AUTH_TIMEOUT_MS,
      },
      abuse: {
        ...abuseStats,
        bannedSources: countBannedSources(),
      },
      access: {
        strict: ACCESS_STRICT,
        codes: ACCESS_KEYS.size,
        anonymous: accessStats.anonymous,
        rejected: accessStats.rejected,
      },
    })
    return
  }
  // 中继器控制台：页面本身是静态 HTML，不含任何数据；数据接口要管理令牌。
  if (request.method === 'GET' && (pathname === '/console' || pathname === '/console/')) {
    const html = tunnel.consolePage()
    if (!html) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('console.html is missing next to server.mjs')
      return
    }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    response.end(html)
    return
  }
  if (pathname.startsWith('/admin/api/')) {
    void tunnel.handleAdmin(request, response, pathname)
    return
  }

  response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
  response.end('Not found')
}

// 同一个请求处理函数，配了证书走 https，没配走 http；WebSocket 升级两种都支持。
const server = TLS ? createHttpsServer(TLS.options, handleRequest) : createHttpServer(handleRequest)

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_FRAME_BYTES,
  perMessageDeflate: false,
  clientTracking: true,
})

// 内网穿透通道的 WebSocket：只走自己的 TUNNEL_WS_PATH（默认 /tunnel），
// 不再挂在房间通道 WS_PATH 上，也不保留 `WS_PATH?role=tunnel` 的旧入口。
const tunnelWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: tunnel.maxPayload,
  clientTracking: false,
})

server.on('upgrade', (request, socket, head) => {
  let pathname = ''
  let role = ''
  try {
    const url = new URL(request.url || '/', 'http://pilot.local')
    pathname = url.pathname
    role = url.searchParams.get('role') || ''
  } catch {
    socket.destroy()
    return
  }
  if (pathname !== WS_PATH && pathname !== DESKTOP_WS_PATH && pathname !== TUNNEL_WS_PATH) {
    socket.destroy()
    return
  }
  // 三条通道各走各的入口：/desktop 是远程桌面通道，/tunnel 是穿透通道，
  // 其余（WS_PATH）是手机连接电脑的房间通道。
  // 旧版客户端仍会把穿透 / 远程桌面塞进房间通道（`WS_PATH?role=tunnel|desktop`），
  // 这里明确回 400：两类连接必须各自走独立入口，不能借原中继通道。
  if (pathname === WS_PATH && (role === 'tunnel' || role === 'desktop')) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return
  }
  const tunnelLane = pathname === TUNNEL_WS_PATH
  const desktopLane = pathname === DESKTOP_WS_PATH
  const ip = clientIp(request)
  if (BLOCKED_IPS.has(ip)) {
    socket.destroy()
    return
  }
  // 封禁在 upgrade 阶段就断，不建 WebSocket：反复重连的脚本连解析一帧的机会都没有。
  if (isBanned(ip)) {
    socket.destroy()
    return
  }
  // handleUpgrade invokes its callback synchronously, so the slot checked here
  // is taken before the next upgrade event is processed.
  if (!takeIpSlot(ip)) {
    // 满载时先腾位置：释放这个地址名下最久未用的连接，仍然满才拒绝。
    evictLeastRecentlyUsedSocketsForIp(ip)
    if (!takeIpSlot(ip)) {
      socket.destroy()
      return
    }
  }
  // A handshake ws rejects (missing Sec-WebSocket-Key, wrong version, ...) is
  // aborted by destroying the raw socket, and no WebSocket is ever created, so
  // the 'close' handler below never runs. Without this the slot would leak on
  // every malformed upgrade and eventually lock the source out for good.
  let upgraded = false
  socket.once('close', () => {
    if (!upgraded) releaseIpSlot(ip)
  })
  if (tunnelLane) {
    tunnelWss.handleUpgrade(request, socket, head, (ws) => {
      upgraded = true
      ws.clientIp = ip
      ws.on('close', () => releaseSocketSlot(ws))
      tunnel.handleConnection(ws, ip)
    })
    return
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    upgraded = true
    ws.clientIp = ip
    ws.lane = desktopLane ? 'desktop' : 'relay'
    wss.emit('connection', ws, request)
  })
})

wss.on('connection', (socket, request) => {
  socket.isAlive = true
  socket.missedHeartbeats = 0
  socket.authed = false
  socket.connectedAt = Date.now()
  socket.lastActiveAt = socket.connectedAt
  // 控制台展示设备型号用：客户端在 relay.hello 里报的 device 覆盖它。
  socket.userAgent = String(request?.headers?.['user-agent'] || '').slice(0, 300)
  socket.device = null
  if (AUTH_TIMEOUT_MS) {
    socket.authTimer = setTimeout(() => {
      if (socket.authed) return
      abuseStats.authTimeout += 1
      reject(socket, '连接器握手超时，请重试', 4008)
    }, AUTH_TIMEOUT_MS)
    socket.authTimer.unref?.()
  }
  socket.on('pong', () => {
    socket.isAlive = true
    socket.missedHeartbeats = 0
  })
  socket.on('message', (raw) => {
    socket.isAlive = true
    socket.missedHeartbeats = 0
    // 心跳（ws ping/pong）只证明 socket 活着；这里记的是应用层帧，满载淘汰看它。
    socket.lastActiveAt = Date.now()
    try {
      handleMessage(socket, raw)
    } catch {
      reject(socket, '连接器处理消息失败')
    }
  })
  socket.on('close', () => {
    clearTimeout(socket.authTimer)
    releaseSocketSlot(socket)
    try {
      handleClose(socket)
    } catch {
      // never let cleanup take down the process
    }
  })
  socket.on('error', () => {
    // close follows
  })
})

const heartbeat = setInterval(() => {
  for (const socket of wss.clients) {
    if (socket.isAlive) {
      socket.missedHeartbeats = 0
    } else {
      socket.missedHeartbeats = (socket.missedHeartbeats || 0) + 1
    }
    if (socket.missedHeartbeats >= HEARTBEAT_MISS_LIMIT) {
      socket.terminate()
      continue
    }
    socket.isAlive = false
    try {
      socket.ping()
    } catch {
      // ignore
    }
  }
  // 顺带清理来源计费表：窗口过期且封禁已解除的条目没有保留价值。
  const now = Date.now()
  for (const [sourceIp, entry] of sourceBudget) {
    if (entry.bannedUntil <= now && now - entry.start >= BANDWIDTH_WINDOW_MS) {
      sourceBudget.delete(sourceIp)
    }
  }
}, HEARTBEAT_MS)
heartbeat.unref?.()

function shutdown(signal) {
  console.log(`pilot-connector shutting down (${signal})`)
  clearInterval(heartbeat)
  tunnel.close()
  for (const socket of wss.clients) {
    try {
      socket.close(1001, 'server shutting down')
    } catch {
      // ignore
    }
  }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3_000).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

// 续期后不用重启进程：重新读一遍证书文件并热替换，已建立的连接不受影响。
// 安装脚本的 certbot 续期钩子就是拷完新证书再 `systemctl reload`（等于发 SIGHUP）。
process.on('SIGHUP', () => {
  if (!TLS) return
  try {
    const next = loadTls(process.env)
    if (!next) throw new Error('TLS_CERT_FILE / TLS_CERT 已被清空')
    server.setSecureContext(next.options)
    TLS = next
    console.log(`pilot-connector tls certificate reloaded: ${next.source}`)
  } catch (error) {
    console.error(`pilot-connector tls reload failed, keeping the previous certificate: ${error.message}`)
  }
})

server.listen(PORT, BIND, () => {
  console.log(`pilot-connector listening on ${BIND}:${PORT}${WS_PATH}${TLS ? ' (tls)' : ''}`)
  // 三条通道的入口各报一行：部署时对着 nginx 的 location 逐条对。
  console.log(
    `pilot-connector lanes relay=${WS_PATH} desktop=${DESKTOP_WS_PATH} tunnel=${TUNNEL_WS_PATH}`
  )
  if (TLS) {
    console.log(`pilot-connector tls enabled source=${TLS.source}`)
  } else {
    console.log(
      'pilot-connector tls disabled: serving plain http; set TLS_CERT_FILE/TLS_KEY_FILE ' +
        '(or TLS_CERT/TLS_KEY) to terminate https/wss directly without a reverse proxy'
    )
  }
  console.log(
    `pilot-connector desktop policy msg=${DESKTOP_MAX_MESSAGES_PER_MINUTE || 'off'} ` +
      `room=${DESKTOP_ROOM_BYTES_PER_WINDOW ? Math.round(DESKTOP_ROOM_BYTES_PER_WINDOW / 1024 / 1024) + 'MiB/min' : 'off'} ` +
      `source=${DESKTOP_IP_BYTES_PER_WINDOW ? Math.round(DESKTOP_IP_BYTES_PER_WINDOW / 1024 / 1024) + 'MiB/min' : 'off'}`
  )
  console.log(`pilot-connector ${describeCapacity(CAPACITY)}`)
  console.log(
    `pilot-connector policy frame=${Math.round(MAX_FRAME_BYTES / 1024)}KiB ` +
      `room=${ROOM_BYTES_PER_WINDOW ? Math.round(ROOM_BYTES_PER_WINDOW / 1024 / 1024) + 'MiB/min' : 'off'} ` +
      `source=${IP_BYTES_PER_WINDOW ? Math.round(IP_BYTES_PER_WINDOW / 1024 / 1024) + 'MiB/min' : 'off'} ` +
      `msg=${MAX_MESSAGES_PER_MINUTE || 'off'} ` +
      `pending=${Math.round(MAX_PENDING_BYTES / 1024)}KiB auth=${AUTH_TIMEOUT_MS ? AUTH_TIMEOUT_MS + 'ms' : 'off'}`
  )
  if (CAPACITY.clamped.rooms) {
    console.log(
      `  注意：MAX_ROOMS=${CAPACITY.requestedRooms} 超过本机预算 ${CAPACITY.maxRooms}，已按预算生效`
    )
  }
  if (CAPACITY.clamped.perIp) {
    console.log(
      `  注意：MAX_CONNECTIONS_PER_IP=${CAPACITY.requestedPerIp} 超过房间上限，已夹到 ${CAPACITY.maxPerIp}`
    )
  }
  const tunnelPolicy = tunnel.policy()
  console.log(
    `pilot-connector tunnel ports=${tunnelPolicy.portRange[0]}-${tunnelPolicy.portRange[1]} ` +
      `bind=${tunnelPolicy.publicBind} ` +
      `domain=${tunnelPolicy.publicHost || '(未设置 TUNNEL_PUBLIC_HOST)'} ` +
      `channel=${tunnelPolicy.channelMiBPerMinute ? tunnelPolicy.channelMiBPerMinute + 'MiB/min' : 'off'} ` +
      `state=${tunnelPolicy.stateFile}`
  )
  console.log(
    tunnelPolicy.adminConfigured
      ? 'pilot-connector console enabled at /console (RELAY_ADMIN_TOKEN)'
      : 'pilot-connector console disabled: RELAY_ADMIN_TOKEN is not set'
  )
})
