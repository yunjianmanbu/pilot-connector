/**
 * 中继的通道预算。
 *
 * 「还能开多少条通道」不该照抄一个默认值：同一份 server.mjs 会跑在 1 核 1G 的
 * 小机器，也会跑在 8 核 16G 的机器上，还要和同机的 nginx、站点、SSH 共处。
 * 这里按本机 CPU 核数、空闲内存、单进程 fd 上限算出一个保守预算，作为
 * MAX_ROOMS / MAX_CONNECTIONS_PER_IP 的硬顶：
 *
 *   - 内存：只用空闲内存的 20%，且不超过 512 MiB，剩下的留给同机其他服务；
 *   - fd：单进程 nofile 的一半（另一半留给日志、上游、突发），每房间按 3 个算；
 *   - CPU：每条常驻连接空闲时几乎不耗 CPU，按每核 5000 条估转发能力。
 *
 * 运维用环境变量显式指定时只能往下调，超过预算会被夹回预算值并在启动日志与
 * /healthz.capacity.clamped 里标出来——「开放通道」不能以挤占服务器其他资源为代价。
 */

import os from 'node:os'
import { readFileSync } from 'node:fs'

/** 一个房间（电脑 + 手机两条 ws 连接、两个缓冲、房间对象本身）的粗估内存开销。
 * 实测（Node 22）：500 个「host + 1 phone」双连接房间让中继 RSS 从 49.8 MiB 涨到
 * 61.3 MiB，即 24,027 B/房间（tmp/relay-rss-probe.mjs），与这里取 24 KiB 基本一致。
 * 改小这个值等于把内存预算卖给运维的假设，上线前必须重跑那个探针。 */
export const PER_ROOM_BYTES = 24 * 1024
/** 一个房间占用的 fd 数：host、phone，外加一条余量。 */
export const PER_ROOM_FDS = 3
/** 每核可承载的常驻房间数（空闲连接只吃心跳，转发才是主要开销）。 */
export const PER_ROOM_CPU_UNITS = 5_000
/**
 * Node 进程自身的基线内存（V8 堆、ws 模块、监听器），不随房间数变化。
 * 实测空载 RSS 约 50–67 MiB（tmp/relay-rss-probe.mjs 的 baseMiB 与生产 /healthz.rssMiB），
 * 所以预算里先扣掉它，剩下的才是能分给房间的额度；小预算的机器只扣 25%。
 */
export const BASE_RSS_MIB = 64

const DEFAULT_MEMORY_CAP_MIB = 512
const MIN_MEMORY_BUDGET_MIB = 64
const MIN_MEMORY_SHARE = 0.2
const MAX_ROOMS_HARD_CAP = 50_000
const MIN_PER_IP = 64
const MAX_PER_IP = 512

function toPositive(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 读单进程 fd 上限。Node 没有 process.getrlimit（实测 v22 上为 undefined），
 * 所以 POSIX 上直接读 /proc/self/limits 的 "Max open files" 第一列；读不到
 * （macOS / Windows）返回 0，由调用方退回落默认值。
 */
function readNofile() {
  try {
    const limit = process.getrlimit?.('nofile')
    const soft = Number(limit?.soft)
    if (Number.isFinite(soft) && soft > 0) return soft
  } catch {
    // fall through to /proc
  }
  try {
    const text = readFileSync('/proc/self/limits', 'utf8')
    const line = text.split('\n').find((row) => row.startsWith('Max open files'))
    const soft = Number(String(line || '').slice('Max open files'.length).trim().split(/\s+/)[0])
    return Number.isFinite(soft) && soft > 0 ? soft : 0
  } catch {
    return 0
  }
}

/**
 * @param {object} [options]
 * @param {number} [options.cpus] 显式核数（默认 os.cpus().length）
 * @param {number} [options.freeMemBytes] 显式空闲内存（默认 os.freemem()）
 * @param {number} [options.nofile] 显式 fd 上限（默认读 getrlimit）
 * @param {number|string} [options.requestedRooms] 运维指定的房间上限，0/空 = 用预算
 * @param {number|string} [options.requestedPerIp] 运维指定的每 IP 上限；`0` = 关闭上限
 * @param {number|string} [options.memoryBudgetMiB] 运维指定的内存预算（默认自动）
 * @returns {{
 *   maxRooms: number, maxPerIp: number,
 *   memoryBudgetMiB: number, fdBudget: number, cpuRooms: number,
 *   memoryRooms: number, fdRooms: number, perRoomBytes: number,
 *   requestedRooms: number, requestedPerIp: number|null,
 *   clamped: { rooms: boolean, perIp: boolean },
 * }}
 */
export function planCapacity(options = {}) {
  const cpus = toPositive(options.cpus) || Math.max(1, os.cpus().length)
  const freeMemBytes = toPositive(options.freeMemBytes) || os.freemem()
  const nofile = toPositive(options.nofile) || readNofile()

  const roomsRaw = Number(options.requestedRooms)
  const requestedRooms = Number.isFinite(roomsRaw) && roomsRaw > 0 ? Math.floor(roomsRaw) : 0
  const perIpRaw =
    options.requestedPerIp === undefined || options.requestedPerIp === null || options.requestedPerIp === ''
      ? null
      : Number(options.requestedPerIp)
  const requestedPerIp = Number.isFinite(perIpRaw) && perIpRaw >= 0 ? Math.floor(perIpRaw) : null

  // 内存：空闲内存的一部分，封顶 512 MiB，避免把同机的站点挤进 swap。
  const autoMemoryMiB = Math.floor((freeMemBytes / 1024 / 1024) * MIN_MEMORY_SHARE)
  const memoryCap = toPositive(options.memoryBudgetMiB) || DEFAULT_MEMORY_CAP_MIB
  const memoryBudgetMiB = Math.min(
    memoryCap,
    Math.max(MIN_MEMORY_BUDGET_MIB, autoMemoryMiB || MIN_MEMORY_BUDGET_MIB)
  )
  const memoryRooms = (() => {
    // 先扣掉进程基线：预算 64 MiB 的机器只扣 25%，256 MiB 及以上才扣满 64 MiB。
    const baseMiB = Math.min(BASE_RSS_MIB, memoryBudgetMiB * 0.25)
    const forRoomsMiB = Math.max(1, memoryBudgetMiB - baseMiB)
    return Math.floor((forRoomsMiB * 1024 * 1024) / PER_ROOM_BYTES)
  })()

  const fdBudget = nofile ? Math.floor(nofile / 2) : 8_192
  const fdRooms = Math.floor(fdBudget / PER_ROOM_FDS)

  const cpuRooms = Math.max(200, Math.floor(cpus * PER_ROOM_CPU_UNITS))

  const budgetRooms = Math.max(1, Math.min(memoryRooms, fdRooms, cpuRooms, MAX_ROOMS_HARD_CAP))
  const maxRooms = requestedRooms ? Math.min(requestedRooms, budgetRooms) : budgetRooms

  // 每 IP：默认取房间上限的约 1/78（留出足够多来源并存），向下取整到 8 的倍数，夹在 64..512。
  const autoPerIp = Math.min(
    MAX_PER_IP,
    Math.max(MIN_PER_IP, Math.floor(maxRooms / 78 / 8) * 8)
  )
  let maxPerIp
  if (requestedPerIp === 0) {
    // 显式 0 保持旧语义：关闭按来源地址的上限。
    maxPerIp = 0
  } else if (requestedPerIp && requestedPerIp > 0) {
    maxPerIp = Math.min(requestedPerIp, Math.max(MIN_PER_IP, maxRooms))
  } else {
    maxPerIp = autoPerIp
  }

  return {
    maxRooms,
    maxPerIp,
    memoryBudgetMiB,
    fdBudget,
    cpuRooms,
    memoryRooms,
    fdRooms,
    perRoomBytes: PER_ROOM_BYTES,
    requestedRooms,
    requestedPerIp,
    clamped: {
      rooms: Boolean(requestedRooms) && requestedRooms > budgetRooms,
      perIp: Boolean(requestedPerIp) && requestedPerIp > maxRooms,
    },
  }
}

/** 一行启动日志，方便在 /var/log 里核对「这台机器开了多少通道、依据是什么」。 */
export function describeCapacity(plan) {
  const perIp = plan.maxPerIp ? plan.maxPerIp : 'off'
  return (
    `capacity rooms=${plan.maxRooms} perIp=${perIp} evict=lru ` +
    `memory=${plan.memoryBudgetMiB}MiB fd=${plan.fdBudget} ` +
    `(limits: memoryRooms=${plan.memoryRooms} fdRooms=${plan.fdRooms} cpuRooms=${plan.cpuRooms})`
  )
}
