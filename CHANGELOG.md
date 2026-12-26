# Changelog

Every published version of Pilot Connector, the self-hosted blind relay between a desktop and a
phone. It forwards WebSocket frames by room only: it never stores messages and never holds the
end-to-end keys.

**The project runs one capped shared relay you can try** (`wss://pilot.medpilot.cc/connector`, no
stability guarantee). For long-term cross-network use, deploy your own.

This file is maintained by hand: add an entry at the top when a version ships. Older history lives on
the [Releases page](https://github.com/yunjianmanbu/pilot-connector/releases) and on the website
(<https://pilot.medpilot.cc/>).

Chinese version: [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/). Every entry needs Node.js >= 22.12.

## [0.6.0] - 2026-12-24

### Added

- **TURN credentials endpoint** `GET /turn-credentials`: issues short-lived accounts for the
  WebRTC remote desktop, using the same scheme as coturn's `use-auth-secret`
  (`username = "<expiry>:<random id>"`, `credential = base64(HMAC-SHA1(secret, username))`).
  Gated by `TURN_SHARED_SECRET`; empty means 404, so existing deployments do not change.
  Capped at 20 credentials per source per minute (`TURN_CREDENTIALS_PER_MINUTE`).
- `TURN_HOST` / `TURN_URLS` / `TURN_TTL_SECONDS` environment variables, wired into install.sh
  and the systemd unit.

### Documentation

- README (zh/en) gains the TURN variable table and coturn setup notes;
  `deploy/nginx-connector.conf` and the nginx config install.sh writes both get a
  `/turn-credentials` location.

## [0.5.0] - 2026-12-14

### Added

- **9-digit unique-code rooms**: the desktop's remote-connect screen now pairs with a 9-digit
  unique code plus a 6-character password that rotates every 5 minutes. The unique code is the
  relay room name, and a phone joins that room using the code itself as the key (ordinary rooms
  still require the room key to match).
- **Host protection for unique-code rooms**: when a room already has a desktop online, only a
  reconnect from the same desktop instance (matching `hostInstance`) may replace the old socket.
  Any other connection — including someone with only the code claiming to be the host with a
  self-chosen key — receives a non-fatal `relay.error`; the existing desktop and phone channel
  keeps working and established connections are not interrupted.

### Changed

- **No more time-based disconnects: the relay now evicts least recently used.** A channel is kept no
  matter how long it has existed — there is no "idle for N days" timer. Only when rooms or the
  per-source connection cap is actually exhausted does the relay release the channel with the
  earliest `lastActiveAt` (rooms and per-IP sockets follow the same rule); anything just created or
  just fed a frame sorts behind it.
- **`RELAY_STALE_DAYS` removed**: no day-based threshold env var, no `staleDays` in the capacity
  budget, and the startup log line reads `evict=lru` instead of `stale=7d` (`install.sh` no longer
  writes it into the unit).
- `/healthz` always reports `capacity.evictPolicy: 'lru'` with `evicted.rooms` / `evicted.sockets` as
  cumulative counts; `capacity.oldestIdleMs` is observation only and decides nothing.

## [0.4.0] - 2026-11-30

### Added

- **Traffic gates: the relay is not a free file host.** Four configurable gates, all on by default:
  1 MiB per frame (`RELAY_MAX_FRAME_BYTES`, ws `maxPayload` closes with `1009`), 64 MiB/minute per
  room (`RELAY_ROOM_MB_PER_MIN`), 128 MiB/minute per source address (`RELAY_IP_MB_PER_MIN`), and a
  15-second handshake deadline (`RELAY_AUTH_TIMEOUT_MS`, close code `4008`). Rate overruns get
  `relay.error` plus `4010` with a message naming the dimension and the MiB/minute, and point large
  transfers at a direct LAN connection. The gates limit **rate, not total volume**: the phone splits
  file transfers into 128 KiB chunks, so 1 MiB per frame is roomy for real traffic.
- **Overrun ban**: five overruns from one source within an accounting window pause that source for
  30 minutes, dropped at the upgrade stage before a WebSocket exists, so a script that keeps
  retrying with different tuning only locks itself out.
- **Byte cap on the pending queue**: while the desktop is offline, queued control frames are bounded
  by 256 KiB in addition to the frame count — 32 frames × 1 MiB was a 32 MiB opening per room.
- `/healthz` gained `policy` (the four gates in effect) and `abuse` (`bandwidth` / `banned` /
  `authTimeout` / `pendingDropped` / `bannedSources`); the startup log prints one line of gate values.

### Changed

- `install.sh` passes the four gate variables into the unit file (omitted when empty, so
  `server.mjs` keeps its default and logs it) and lists them in `--help`.
- Forwarding path, blind-relay promise, room isolation and the protocol are unchanged; neither the
  phone nor the desktop needs an update (`4010` is handled as an ordinary network interruption).

### Fixed

- The env-var reader defaulted wrongly once: `Number(undefined)` is `NaN`, the resulting 0 counted as
  "explicitly disabled", and the gate silently became "every frame over budget". It now checks for
  empty input and separates `0 = off` from "unset/invalid = default".
- `flushPending` cleared the queue array it was about to send, so frames queued while the desktop was
  offline were never delivered after it reconnected.

## [0.3.0] - 2026-11-30

### Added

- **Channel capacity derived from the machine**: the new `capacity.mjs` computes the room cap and
  the per-source cap at startup from CPU cores, free memory and the process `nofile` limit, and takes
  the smallest of the three. On a 2 vCPU / 3.6 GB box with a 256 MiB budget (64 MiB process baseline
  deducted first) that yields `MAX_ROOMS=8192` and `MAX_CONNECTIONS_PER_IP=104` instead of a guessed
  default. Node has no `process.getrlimit`, so the fd limit is read from `/proc/self/limits`.
- **Release channels idle for seven days first**: when the relay is full (rooms or one source), it
  releases channels with no business traffic for `RELAY_STALE_DAYS` (default 7) before refusing a new
  one. The clock follows application frames; heartbeats do not count.
- `/healthz` reports `capacity` (caps, budget, longest idle, whether a value was clamped) and
  `evicted` (cumulative rooms/sockets released), with no room identifiers.

### Changed

- An explicit `MAX_ROOMS` / `MAX_CONNECTIONS_PER_IP` can only lower the value: anything above the
  machine budget is clamped and flagged in the startup log and in `capacity.clamped`. To open more
  channels, use a bigger box or raise `RELAY_MEMORY_BUDGET_MB`. `MAX_CONNECTIONS_PER_IP=0` keeps its
  meaning of disabling the cap.
- The unit written by `install.sh` now sets `LimitNOFILE=65535` (the default soft limit of 1024 would
  cap the relay at 170 channels) plus `MemoryHigh=256M` / `MemoryMax=384M`: a cgroup backstop so a leak
  can only kill the relay itself instead of dragging nginx and the site on the same host into OOM.
  Both limits apply to the relay process alone and take nothing from other services.
- The startup log gained one line with the capacity reasoning, so an operator can see whether memory,
  fds or CPU reached its ceiling first.
- The forwarding path, the blind-relay promise and the protocol are unchanged.

## [0.2.3] - 2026-11-20

### Added

- **L1 admission code and random connection path.** The installer generates a `home:<random>`
  admission code and a `/c/<random>` path and prints the whole connection string.
- The relay verifies the code before creating a room and rejects a bad one with `4009`; `/healthz`
  exposes `anonymous` and `rejected` counters.

### Changed

- `RELAY_ACCESS_STRICT` defaults to `0`, which records code-less connections without refusing them.
  Switch it to `1` once every client has updated, so an upgrade cannot lock you out.
- The forwarding path, the blind-relay promise and the protocol are unchanged.

## [0.2.2] - 2026-11-19

### Added

- A per-source connection cap: at most 64 concurrent connections from one address by default, with
  the upgrade refused above it (`MAX_CONNECTIONS_PER_IP`, set `0` to disable).
- A source cut-off switch: addresses listed in `RELAY_BLOCK_IPS` are dropped at handshake.
- `/healthz` reports `sources` and `blockedSources` so an operator can spot a source worth cutting off.

### Changed

- The archives now ship `LICENSE`, `NOTICE` and `RESPONSIBLE_USE.md` inside the package, and the
  links in `README.md` point at those copies instead of the repository root.
- No message storage, no key custody, no protocol change.

## [0.2.1] - 2026-11-19

### Added

- Room-based forwarding with no message storage and no key custody.
- A systemd unit, an nginx reverse-proxy sample and a one-line installer.
- A matching `.sha256` for every archive.
