// 内网穿透通道（「内网穿透」是这条中继器里三类通道之一，另外两类是中继通道与远程桌面通道）。
//
// 一台装了 Pilot「内网穿透」插件的电脑通过 WebSocket 注册到本模块，声明
// 「我想把中继器上的哪个公网端口转到本机哪个端口」。中继器**不会**自动放行：每个
// 公网端口第一次出现都记成 pending，运维在中继控制台（/console）授权一次之后才开始
// TCP 监听；授权写进 TUNNEL_STATE_FILE，中继器重启不用重批。
//
// 一条隧道 WebSocket 叫一条「通道」：
//   - 默认通道（scope=default）：同一台设备的多个端口合用一条连接；
//   - 独立通道（scope=dedicated）：一个端口单开一条连接，流量预算单独算。
// 通道流量预算由 TUNNEL_CHANNEL_MB_PER_MIN 控制，默认 0（不限）；与中继房间的
// 64 MiB/分钟、每来源 128 MiB/分钟完全分开记账：穿透的大流量不会触发来源封禁，
// 也不会挤占手机连电脑的通道预算。
//
// 协议（每条消息一帧 JSON；数据用 base64，单块 48 KiB，远小于 1 MiB 单帧上限）：
//   client -> tunnel.hello       { access?, clientId, deviceName?, ports:[{publicPort, localPort, localHost?, mode?, tls?}] }
//   relay  -> tunnel.ready       { channelId, scope, ports:[{publicPort, state, mode, tls, note?}], policy }
//
// 穿透地址的协议由端口条目的 `tls` 决定：`https` = 中继器在这个公网端口上用 TLS 终结
// （证书默认是中继器首次用时自动生成的自签名证书；也可用 TUNNEL_TLS_CERT_FILE /
// TUNNEL_TLS_KEY_FILE 指定现成证书——浏览器只信任正式证书，公网域名下应当用这一种，
// 证书文件续期后会自动热更新），浏览器访问 https://<中继器>:<端口>/；
// `http`（缺省）= 原样 TCP 转发，浏览器访问 http://<中继器>:<端口>/。
//   relay  -> tunnel.approved    { publicPort }      控制台授权后推送
//   relay  -> tunnel.revoked     { publicPort }      控制台撤销/拒绝后推送
//   relay  -> tunnel.open        { sid, publicPort } 有外部连接进来，请拨本机端口
//   client -> tunnel.open.result { sid, ok, error? }
//   both    flow: tunnel.data { sid, d }、tunnel.eof { sid }、tunnel.close { sid }
//   relay  -> tunnel.error       { message, fatal? }
//
// 安全边界：本端只认公网端口在 TUNNEL_PORT_RANGE 里的申请；转发的本机目标由客户端
// 自己声明（默认 127.0.0.1:localPort），中继器不能反过来指定「去连你内网的哪里」。
// 管理接口（/admin/api/*）需要 RELAY_ADMIN_TOKEN；没配就整块关闭（503）。
import net from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { generateSelfSignedCertificate } from './self-signed.mjs'

const TUNNEL_ROLE = 'tunnel'
const MAX_PORTS_PER_CHANNEL = 32
const MAX_FRAME_BYTES = 256 * 1024
const MAX_CHUNK_BYTES = 48 * 1024
const BINARY_CHUNK_BYTES = 64 * 1024
const HIGH_WATER_BYTES = 1024 * 1024
// 公网连接（浏览器）收不动时允许积在它这一条连接上的字节上限。超过就只放弃这一条，
// 不再拿暂停整条穿透通道来当背压——早先那样做会让同一条通道上的并发请求全部卡死，
// 心跳的 pong 也读不到，最后整个设备被判离线。
// 这个上限要大于「中继已经发了 tunnel.pause、本机还没停下来」期间的在途字节：
// 本机 1 MiB 发送水位 + 两端内核收发缓冲（带宽延迟积，本机回环能到好几 MiB），
// 4 MiB 时会被顶穿，公网连接被掉线，浏览器只拿到半截响应。
const STREAM_WRITE_CAP_BYTES = 16 * 1024 * 1024
// 写公网连接的缓冲过了 STREAM_PAUSE_BYTES 就告诉本机暂停读那条本地连接（tunnel.pause），
// 降到 STREAM_RESUME_BYTES 再放行（tunnel.resume）：慢浏览器只让这一条流慢下来，
// 中继内存有上界、不丢字节、也不堵同通道的其他流。
const STREAM_PAUSE_BYTES = 512 * 1024
const STREAM_RESUME_BYTES = 128 * 1024
// 二进制数据帧：1 字节类型 + 8 字节 sid（16 位十六进制）+ 原始字节。
// 不走 base64 省掉 33% 的膨胀和两次 JSON/编码开销，大文件经穿透下载能接近直连。
const BIN_HEADER_BYTES = 9
const BIN_TYPE_DATA = 1
// 本端支持的能力（tunnel.ready.caps）；客户端在 tunnel.hello.caps 里报它支持什么。
const TUNNEL_CAPS = ['bin1', 'flow1']
const OPEN_TIMEOUT_MS = 10_000
const AUTH_TIMEOUT_MS = 15_000
const HEARTBEAT_MS = 25_000
const HEARTBEAT_MISS_LIMIT = 3
const ADMIN_BODY_LIMIT = 8 * 1024
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
const HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,62}[A-Za-z0-9])?)$/
const STATUSES = new Set(['pending', 'approved', 'rejected', 'revoked'])
const HERE = dirname(fileURLToPath(import.meta.url))

function readNumberEnv(raw, fallback, { min = 1, allowOff = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return fallback
  if (n === 0) return allowOff ? 0 : fallback
  return Math.max(min, Math.floor(n))
}

function readMiBPerWindowEnv(raw, fallbackMiB) {
  const mib = readNumberEnv(raw, fallbackMiB, { min: 1, allowOff: true })
  return mib === 0 ? 0 : mib * 1024 * 1024
}

/**
 * 公网端口在 https 模式下同时接受明文 http：先 peek 第一个字节，是 TLS ClientHello
 * （record type 0x16）就交给 tlsServer 完成握手，否则当明文连接直接转发。判过的字节
 * 立刻 unshift 回 socket，后续数据一个不丢；判定读不出任何字节的连接直接不管。
 */
function sniffPublicProtocol(socket, tlsServer, onPlain) {
  const onReadable = () => {
    if (socket.destroyed) return
    let first = null
    try {
      first = socket.read(1)
    } catch {
      socket.destroy()
      return
    }
    if (first === null) {
      if (socket.readableEnded) return
      socket.once('readable', onReadable)
      return
    }
    const isTls = first[0] === 0x16
    socket.pause()
    socket.unshift(first)
    if (isTls) {
      try {
        tlsServer.emit('connection', socket)
      } catch {
        socket.destroy()
      }
      return
    }
    onPlain(socket)
    try {
      socket.resume()
    } catch {
      // ignore
    }
  }
  socket.once('readable', onReadable)
}

/** 解析 TUNNEL_PORT_RANGE（`21000-21099`）。写错就回落默认值并在启动日志里说明。 */
export function parsePortRange(raw, fallback = [21000, 21099]) {
  const match = /^\s*(\d{1,5})\s*[-,:]\s*(\d{1,5})\s*$/.exec(String(raw ?? ''))
  if (!match) return { start: fallback[0], end: fallback[1], invalid: raw !== undefined && String(raw).trim() !== '' }
  const start = Number(match[1])
  const end = Number(match[2])
  if (!(start >= 1 && end <= 65535 && end >= start)) {
    return { start: fallback[0], end: fallback[1], invalid: true }
  }
  return { start, end, invalid: false }
}

function recordKey(clientId, publicPort) {
  return `${clientId}|${publicPort}`
}

function sanitizeName(value, max = 60) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
}

function writeJson(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(text)
}

function sendFrame(channel, frame, onSent) {
  const socket = channel.socket
  if (channel.closed || !socket || socket.readyState !== 1) {
    onSent?.(false)
    return false
  }
  const text = JSON.stringify(frame)
  try {
    if (onSent) socket.send(text, (error) => onSent(!error))
    else socket.send(text)
    return true
  } catch {
    onSent?.(false)
    return false
  }
}

/** 流数据帧：报过 bin1 的客户端走二进制，老客户端继续收 JSON + base64。 */
function sendStreamData(channel, sid, chunk, onSent) {
  const socket = channel.socket
  if (channel.closed || !socket || socket.readyState !== 1) {
    onSent?.(false)
    return false
  }
  try {
    if (channel.caps?.has('bin1')) {
      const frame = Buffer.allocUnsafe(BIN_HEADER_BYTES + chunk.length)
      frame[0] = BIN_TYPE_DATA
      Buffer.from(sid, 'hex').copy(frame, 1)
      chunk.copy(frame, BIN_HEADER_BYTES)
      if (onSent) socket.send(frame, (error) => onSent(!error))
      else socket.send(frame)
    } else {
      const text = JSON.stringify({ type: 'tunnel.data', sid, d: chunk.toString('base64') })
      if (onSent) socket.send(text, (error) => onSent(!error))
      else socket.send(text)
    }
    return true
  } catch {
    onSent?.(false)
    return false
  }
}

/**
 * 穿透通道管理器。`hooks.authorize(socket, value)` 与中继房间共用同一个 L1 准入码校验，
 * 失败时它自己会发 relay.error 并关闭连接。
 */
export function createTunnelManager(hooks = {}) {
  const env = hooks.env || process.env
  const authorize = hooks.authorize
  const adminToken = String(env.RELAY_ADMIN_TOKEN || '').trim()
  const range = parsePortRange(env.TUNNEL_PORT_RANGE)
  const publicBind = String(env.TUNNEL_PUBLIC_BIND || '0.0.0.0').trim() || '0.0.0.0'
  // 公网访问域名（TUNNEL_PUBLIC_HOST，逗号或空格分隔，可写多个）：由部署这个中继器的人自己填自己的域名，
  // 中继器不假设任何固定域名。它只用于两件事：控制台里拼出公网访问地址、给自签证书的 SAN
  // 补上这几个域名（浏览器按域名访问 https 端口时证书名字才对得上）。留空时控制台用页面自己的主机名。
  const publicHosts = String(env.TUNNEL_PUBLIC_HOST || '')
    .split(/[,\s]+/)
    // 容忍写成 https://tunnel.example.com/ 或带端口的写法：证书 SAN 与拼接地址都只要主机名。
    .map((item) =>
      item
        .trim()
        .replace(/^[a-z]+:\/\//i, '')
        .replace(/\/.*$/, '')
        .replace(/:\d+$/, '')
        .toLowerCase(),
    )
    .filter(Boolean)
  const publicHost = publicHosts[0] || ''
  const channelBudgetBytes = readMiBPerWindowEnv(env.TUNNEL_CHANNEL_MB_PER_MIN, 0)
  const maxStreamsPerChannel = readNumberEnv(env.TUNNEL_MAX_STREAMS_PER_CHANNEL, 256, { min: 1 })
  const stateFile = String(
    env.TUNNEL_STATE_FILE || join(HERE, 'tunnel-state.json'),
  ).trim()
  const consolePath = join(HERE, 'console.html')
  let consoleHtml = ''
  try {
    consoleHtml = readFileSync(consolePath, 'utf8')
  } catch {
    consoleHtml = ''
  }

  /** @type {Map<string, any>} clientId|publicPort → 审批记录 */
  const records = new Map()
  /** @type {Map<string, any>} */
  const channels = new Map()
  /** @type {Map<string, string>} clientId|publicPort → channelId（当前在线声明该端口的通道） */
  const channelByKey = new Map()
  /** @type {Map<number, import('node:net').Server>} */
  const listeners = new Map()
  /** @type {Map<number, import('node:tls').Server>} https 端口里的 TLS 终结器（只用于握手，不自己 listen） */
  const tlsListeners = new Map()
  /** @type {Map<number, 'http' | 'https'>} 当前监听用的是哪种协议，切协议时要重开监听 */
  const listenerTls = new Map()
  /** @type {Map<number, string>} */
  const listenerErrors = new Map()
  /** @type {Map<string, any>} */
  const streams = new Map()
  /** 因通道（发往本机）缓冲满而暂停读取的公网连接，通道降下来后一起恢复。 */
  const pausedDownlink = new Set()
  const stats = { accepted: 0, refused: 0, closedByBudget: 0 }
  let saveChain = Promise.resolve()
  let heartbeat = null
  // 穿透端口 HTTPS 用的证书。显式指定 TUNNEL_TLS_CERT_FILE / TUNNEL_TLS_KEY_FILE 时
  // 只用这两份现成证书（比如 Let's Encrypt 签发的那张），读不到就报错；都没指定才用
  // 状态文件旁边 tunnel-tls/ 下自动生成的自签名证书。证书续期后按 TUNNEL_TLS_RELOAD_MS
  // 的节奏检测文件变化并热更新到已监听的 https 端口，不用重启中继器。
  const tlsDir = String(env.TUNNEL_TLS_DIR || '').trim() || join(dirname(resolve(stateFile)), 'tunnel-tls')
  const tlsCertFile = String(env.TUNNEL_TLS_CERT_FILE || '').trim() || join(tlsDir, 'self-signed.crt')
  const tlsKeyFile = String(env.TUNNEL_TLS_KEY_FILE || '').trim() || join(tlsDir, 'self-signed.key')
  const tlsExternal = Boolean(
    String(env.TUNNEL_TLS_CERT_FILE || '').trim() || String(env.TUNNEL_TLS_KEY_FILE || '').trim(),
  )
  const tlsReloadMs = readNumberEnv(env.TUNNEL_TLS_RELOAD_MS, 60_000, { min: 100 })
  let tlsMaterial = null
  let tlsLoading = null
  let tlsReloading = false

  // ---- 持久化：授权记录落盘，中继器重启后不用重新逐条批准 ----
  try {
    const raw = readFileSync(stateFile, 'utf8')
    const parsed = JSON.parse(raw)
    const approvals = parsed && typeof parsed.approvals === 'object' ? parsed.approvals : {}
    for (const clientId of Object.keys(approvals)) {
      const byPort = approvals[clientId]
      if (!byPort || typeof byPort !== 'object') continue
      for (const portText of Object.keys(byPort)) {
        const item = byPort[portText]
        const publicPort = Number(portText)
        if (!Number.isInteger(publicPort) || !item || typeof item !== 'object') continue
        if (!STATUSES.has(item.status)) continue
        records.set(recordKey(clientId, publicPort), {
          clientId,
          publicPort,
          localPort: Number.isInteger(item.localPort) ? item.localPort : 0,
          localHost: sanitizeName(item.localHost, 64) || '127.0.0.1',
          mode: item.mode === 'dedicated' ? 'dedicated' : 'default',
          tls: item.tls === 'https' ? 'https' : 'http',
          deviceName: sanitizeName(item.deviceName),
          status: item.status,
          requestedAt: Number(item.requestedAt) || 0,
          decidedAt: Number(item.decidedAt) || 0,
          note: sanitizeName(item.note, 120),
        })
      }
    }
  } catch {
    // 没有状态文件（首次启动）或内容坏了：从空记录开始，最坏情况是重新授权一遍。
  }

  function serialise() {
    const approvals = {}
    for (const record of records.values()) {
      if (!approvals[record.clientId]) approvals[record.clientId] = {}
      approvals[record.clientId][record.publicPort] = {
        localPort: record.localPort,
        localHost: record.localHost,
        mode: record.mode,
        tls: record.tls === 'https' ? 'https' : 'http',
        deviceName: record.deviceName,
        status: record.status,
        requestedAt: record.requestedAt,
        decidedAt: record.decidedAt,
        note: record.note,
      }
    }
    return JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), approvals })
  }

  /** 写入状态文件（先写临时文件再改名，半截文件不会留在原处）。 */
  function persist() {
    saveChain = saveChain
      .then(async () => {
        await mkdir(dirname(resolve(stateFile)), { recursive: true })
        const temp = `${stateFile}.${process.pid}.tmp`
        await writeFile(temp, `${serialise()}\n`, 'utf8')
        await rename(temp, stateFile)
      })
      .catch((error) => {
        console.warn(`[pilot-connector] 穿透通道授权状态写入失败：${error?.message || error}`)
      })
    return saveChain
  }

  // ---- 通道生命周期 ----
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

  function refuseChannel(channel, message, fatal = true) {
    console.warn(
      `[pilot-connector] 穿透通道被拒绝 ${JSON.stringify({ id: channel.id, clientId: channel.clientId || '', message: String(message).slice(0, 160), fatal })}`,
    )
    sendFrame(channel, { type: 'tunnel.error', message: String(message).slice(0, 200), fatal })
    if (fatal) closeSocket(channel.socket, 4009, message)
  }

  function chargeChannel(channel, bytes) {
    if (!(bytes > 0)) return false
    const now = Date.now()
    if (!channel.budgetStart || now - channel.budgetStart >= 60_000) {
      channel.budgetStart = now
      channel.budgetUsed = 0
    }
    channel.budgetUsed += bytes
    if (channelBudgetBytes && channel.budgetUsed > channelBudgetBytes) {
      stats.closedByBudget += 1
      const mib = Math.round(channelBudgetBytes / 1024 / 1024)
      refuseChannel(channel, `这条穿透通道的流量已超过每分钟 ${mib} MiB`, true)
      return true
    }
    return false
  }

  function ensureChannel(channel) {
    if (!channel.closed) return channel
    return null
  }

  /**
   * 还在线的另一条通道，是否也声明着同一台设备的同一个公网端口。
   * 设备重连的瞬间新旧两条通道会同时在线（旧的那条要等心跳超时中继才发现断了），
   * 当前声明者退掉时靠它把端口交接过去。
   */
  function liveClaimant(clientId, publicPort, exceptId) {
    for (const other of channels.values()) {
      if (other.closed || other.id === exceptId) continue
      if (other.clientId !== clientId || !other.ports.has(publicPort)) continue
      return other
    }
    return null
  }

  /**
   * 关掉公网端口监听。返回的 Promise 在端口真正释放、或现有连接最多再拖 150ms 后完成：
   * http ↔ https 切换要马上用同一个端口重新监听，先等它免得撞 EADDRINUSE。
   */
  function closeListener(publicPort) {
    const server = listeners.get(publicPort)
    listeners.delete(publicPort)
    listenerTls.delete(publicPort)
    tlsListeners.delete(publicPort)
    if (!server) return Promise.resolve()
    return new Promise((resolveClose) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolveClose()
      }
      const timer = setTimeout(finish, 150)
      timer.unref?.()
      try {
        server.close(finish)
      } catch {
        finish()
      }
    })
  }

  function cleanupStream(sid, notify) {
    const stream = streams.get(sid)
    if (!stream) return
    streams.delete(sid)
    pausedDownlink.delete(stream)
    stream.pendingDown = null
    clearTimeout(stream.openTimer)
    stream.channel?.streams.delete(sid)
    try {
      if (stream.failResponse) {
        // 先把 502 的响应冲出去再断开：直接 destroy 时浏览器只看到「空响应 / 连接被重置」，
        // 和穿透真的坏了长得一样，用户没法知道是本机那一端没开。
        stream.tcp.end(stream.failResponse)
        setTimeout(() => {
          try {
            stream.tcp.destroy()
          } catch {
            // ignore
          }
        }, 2000).unref?.()
      } else {
        stream.tcp.destroy()
      }
    } catch {
      // ignore
    }
    // 这条流已经不存在（cleanupStream 时已清掉），没有需要放回的通道暂停。
    if (notify && stream.channel) sendFrame(stream.channel, { type: 'tunnel.close', sid })
  }

  function closeChannel(channel, reason) {
    if (channel.closed) return
    channel.closed = true
    console.warn(
      `[pilot-connector] 穿透通道关闭 ${JSON.stringify({ reason, id: channel.id, clientId: channel.clientId || '', ports: [...channel.ports], streams: channel.streams.size, up: channel.bytesUplink, down: channel.bytesDownlink, conn: channel.connections, ageMs: Date.now() - channel.openedAt })}`,
    )
    clearTimeout(channel.authTimer)
    channels.delete(channel.id)
    for (const sid of [...channel.streams]) cleanupStream(sid, false)
    for (const publicPort of channel.ports) {
      const key = recordKey(channel.clientId, publicPort)
      // 设备重连时新通道先接上，旧通道要等心跳超时才发现已断；只有自己仍是这个端口的
      // 当前声明者才关监听，否则会把新通道正在用的公网端口一起关掉（表现为设备在线、
      // 控制台却写「设备离线」、外部连不上）。
      if (channelByKey.get(key) !== channel.id) continue
      // 反过来也要防：后接上的通道（重连重叠的那条、临时调试的连接）先退掉时，
      // 端口要交还给还在线的另一条通道。否则刚被后者声明过的端口跟着自己一起被
      // 关掉，自愈又因为 channelByKey 没了 owner 而跳过，公网端口从此失联。
      const heir = liveClaimant(channel.clientId, publicPort, channel.id)
      if (heir) {
        channelByKey.set(key, heir.id)
        continue
      }
      channelByKey.delete(key)
      // 通道断了就不该继续占着公网端口：中继器重启前不会被拒绝的新连接挂住。
      closeListener(publicPort)
    }
    try {
      closeSocket(channel.socket, 1000, reason || 'closed')
    } catch {
      // ignore
    }
  }

  // ---- 公网端口监听 ----
  /** 证书文件 mtime+size 指纹：续期换文件后它一定会变。 */
  function tlsFileStamp(certStat, keyStat) {
    return `${certStat.mtimeMs}:${certStat.size}|${keyStat.mtimeMs}:${keyStat.size}`
  }

  /** 读证书文件并算指纹；不是合法 PEM 时抛错。 */
  async function readTunnelTlsFiles() {
    const [cert, key, certStat, keyStat] = await Promise.all([
      readFile(tlsCertFile, 'utf8'),
      readFile(tlsKeyFile, 'utf8'),
      stat(tlsCertFile),
      stat(tlsKeyFile),
    ])
    if (!cert.includes('BEGIN CERTIFICATE') || !key.includes('PRIVATE KEY')) {
      throw new Error(`${tlsCertFile} 不是合法的 PEM 证书与私钥`)
    }
    return { cert, key, stamp: tlsFileStamp(certStat, keyStat) }
  }

  /**
   * 穿透 HTTPS 要用的证书：
   *   - 显式指定了 TUNNEL_TLS_CERT_FILE / TUNNEL_TLS_KEY_FILE：只读那两份文件，读不到
   *     就报错（tls-cert-failed），绝不退回自签、也不会往用户指定的路径写自签证书；
   *   - 都没指定：读 tunnel-tls/ 下的自签名证书，没有就现生成一张并落盘，重启复用。
   */
  async function loadTunnelTls() {
    if (tlsMaterial) return tlsMaterial
    if (!tlsLoading) {
      tlsLoading = (async () => {
        if (!tlsExternal) {
          try {
            return await readTunnelTlsFiles()
          } catch {
            // 还没生成过：走下面现生成
          }
          // SAN 里的域名 = 部署者自己指定的公网域名（TUNNEL_PUBLIC_HOST）+ TUNNEL_TLS_DNS；
          // 两个都没写时 generateSelfSignedCertificate 会回落到 localhost + 本机主机名。
          const extraDns = String(env.TUNNEL_TLS_DNS || '')
            .split(/[,\s]+/)
            .map((item) => item.trim())
            .filter(Boolean)
          const dnsNames = [...new Set([...publicHosts, ...extraDns])]
          const issued = generateSelfSignedCertificate({
            dnsNames: dnsNames.length > 0 ? dnsNames : undefined,
            ipAddresses: env.TUNNEL_TLS_IP,
          })
          await mkdir(dirname(tlsCertFile), { recursive: true })
          await writeFile(tlsCertFile, issued.cert, { mode: 0o644 })
          await writeFile(tlsKeyFile, issued.key, { mode: 0o600 })
          const [certStat, keyStat] = await Promise.all([stat(tlsCertFile), stat(tlsKeyFile)])
          console.log(`[pilot-connector] 已生成穿透端口自签名证书 ${tlsCertFile}`)
          return { cert: issued.cert, key: issued.key, stamp: tlsFileStamp(certStat, keyStat) }
        }
        return await readTunnelTlsFiles()
      })().then(
        (material) => {
          tlsMaterial = material
          tlsLoading = null
          return material
        },
        (error) => {
          tlsLoading = null
          throw error
        },
      )
    }
    return tlsLoading
  }

  /**
   * 证书续期后热更新：比较文件 mtime+size，变了就重读并 setSecureContext 到所有正在
   * 监听 https 的公网端口（已有连接不受影响）。读失败（续期替换的瞬间）保留旧证书，
   * 下一轮再试。
   */
  async function reloadTunnelTlsIfChanged() {
    if (!tlsMaterial || tlsReloading) return
    tlsReloading = true
    try {
      const [certStat, keyStat] = await Promise.all([stat(tlsCertFile), stat(tlsKeyFile)])
      if (tlsFileStamp(certStat, keyStat) === tlsMaterial.stamp) return
      const next = await readTunnelTlsFiles()
      tlsMaterial = next
      let applied = 0
      for (const [port, tlsServer] of tlsListeners) {
        if (listenerTls.get(port) !== 'https') continue
        try {
          tlsServer.setSecureContext({ key: next.key, cert: next.cert })
          applied += 1
        } catch (error) {
          console.warn(`[pilot-connector] 公网端口 ${port} 证书热更新失败：${error?.message || error}`)
        }
      }
      console.log(`[pilot-connector] 穿透端口证书已更新 ${tlsCertFile}（热更新 ${applied} 个 https 端口）`)
    } catch (error) {
      console.warn(`[pilot-connector] 穿透端口证书重读失败，继续用旧证书：${error?.message || error}`)
    } finally {
      tlsReloading = false
    }
  }

  /**
   * 按端口记录起监听：tls='https' 用 TLS 终结（自签名证书），否则原样 TCP 转发。
   * 同一端口协议变了（客户端改了 https 勾选）就关掉旧监听，按新协议重开。
   */
  async function ensureListener(record) {
    const publicPort = record.publicPort
    const scheme = record.tls === 'https' ? 'https' : 'http'
    if (listeners.has(publicPort)) {
      if ((listenerTls.get(publicPort) || 'http') === scheme) return { ok: true }
      await closeListener(publicPort)
      listenerErrors.delete(publicPort)
    }
    if (record.status !== 'approved') return { ok: false, error: 'not-approved' }
    let tlsOptions = null
    if (scheme === 'https') {
      try {
        tlsOptions = await loadTunnelTls()
      } catch (error) {
        const message = `tls-cert-failed:${String(error?.code || error?.message || 'unknown').slice(0, 48)}`
        listenerErrors.set(publicPort, message)
        return { ok: false, error: message }
      }
    }
    return new Promise((resolveListener) => {
      const onConnection = (tcp) => onPublicConnection(record.clientId, publicPort, tcp)
      let server
      if (tlsOptions) {
        // https 端口同时接受明文 http（http://<中继器>:<端口>/ 也能打开同一个映射）：
        // 监听 socket 上先 peek 一个字节判断是不是 TLS 握手，TLS 交给 tlsServer，明文直接转发。
        const tlsServer = createTlsServer({ key: tlsOptions.key, cert: tlsOptions.cert, allowHalfOpen: true }, onConnection)
        // 浏览器不认自签名证书、或扫描器发来乱码：只算这一条连接断了，不是中继故障。
        tlsServer.on('tlsClientError', () => {})
        tlsListeners.set(publicPort, tlsServer)
        server = net.createServer({ allowHalfOpen: true }, (socket) => {
          sniffPublicProtocol(socket, tlsServer, onConnection)
        })
      } else {
        server = net.createServer({ allowHalfOpen: true }, onConnection)
      }
      let settled = false
      const settle = (result) => {
        if (settled) return
        settled = true
        resolveListener(result)
      }
      server.once('error', (error) => {
        listeners.delete(record.publicPort)
        tlsListeners.delete(record.publicPort)
        const message = String(error?.code || error?.message || 'listen-failed').slice(0, 80)
        listenerErrors.set(record.publicPort, message)
        console.warn(
          `[pilot-connector] 公网端口 ${record.publicPort} 监听失败（${message}）`,
        )
        try {
          server.close()
        } catch {
          // ignore
        }
        settle({ ok: false, error: message })
      })
      server.listen(publicPort, publicBind, () => {
        listeners.set(publicPort, server)
        listenerTls.set(publicPort, scheme)
        listenerErrors.delete(publicPort)
        settle({ ok: true })
      })
    })
  }

  /**
   * 公网连接 → 中继器：把本机收到的请求字节切成帧发给穿透通道。
   * ws 发不动时只暂停读这条公网连接，已经读到但没发完的字节留在 stream.pendingDown 里，
   * 等 ws 缓冲降下来接着发；早先这里是 break 直接丢掉剩余字节，浏览器收到缺尾巴的
   * 响应就会一直等 Content-Length 满足，表现为页面「请求超时 / 卡死」。
   */
  function pumpDownlink(stream) {
    const channel = stream.channel
    if (!stream.pendingDown || channel.closed || streams.get(stream.sid) !== stream) {
      pausedDownlink.delete(stream)
      return
    }
    const chunkLimit = channel.caps?.has('bin1') ? BINARY_CHUNK_BYTES : MAX_CHUNK_BYTES
    while (stream.pendingDown.length > 0) {
      if (channel.socket.bufferedAmount >= HIGH_WATER_BYTES) {
        pausedDownlink.add(stream)
        try {
          stream.tcp.pause()
        } catch {
          // ignore
        }
        return
      }
      const take = Math.min(stream.pendingDown.length, chunkLimit)
      const chunk = stream.pendingDown.subarray(0, take)
      stream.pendingDown = stream.pendingDown.subarray(take)
      sendStreamData(channel, stream.sid, chunk, (sent) => {
        if (!sent) return
        if (channel.socket.bufferedAmount < HIGH_WATER_BYTES / 2) resumePausedDownlink(channel)
      })
    }
    stream.pendingDown = null
    pausedDownlink.delete(stream)
    if (!stream.clientPaused && stream.tcp.isPaused()) {
      try {
        stream.tcp.resume()
      } catch {
        // ignore
      }
    }
  }

  /**
   * 通道发往本机的缓冲降到低位后，把所有被暂停的公网连接一起放回去。
   * 以前只放回「自己那帧恰好发完」的那一条，另外几条会永远停在暂停状态，
   * 浏览器那边就表现为请求一直不返回、最后超时。
   */
  function resumePausedDownlink(channel) {
    if (channel.closed) return
    if (channel.socket.bufferedAmount >= HIGH_WATER_BYTES / 2) return
    for (const stream of [...pausedDownlink]) {
      pausedDownlink.delete(stream)
      if (stream.channel !== channel || streams.get(stream.sid) !== stream) continue
      if (stream.pendingDown && stream.pendingDown.length > 0) {
        pumpDownlink(stream)
        continue
      }
      if (stream.clientPaused) continue
      try {
        stream.tcp.resume()
      } catch {
        // ignore
      }
    }
  }

  /**
   * 本机回包 → 公网连接（浏览器）。浏览器读得慢就把这一条流反压给本机（tunnel.pause），
   * 不丢字节，也不拿暂停整条通道去压其他并发请求。
   */
  function deliverUplinkData(channel, stream, buffer) {
    if (!buffer || buffer.length === 0 || streams.get(stream.sid) !== stream) return
    channel.lastActiveAt = Date.now()
    channel.bytesUplink += buffer.length
    if (chargeChannel(channel, buffer.length)) return
    try {
      stream.tcp.write(buffer)
    } catch {
      cleanupStream(stream.sid, true)
      return
    }
    const queued = stream.tcp.writableLength
    if (queued >= STREAM_WRITE_CAP_BYTES) {
      console.warn(
        `[pilot-connector] 公网连接堆积超过上限，只关这一条 ${JSON.stringify({ sid: stream.sid, channel: channel.id, writableLength: queued })}`,
      )
      cleanupStream(stream.sid, true)
      return
    }
    if (queued >= STREAM_PAUSE_BYTES && !stream.pauseSent) {
      stream.pauseSent = true
      sendFrame(channel, { type: 'tunnel.pause', sid: stream.sid })
    }
  }

  const HTTP_HEAD_RE = /^(?:GET|POST|HEAD|PUT|DELETE|OPTIONS|PATCH|CONNECT|TRACE) /

  /**
   * 本机端口连不上时，给公网 HTTP 访问端一个能看懂的原因（502），而不是直接掐连接。
   * 裸 TCP 流量（远程桌面之类的）不写 HTTP 文本，照旧直接关。
   */
  function failStream(stream, message) {
    const head = stream.head || ''
    if (!HTTP_HEAD_RE.test(head)) return
    if (stream.failResponse) return
    const reason = String(message || '本机端口没有服务在监听')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 200)
    const text = `502 Bad Gateway\n\n${reason}\n`
    const body = /^HEAD /.test(head) ? '' : text
    stream.failResponse = Buffer.from(
      `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text, 'utf8')}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n${body}`,
      'utf8',
    )
  }

  function onPublicConnection(clientId, publicPort, tcp) {
    const key = recordKey(clientId, publicPort)
    const record = records.get(key)
    const channel = channels.get(channelByKey.get(key))
    if (!record || record.status !== 'approved' || !channel || channel.closed) {
      stats.refused += 1
      tcp.destroy()
      return
    }
    if (channel.streams.size >= maxStreamsPerChannel) {
      stats.refused += 1
      tcp.destroy()
      return
    }
    const sid = randomBytes(8).toString('hex')
    const stream = {
      sid,
      tcp,
      channel,
      publicPort,
      open: false,
      clientPaused: false,
      pauseSent: false,
      head: '',
      failResponse: null,
      openTimer: setTimeout(() => {
        if (!streams.has(sid)) return
        console.warn(
          `[pilot-connector] 穿透连接 10s 内没有收到本机确认，丢弃 ${JSON.stringify({ sid, publicPort, streams: channel.streams.size })}`,
        )
        failStream(stream, '本机端口没有在 10 秒内确认这次连接')
        cleanupStream(sid, true)
      }, OPEN_TIMEOUT_MS),
    }
    stream.openTimer.unref?.()
    streams.set(sid, stream)
    channel.streams.add(sid)
    channel.connections += 1
    channel.lastActiveAt = Date.now()
    stats.accepted += 1
    tcp.setNoDelay(true)
    tcp.on('data', (buffer) => {
      if (!streams.has(sid)) return
      channel.lastActiveAt = Date.now()
      channel.bytesDownlink += buffer.length
      if (!stream.head) stream.head = buffer.subarray(0, 24).toString('latin1')
      if (chargeChannel(channel, buffer.length)) return
      stream.pendingDown = stream.pendingDown
        ? Buffer.concat([stream.pendingDown, buffer])
        : buffer
      pumpDownlink(stream)
    })
    // 公网连接把缓冲写完了：放行本机那边被反压住的本地连接。
    tcp.on('drain', () => {
      if (!stream.pauseSent) return
      if (tcp.writableLength > STREAM_RESUME_BYTES) return
      stream.pauseSent = false
      sendFrame(channel, { type: 'tunnel.resume', sid })
    })
    tcp.on('end', () => {
      if (streams.has(sid)) sendFrame(channel, { type: 'tunnel.eof', sid })
    })
    tcp.on('error', () => {
      // close 紧跟其后，由 close 统一收尾
    })
    tcp.on('close', () => cleanupStream(sid, true))
    // 不等本机回 tunnel.open.result 就先转发浏览器发来的字节：本机收到 tunnel.open 时
    // 就建好了流，后面的 tunnel.data 排在它后面，写进还在连接中的本地 socket 会自己排队。
    // 每个新连接因此少等一个「中继 ↔ 本机」的往返，小请求的首字节明显提前。
    sendFrame(channel, { type: 'tunnel.open', sid, publicPort })
  }

  // ---- 客户端握手 ----
  function parseHello(frame) {
    const clientId = typeof frame.clientId === 'string' ? frame.clientId.trim() : ''
    if (!CLIENT_ID_RE.test(clientId)) return { error: 'clientId 需为 8-80 位字母数字、下划线或连字符' }
    const rawPorts = Array.isArray(frame.ports) ? frame.ports : []
    if (rawPorts.length > MAX_PORTS_PER_CHANNEL) {
      return { error: `一条通道最多注册 ${MAX_PORTS_PER_CHANNEL} 个端口` }
    }
    const ports = []
    const seen = new Set()
    for (const entry of rawPorts) {
      if (!entry || typeof entry !== 'object') return { error: '端口条目不合法' }
      const publicPort = Number(entry.publicPort)
      const localPort = Number(entry.localPort)
      if (!Number.isInteger(publicPort) || publicPort < range.start || publicPort > range.end) {
        return { error: `公网端口只允许 ${range.start}-${range.end} 之间的端口` }
      }
      if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
        return { error: '本地端口需在 1-65535 之间' }
      }
      const localHost = sanitizeName(entry.localHost, 64) || '127.0.0.1'
      if (!HOST_RE.test(localHost)) return { error: '本地主机名不合法' }
      const mode = entry.mode === 'dedicated' ? 'dedicated' : entry.mode === undefined || entry.mode === 'default' ? 'default' : null
      if (!mode) return { error: '通道模式只能是 default 或 dedicated' }
      // 穿透地址协议：https 由中继器终结 TLS；其它值（含老客户端不带）按明文的 http 处理。
      const tls = entry.tls === 'https' || entry.tls === 'tls' || entry.https === true ? 'https' : 'http'
      if (seen.has(publicPort)) return { error: `公网端口 ${publicPort} 重复` }
      seen.add(publicPort)
      ports.push({ publicPort, localPort, localHost, mode, tls })
    }
    const dedicated = ports.some((port) => port.mode === 'dedicated')
    if (dedicated && ports.length > 1) {
      return { error: '独立穿透通道一次只能注册一个端口' }
    }
    return {
      clientId,
      deviceName: sanitizeName(frame.deviceName),
      ports,
      scope: dedicated ? 'dedicated' : 'default',
    }
  }

  async function handleHello(channel, frame) {
    if (typeof authorize === 'function' && !authorize(channel.socket, frame.access)) return
    const hello = parseHello(frame)
    if (hello.error) {
      refuseChannel(channel, hello.error, true)
      return
    }
    channel.clientId = hello.clientId
    channel.deviceName = hello.deviceName
    channel.scope = hello.scope
    channel.caps = new Set(
      Array.isArray(frame.caps)
        ? frame.caps.filter((cap) => typeof cap === 'string').slice(0, 16)
        : [],
    )
    channel.authed = true
    clearTimeout(channel.authTimer)
    const now = Date.now()
    let dirty = false
    const states = []
    for (const port of hello.ports) {
      const key = recordKey(hello.clientId, port.publicPort)
      let record = records.get(key)
      if (!record) {
        record = {
          clientId: hello.clientId,
          publicPort: port.publicPort,
          localPort: port.localPort,
          localHost: port.localHost,
          mode: port.mode,
          tls: port.tls === 'https' ? 'https' : 'http',
          deviceName: hello.deviceName,
          status: 'pending',
          requestedAt: now,
          decidedAt: 0,
          note: '',
        }
        records.set(key, record)
        dirty = true
      } else if (record.status === 'pending' || record.status === 'approved') {
        // 本地目标与通道模式是客户端自己的事，改了即时生效；授权只认公网端口本身。
        const changed =
          record.localPort !== port.localPort ||
          record.localHost !== port.localHost ||
          record.mode !== port.mode ||
          record.tls !== port.tls ||
          record.deviceName !== hello.deviceName
        record.localPort = port.localPort
        record.localHost = port.localHost
        record.mode = port.mode
        record.tls = port.tls === 'https' ? 'https' : 'http'
        record.deviceName = hello.deviceName
        if (record.status === 'pending') record.requestedAt = now
        if (changed) dirty = true
      }
      channel.ports.add(port.publicPort)
      channelByKey.set(key, channel.id)
      if (record.status === 'approved') {
        const bound = await ensureListener(record)
        states.push({
          publicPort: port.publicPort,
          mode: record.mode,
          tls: record.tls === 'https' ? 'https' : 'http',
          localPort: record.localPort,
          state: bound.ok ? 'approved' : 'error',
          note: bound.ok ? '' : `公网端口监听失败：${bound.error}`,
        })
      } else if (record.status === 'pending') {
        states.push({
          publicPort: port.publicPort,
          mode: record.mode,
          tls: record.tls === 'https' ? 'https' : 'http',
          localPort: record.localPort,
          state: 'pending',
          note: '等待中继控制台授权',
        })
      } else {
        states.push({
          publicPort: port.publicPort,
          mode: record.mode,
          tls: record.tls === 'https' ? 'https' : 'http',
          localPort: record.localPort,
          state: record.status === 'revoked' ? 'revoked' : 'rejected',
          note: record.status === 'revoked' ? '授权已被撤销' : '中继控制台已拒绝',
        })
      }
    }
    console.log(
      `[pilot-connector] 穿透通道接入 ${JSON.stringify({ id: channel.id, clientId: channel.clientId, deviceName: channel.deviceName, ports: [...channel.ports], states: states.map((s) => `${s.publicPort}:${s.state}`) })}`,
    )
    sendFrame(channel, {
      type: 'tunnel.ready',
      channelId: channel.id,
      scope: channel.scope,
      deviceName: channel.deviceName,
      ports: states,
      caps: TUNNEL_CAPS,
      policy: {
        portRange: [range.start, range.end],
        channelMiBPerMinute: channelBudgetBytes
          ? Math.round(channelBudgetBytes / 1024 / 1024)
          : 0,
      },
    })
    if (dirty) void persist()
  }

  // ---- 客户端消息 ----
  function handleStreamFrame(channel, frame) {
    const sid = typeof frame.sid === 'string' ? frame.sid : ''
    if (!sid) return
    const stream = streams.get(sid)
    if (!stream || stream.channel !== channel) return
    if (frame.type === 'tunnel.open.result') {
      clearTimeout(stream.openTimer)
      if (frame.ok === true) {
        stream.open = true
      } else {
        failStream(
          stream,
          typeof frame.error === 'string' && frame.error ? frame.error : '本机端口没有服务在监听',
        )
        cleanupStream(sid, false)
      }
      return
    }
    if (frame.type === 'tunnel.data') {
      if (typeof frame.d !== 'string' || frame.d.length > MAX_CHUNK_BYTES * 2) return
      let buffer
      try {
        buffer = Buffer.from(frame.d, 'base64')
      } catch {
        return
      }
      deliverUplinkData(channel, stream, buffer)
      return
    }
    if (frame.type === 'tunnel.pause') {
      // 本机写本地 socket 的缓冲满了：只暂停读这一条公网连接，不丢字节、不堵别的流。
      if (stream.clientPaused) return
      stream.clientPaused = true
      try {
        stream.tcp.pause()
      } catch {
        // ignore
      }
      return
    }
    if (frame.type === 'tunnel.resume') {
      if (!stream.clientPaused) return
      stream.clientPaused = false
      if (stream.pendingDown && stream.pendingDown.length > 0) {
        pumpDownlink(stream)
      } else if (!pausedDownlink.has(stream)) {
        try {
          stream.tcp.resume()
        } catch {
          // ignore
        }
      }
      return
    }
    if (frame.type === 'tunnel.eof') {
      try {
        stream.tcp.end()
      } catch {
        // ignore
      }
      return
    }
    if (frame.type === 'tunnel.close') {
      cleanupStream(sid, false)
    }
  }

  /** 二进制数据帧：1 字节类型 + 8 字节 sid + 原始字节（支持 bin1 的客户端才走这条路）。 */
  function handleBinaryMessage(channel, raw) {
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    if (buffer.length > MAX_FRAME_BYTES) {
      refuseChannel(channel, '穿透通道单帧过大', true)
      return
    }
    if (buffer.length <= BIN_HEADER_BYTES || buffer[0] !== BIN_TYPE_DATA) return
    const sid = buffer.subarray(1, BIN_HEADER_BYTES).toString('hex')
    const stream = streams.get(sid)
    if (!stream || stream.channel !== channel) return
    deliverUplinkData(channel, stream, buffer.subarray(BIN_HEADER_BYTES))
  }

  function handleMessage(channel, raw) {
    channel.lastActiveAt = Date.now()
    const size = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.length
    if (size > MAX_FRAME_BYTES) {
      refuseChannel(channel, '穿透通道单帧过大', true)
      return
    }
    let frame
    try {
      frame = JSON.parse(raw.toString('utf8'))
    } catch {
      refuseChannel(channel, '穿透通道消息格式不正确', true)
      return
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      refuseChannel(channel, '穿透通道消息格式不正确', true)
      return
    }
    if (!channel.authed) {
      if (frame.type !== 'tunnel.hello') {
        refuseChannel(channel, '请先完成穿透通道握手', true)
        return
      }
      void handleHello(channel, frame)
      return
    }
    if (
      frame.type === 'tunnel.open.result' ||
      frame.type === 'tunnel.data' ||
      frame.type === 'tunnel.pause' ||
      frame.type === 'tunnel.resume' ||
      frame.type === 'tunnel.eof' ||
      frame.type === 'tunnel.close'
    ) {
      handleStreamFrame(channel, frame)
    }
  }

  /** WebSocket 连接入口：server.mjs 的 upgrade 分支把穿透通道（/tunnel）的连接交给这里。 */
  function handleConnection(socket, ip) {
    const channel = {
      id: randomBytes(8).toString('hex'),
      socket,
      ip: ip || '',
      clientId: '',
      deviceName: '',
      scope: 'default',
      ports: new Set(),
      streams: new Set(),
      authed: false,
      closed: false,
      alive: true,
      missed: 0,
      openedAt: Date.now(),
      lastActiveAt: Date.now(),
      bytesUplink: 0,
      bytesDownlink: 0,
      connections: 0,
      budgetStart: Date.now(),
      budgetUsed: 0,
      caps: new Set(),
    }
    channels.set(channel.id, channel)
    try {
      // 小帧交互（请求/响应的首字节）不能让 Nagle 攒包：和 frp 一样保持 TCP_NODELAY。
      socket._socket?.setNoDelay?.(true)
    } catch {
      // ignore
    }
    channel.authTimer = setTimeout(() => {
      if (!channel.authed) refuseChannel(channel, '穿透通道握手超时', true)
    }, AUTH_TIMEOUT_MS)
    channel.authTimer.unref?.()
    socket.on('pong', () => {
      channel.alive = true
      channel.missed = 0
    })
    socket.on('message', (raw, isBinary) => {
      channel.alive = true
      channel.missed = 0
      try {
        if (isBinary) handleBinaryMessage(channel, raw)
        else handleMessage(channel, raw)
      } catch (error) {
        console.warn(`[pilot-connector] 穿透通道处理消息失败：${error?.message || error}`)
        refuseChannel(channel, '穿透通道处理消息失败', true)
      }
    })
    socket.on('close', () => closeChannel(channel, 'closed'))
    socket.on('error', () => {
      // close follows
    })
  }

  // ---- 控制台 / 管理接口 ----
  function authorized(request) {
    if (!adminToken) return false
    const header = String(request.headers.authorization || '')
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (!match) return false
    const given = Buffer.from(match[1].trim(), 'utf8')
    const expected = Buffer.from(adminToken, 'utf8')
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  function portView(record, now) {
    const key = recordKey(record.clientId, record.publicPort)
    const channel = channels.get(channelByKey.get(key))
    const online = Boolean(channel && !channel.closed)
    let activeStreams = 0
    if (online) {
      for (const sid of channel.streams) {
        if (streams.get(sid)?.publicPort === record.publicPort) activeStreams += 1
      }
    }
    return {
      clientId: record.clientId,
      deviceName: record.deviceName,
      publicPort: record.publicPort,
      localHost: record.localHost,
      localPort: record.localPort,
      mode: record.mode,
      tls: record.tls === 'https' ? 'https' : 'http',
      status: record.status,
      online,
      channelId: online ? channel.id : '',
      listener: listeners.has(record.publicPort),
      listenerError: listenerErrors.get(record.publicPort) || '',
      activeStreams,
      requestedAt: record.requestedAt,
      decidedAt: record.decidedAt,
      note: record.note,
    }
  }

  function summary() {
    let pending = 0
    let approved = 0
    for (const record of records.values()) {
      if (record.status === 'pending') pending += 1
      if (record.status === 'approved') approved += 1
    }
    return {
      channels: channels.size,
      listeners: listeners.size,
      streams: streams.size,
      approved,
      pending,
      accepted: stats.accepted,
      refused: stats.refused,
      closedByBudget: stats.closedByBudget,
    }
  }

  function overview() {
    const now = Date.now()
    const ports = [...records.values()]
      .map((record) => portView(record, now))
      .sort((left, right) => {
        const order = { pending: 0, approved: 1, revoked: 2, rejected: 3 }
        const delta = (order[left.status] ?? 9) - (order[right.status] ?? 9)
        return delta !== 0 ? delta : left.publicPort - right.publicPort
      })
    const channelItems = [...channels.values()].map((channel) => ({
      id: channel.id,
      clientId: channel.clientId,
      deviceName: channel.deviceName,
      ip: channel.ip || '',
      scope: channel.scope,
      ports: [...channel.ports],
      // 连接创建时间与总连接时长（控制台「什么时候创建的连接 / 总连接时长」两列）。
      connectedAt: channel.openedAt,
      connectedMs: Math.max(0, now - (channel.openedAt || now)),
      openedAt: channel.openedAt,
      lastActiveAt: channel.lastActiveAt,
      bytesUplink: channel.bytesUplink,
      bytesDownlink: channel.bytesDownlink,
      connections: channel.connections,
      activeStreams: channel.streams.size,
      // 这条通道协商到的能力（bin1 = 二进制数据帧、flow1 = 逐流反压）：
      // 排障时能直接看出来走的是不是快路径。
      caps: [...channel.caps],
    }))
    return {
      now,
      enabled: true,
      adminConfigured: Boolean(adminToken),
      policy: {
        portRange: [range.start, range.end],
        publicBind,
        publicHost,
        channelMiBPerMinute: channelBudgetBytes
          ? Math.round(channelBudgetBytes / 1024 / 1024)
          : 0,
        maxStreamsPerChannel,
        stateFile: stateFile.replace(/^.*[\\/](?=[^\\/]+$)/, '…/'),
      },
      summary: summary(),
      ports,
      channels: channelItems,
    }
  }

  async function readBody(request) {
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > ADMIN_BODY_LIMIT) throw new Error('body-too-large')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid-body')
    }
    return parsed
  }

  async function decide(body, nextStatus) {
    const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : ''
    const publicPort = Number(body.publicPort)
    if (!CLIENT_ID_RE.test(clientId) || !Number.isInteger(publicPort)) {
      return { status: 400, body: { ok: false, error: '需要 clientId 与 publicPort' } }
    }
    const key = recordKey(clientId, publicPort)
    const record = records.get(key)
    if (!record) return { status: 404, body: { ok: false, error: '没有这台设备的这条端口记录' } }
    const note = sanitizeName(body.note, 120)
    record.status = nextStatus
    record.decidedAt = Date.now()
    if (note) record.note = note
    const channel = channels.get(channelByKey.get(key))
    let listenerNote = ''
    if (nextStatus === 'approved') {
      if (channel && !channel.closed) {
        const bound = await ensureListener(record)
        if (!bound.ok) listenerNote = `公网端口监听失败：${bound.error}`
        sendFrame(channel, {
          type: 'tunnel.approved',
          publicPort,
          note: bound.ok ? '' : listenerNote,
        })
      }
    } else {
      closeListener(publicPort)
      listenerErrors.delete(publicPort)
      if (channel && !channel.closed) {
        sendFrame(channel, {
          type: 'tunnel.revoked',
          publicPort,
          status: nextStatus,
        })
      }
    }
    await persist()
    return {
      status: 200,
      body: {
        ok: true,
        port: portView(record, Date.now()),
        ...(listenerNote ? { warning: listenerNote } : {}),
      },
    }
  }

  async function removeRecord(body) {
    const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : ''
    const publicPort = Number(body.publicPort)
    const key = recordKey(clientId, publicPort)
    if (!records.has(key)) return { status: 404, body: { ok: false, error: '没有这条端口记录' } }
    records.delete(key)
    closeListener(publicPort)
    listenerErrors.delete(publicPort)
    const channel = channels.get(channelByKey.get(key))
    channelByKey.delete(key)
    if (channel && !channel.closed) {
      sendFrame(channel, { type: 'tunnel.revoked', publicPort, status: 'removed' })
    }
    await persist()
    return { status: 200, body: { ok: true } }
  }

  /**
   * 处理 `/admin/api/*`。返回 true 表示这个请求归控制台管（已写出响应）。
   */
  async function handleAdmin(request, response, pathname) {
    if (!adminToken) {
      writeJson(response, 503, {
        ok: false,
        error: '中继控制台未启用：请在 systemd drop-in 里配置 RELAY_ADMIN_TOKEN 后重启中继器',
      })
      return true
    }
    if (!authorized(request)) {
      writeJson(response, 401, { ok: false, error: '管理令牌不正确' })
      return true
    }
    try {
      if (request.method === 'GET' && pathname === '/admin/api/overview') {
        writeJson(response, 200, {
          ok: true,
          app: 'pilot-connector',
          relay: typeof hooks.relayOverview === 'function' ? hooks.relayOverview(Date.now()) : null,
          remoteDesktop:
            typeof hooks.desktopOverview === 'function' ? hooks.desktopOverview(Date.now()) : null,
          tunnels: overview(),
          server: typeof hooks.serverOverview === 'function' ? hooks.serverOverview(Date.now()) : null,
        })
        return true
      }
      if (request.method === 'POST' && pathname === '/admin/api/tunnels/decide') {
        const body = await readBody(request)
        const action = String(body.action || '')
        let result
        if (action === 'approve') result = await decide(body, 'approved')
        else if (action === 'reject') result = await decide(body, 'rejected')
        else if (action === 'revoke') result = await decide(body, 'revoked')
        else if (action === 'remove') result = await removeRecord(body)
        else result = { status: 400, body: { ok: false, error: 'action 只能是 approve / reject / revoke / remove' } }
        writeJson(response, result.status, result.body)
        return true
      }
      if (request.method === 'POST' && pathname === '/admin/api/relay/kick') {
        const body = await readBody(request)
        const key = typeof body.key === 'string' ? body.key : ''
        const kicked =
          typeof hooks.kickRoom === 'function' ? Boolean(hooks.kickRoom(key)) : false
        writeJson(response, kicked ? 200 : 404, kicked ? { ok: true } : { ok: false, error: '这条通道已经不在' })
        return true
      }
      writeJson(response, 404, { ok: false, error: '未知的管理接口' })
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = message === 'body-too-large' || message === 'invalid-body' ? 400 : 500
      writeJson(response, status, { ok: false, error: message === 'invalid-body' ? '请求体不是 JSON 对象' : message })
      return true
    }
  }

  function consolePage() {
    if (!consoleHtml) return ''
    return consoleHtml
  }

  /** 启动日志用：不含任何授权记录，只说策略。 */
  function policy() {
    return {
      portRange: [range.start, range.end],
      publicBind,
      publicHost,
      channelMiBPerMinute: channelBudgetBytes
        ? Math.round(channelBudgetBytes / 1024 / 1024)
        : 0,
      adminConfigured: Boolean(adminToken),
      stateFile,
    }
  }

  // 穿透通道自己的心跳：中继房间的 ws 心跳只遍历 wss.clients，不会碰到这里的 socket。
  heartbeat = setInterval(() => {
    for (const channel of channels.values()) {
      if (channel.socket.readyState !== 1) continue
      if (channel.alive) {
        channel.alive = false
        try {
          channel.socket.ping()
        } catch {
          // ignore
        }
        // 应用层心跳：本机靠它判断中继还活着（ws 协议层的 ping 在浏览器/插件那一侧拿不到事件）。
        if (channel.authed) sendFrame(channel, { type: 'tunnel.ping', t: Date.now() })
        continue
      }
      channel.missed += 1
      if (channel.missed >= HEARTBEAT_MISS_LIMIT) {
        try {
          channel.socket.terminate()
        } catch {
          // ignore
        }
        closeChannel(channel, 'heartbeat-timeout')
      }
    }
    // 自愈：设备在线、端口已授权，但公网端口没在监听（重连切换、通道交接的瞬间可能这样），
    // 补绑一次。按还在线的通道声明来找 owner：channelByKey 缺项时顺手修回来，
    // 不然一次交接疏漏就会让公网端口一直没人重新监听。
    for (const record of records.values()) {
      if (record.status !== 'approved') continue
      const key = recordKey(record.clientId, record.publicPort)
      let owner = channels.get(channelByKey.get(key))
      if (!owner || owner.closed) {
        owner = liveClaimant(record.clientId, record.publicPort, '')
        if (!owner) continue
        channelByKey.set(key, owner.id)
      }
      if (listeners.has(record.publicPort)) continue
      // 端口绑不上（被占、权限不够）重试没用，继续记着；证书文件暂时读不到
      // （续期同步还没落盘）可以重试，不然一次读错就永久卡在错误态。
      const lastError = listenerErrors.get(record.publicPort) || ''
      if (lastError && !lastError.startsWith('tls-cert')) continue
      void ensureListener(record)
    }
  }, HEARTBEAT_MS)
  heartbeat.unref?.()

  // 证书文件检测：与心跳分开的定时器，续期后最多等一个周期就换成新证书。
  const tlsWatch = setInterval(() => {
    void reloadTunnelTlsIfChanged()
  }, tlsReloadMs)
  tlsWatch.unref?.()

  function close() {
    clearInterval(heartbeat)
    clearInterval(tlsWatch)
    for (const channel of [...channels.values()]) closeChannel(channel, 'shutting down')
    for (const port of [...listeners.keys()]) closeListener(port)
  }

  return {
    role: TUNNEL_ROLE,
    maxPayload: MAX_FRAME_BYTES,
    handleConnection,
    handleAdmin,
    consolePage,
    policy,
    overview,
    summary,
    close,
    // 测试与运维排查看状态用
    _debug: { records, channels, listeners, listenerTls, streams, range, stateFile, publicBind },
  }
}
