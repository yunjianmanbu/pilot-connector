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

## [0.7.4] - 2026-12-30

### Added

- **The public access domain is chosen by whoever deploys the relay**: the new `TUNNEL_PUBLIC_HOST`
  environment variable (comma or space separated, several allowed; `https://…/` and `:port` forms are
  tolerated) takes your own public domain. The self-signed certificate SAN picks these domains up, the
  console's policy line names the public domain, and hovering a port number shows the assembled public
  URL. When unset, the console falls back to the page hostname and the certificate SAN only carries the
  local host name and LAN IPv4. Neither the relay nor the plugin hard-codes any domain.

### Fixed

- **An explicitly configured certificate that cannot be read no longer falls back to a self-signed
  one**: with `TUNNEL_TLS_CERT_FILE` / `TUNNEL_TLS_KEY_FILE` set but missing or not valid PEM, that port
  reports a `tls-cert-failed:…` error instead of quietly substituting a generated certificate, and
  nothing is written to the path you pointed at.
- **A renewed certificate now reaches already-listening https ports**: every `TUNNEL_TLS_RELOAD_MS`
  (default 60s) the mtime+size of the certificate files is compared; a change re-reads them and calls
  `setSecureContext` on the live ports, with no relay restart.
- `tls-cert` errors are retried on the heartbeat: once the certificate is synced into place, the next
  heartbeat binds the port again, no manual reconnect needed.

### Changed

- The self-signed certificate SAN now includes the domains from `TUNNEL_PUBLIC_HOST` and `TUNNEL_TLS_DNS`
  in addition to the local host name and IPv4 addresses.

## [0.7.3] - 2026-12-29

### Added

- **Tunnel ports can be served over http or https**: the client sends `tls` (`https` / `http`) on every
  port entry in `tunnel.hello`; the relay terminates TLS on `https` ports and keeps plain TCP for
  `http` ports. No certificate to prepare: on first use for an https port the relay generates a
  self-signed certificate (RSA 2048, SHA-256, SAN with `localhost`, the host name and local IPv4
  addresses) and stores it in `tunnel-tls/self-signed.crt|key` beside the state file, reusing it on
  restart. Point `TUNNEL_TLS_CERT_FILE` / `TUNNEL_TLS_KEY_FILE` at your own PEM files, or change the
  SAN with `TUNNEL_TLS_DNS` / `TUNNEL_TLS_IP`. Flipping a public port between http and https reopens
  the listener without restarting the relay. Older clients that omit `tls` are treated as `http`.
- **The bundled "内网穿透" plugin gained an "开启 https" switch**: when ticked every tunnel address is
  served over `https://`; append `@https` or `@http` to one entry to override it per port, combinable
  with `@独立` and separated by spaces (for example `21083=22@独立 https`).
- **The "pending" and "ports" tables in `/console` now carry a protocol column**, and the desktop
  tunnel status panel labels each port http / https and notes the self-signed certificate.
- Against an older relay that ignores `tls`, the plugin says so in the port status instead of
  leaving the user to believe the traffic is encrypted.

## [0.7.2] - 2026-12-28

### Fixed

- **The relay crashed on startup where interface addresses are unavailable**: `os.networkInterfaces()`
  throws `uv_interface_addresses returned Unknown system error` on some containers / cloud hosts, and
  0.7.1 called it at module top level, so the process exited immediately. A failed lookup now just
  leaves the address empty and no longer affects startup.
- **The public IP stayed empty on hosts in mainland China**: the default probe endpoint changed from
  `api.ipify.org` (often unreachable there) to trying `ip.3322.net`, `myip.ipip.net` and `ifconfig.me`
  in turn, with `api.ipify.org` as the overseas fallback. `RELAY_PUBLIC_IP_PROBE_URL` still pins a
  single endpoint.

## [0.7.1] - 2026-12-28

### Added

- **Every connection in `/console` now shows the device model, IP address, when the connection was
  created and how long it has been up.** Clients report `device: { model, platform, system, app }`
  inside `relay.hello`: Pilot Link sends brand + model, OS version and its app version, the desktop
  sends its hostname, OS and Pilot version. Older clients that send nothing still get a model parsed
  from the WebSocket `User-Agent` (Android WebView / iPhone). The relay only treats these fields as
  display text, never for authentication, and strips control characters before showing them.
- **New「relay host」cards in the console**: public IP (with how it was obtained), version, uptime,
  plus host OS / kernel / architecture / CPU / total memory / Node version. Set `RELAY_PUBLIC_IP` to
  pin the public address; otherwise the relay probes it once at startup (or falls back to the
  interface address).
- Tunnel channel view now also lists the source IP, connection creation time and total connection
  time of each channel.

## [0.7.0] - 2026-12-28

### Added

- **Built-in TLS termination (`tls.mjs`)**: set `TLS_CERT_FILE` / `TLS_KEY_FILE` (or the inline
  `TLS_CERT` / `TLS_KEY` pair) and the relay itself listens on 443 for https / wss://, defaulting to
  `BIND=0.0.0.0` and `PORT=443` — **no nginx required**. Without a certificate nothing changes (plain
  HTTP on `127.0.0.1:8787`, still fine behind a reverse proxy). Setting only half refuses to start.
- `SIGHUP` (`systemctl reload pilot-connector`) re-reads the certificate and swaps it in place, so a
  renewal does not drop established connections.
- `install.sh`: `--domain` + `--email` now installs certbot only, gets the certificate over HTTP-01 and
  lets the relay terminate TLS itself; nginx is no longer installed. New `--tls-cert` / `--tls-key` /
  `--tls-ca` for an existing certificate. Renewals run
  `/etc/letsencrypt/renewal-hooks/deploy/pilot-connector.sh`, which copies the new files and reloads.
  `--no-nginx` is still accepted (nginx is no longer installed by default) for old command lines.
- `install.ps1`: new `-TlsCert` / `-TlsKey`; with a certificate it defaults to port 443 and health-checks
  over https.
- The packaging script now ships `tunnel.mjs`, `console.html` and `tls.mjs`: the first two are imported
  directly by `server.mjs` yet were missing from the archive, so a fresh install crashed on start.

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
