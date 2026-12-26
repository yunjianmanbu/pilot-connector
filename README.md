# Pilot Connector

**English** | [中文](README.zh-CN.md)

[![CI](https://github.com/yunjianmanbu/pilot-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/yunjianmanbu/pilot-connector/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/yunjianmanbu/pilot-connector?color=blue)](https://github.com/yunjianmanbu/pilot-connector/releases)
[![Discussions](https://img.shields.io/badge/discussions-open-2ea44f.svg)](https://github.com/yunjianmanbu/pilot/discussions)

**Website & installers:** <https://pilot.medpilot.cc/#connector-download> — screenshots, demo video and every download.

**Changelog:** [CHANGELOG.md](CHANGELOG.md) — what changed in each release, newest first.

A blind cloud relay for piloting your phone. It forwards WebSocket frames by room only — it never
stores messages and never holds the end-to-end keys.
**The project runs one shared relay for trying it out** — `wss://pilot.medpilot.cc/connector`, on
the same server as the project website, capacity-capped and with no stability guarantee. For anything
long-lived, deploy your own below.

> **Operators and users:** a relay is for your own devices, or devices you are authorized to control.
> Project policy, prohibited uses, the abuse reporting channel (`[ABUSE]`) and the operator's
> cut-off levers are in [`RESPONSIBLE_USE.md`](../community/RESPONSIBLE_USE.md).

![Pilot Connector in motion: a blind relay, and three ways to run it](docs/social/en/demo.gif)

## Download

- Linux: <https://download.medpilot.cc/pilot/connector/pilot-connector-0.2.3-linux.tar.gz>
- Windows: <https://download.medpilot.cc/pilot/connector/pilot-connector-0.2.3-windows.zip>
- One-line installer: <https://download.medpilot.cc/pilot/connector/install.sh>

Both packages ship `server.mjs`, the `ws` dependency, systemd / nginx samples and the `LICENSE` /
`NOTICE` / `RESPONSIBLE_USE.md` the docs link to; Node.js >= 22.12
is required. Each archive has a matching `.sha256` file so you can verify it after downloading.

## One-line install on a cloud box (Ubuntu / Debian)

Run as root on the server (the domain must already resolve to it, with 80/443 open):

```bash
curl -fsSL https://download.medpilot.cc/pilot/connector/install.sh \
  | sudo bash -s -- --domain relay.example.com --email you@example.com
```

The script will:

1. install Node.js 22.12+ if it is missing;
2. download the connector and verify its SHA-256;
3. create the `pilot` system user, `/opt/pilot-connector` and a systemd service;
4. generate a random WebSocket path and a random admission code, and make nginx proxy that path to `127.0.0.1:8789`;
5. obtain an HTTPS certificate with certbot and print `wss://relay.example.com/c/<random>#k=<code>`.

Paste that **whole** string (including everything after `#k=`) into Pilot under
"Phone connection → Self-hosted relay → Relay address". The UI only shows the endpoint; the code
stays in settings so screenshots and logs cannot leak it.

`RELAY_ACCESS_STRICT` starts at `0`: the code is only counted, not enforced, until every device
has been updated.

Without a domain you can start it locally first:

```bash
curl -fsSL https://download.medpilot.cc/pilot/connector/install.sh | sudo bash
```

Then terminate TLS yourself with nginx / Caddy and configure `wss://.../c/<random>#k=<code>`.

## Start manually

![Three ways to run the connector](docs/diagrams/en/deploy.png)

```bash
npm install --omit=dev
PORT=8789 BIND=127.0.0.1 WS_PATH=/c/9f3a2c7e18b46d05af3c72e95d1406b8 \
  RELAY_ACCESS_KEYS=home:7d1c9e04aa0b4f1e8c2d5b6a7f8091c3 node server.mjs
```

Health check: `curl http://127.0.0.1:8789/healthz`

Regression for the abuse cut-off controls (run `npm install` first):

```bash
npm test    # 12 cases: per-source cap, IP blocklist, failed handshake, cap disabled, admission code
```

Environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8787` | Listening port (the installer defaults to `8789`) |
| `BIND` | `127.0.0.1` | Listening address; bind to loopback and let nginx proxy to it |
| `WS_PATH` | `/connector` | WebSocket upgrade path. The installer generates `/c/<32 hex>` so scanners cannot find the entry point |
| `HOST_GRACE_MS` | `30000` | Grace period that keeps the phone connection after the desktop drops |
| `MAX_CONNECTIONS_PER_IP` | derived (64–512) | Concurrent connections allowed from one source address (`0` disables the cap). The default is computed from this machine's resources; see "Channel capacity" below |
| `MAX_ROOMS` | derived | Concurrent rooms (channels). An explicit value can only lower it — asking for more than the budget is clamped to the budget |
| `RELAY_MEMORY_BUDGET_MB` | auto (≤512) | Upper bound for channel memory: 20% of free memory, capped at 512 MiB; the 64 MiB process baseline is deducted before rooms are counted |
| `RELAY_BLOCK_IPS` | empty | Comma-separated source addresses to refuse at the upgrade stage |
| `RELAY_ACCESS_KEYS` | empty | L1 admission codes as `id:secret` (secret at least 16 chars), comma-separated. The id is what lets you revoke one device |
| `RELAY_ACCESS_STRICT` | `0` | `0` only counts code-less connections in `/healthz.access.anonymous` and logs one line; `1` answers `4009` instead. Setting `1` without any keys makes the connector refuse to start |
| `TURN_SHARED_SECRET` | empty | Shared secret for short-lived TURN credentials (same value as coturn's `static-auth-secret`). Empty = no TURN, `/turn-credentials` answers 404 |
| `TURN_HOST` | empty | Public address or domain of the relay host, used for the default `stun:<host>:3478` and `turn:<host>:3478?transport=udp` entries |
| `TURN_URLS` | derived from `TURN_HOST` | Comma-separated ICE server list; when set, `TURN_HOST` is ignored |
| `TURN_TTL_SECONDS` | `600` | Lifetime of a temporary account, clamped to 60–3600 |
| `TURN_CREDENTIALS_PER_MINUTE` | `20` | Credentials one source may take per minute (public endpoint; leaving it open turns the relay into free bandwidth); `0` disables |

### TURN credentials (WebRTC remote desktop)

`GET /turn-credentials` issues a one-time account using the same scheme as coturn's
`use-auth-secret`: `username = "<expiry unix seconds>:<12 hex chars>"` and
`credential = base64(HMAC-SHA1(secret, username))`. The relay stores nothing; expiry is
checked by coturn from the timestamp inside the username. Response:

```json
{ "ok": true, "urls": ["stun:relay.example.com:3478"], "username": "1790000000:a1b2c3d4e5f6", "credential": "…", "ttl": 600 }
```

Without `TURN_SHARED_SECRET` the endpoint answers 404; with a secret but neither `TURN_URLS`
nor `TURN_HOST` it answers 503. On the coturn side set `use-auth-secret`, the same
`static-auth-secret`, `external-ip` pointing at the public address (required behind NAT), and
a narrow relay port range (`min-port` / `max-port`).

### Channel capacity

How many channels the relay opens is not a copied default: it is computed from **this machine's
resources** at startup (`capacity.mjs`).

| Bound | Rule | medpilot.cc (2 vCPU / 3.6 GB, 2026-11-30) |
| --- | --- | --- |
| Memory | 20% of free memory, capped at 512 MiB; 64 MiB of process baseline is deducted first, then 24 KiB per room (24,027 B measured) | 256 MiB pinned → 192 MiB after baseline → 8192 rooms |
| File descriptors | Half of the process `nofile`, 3 per room | systemd's default soft limit of 1024 → only 170 rooms; `LimitNOFILE=65535` in the unit → 10922 |
| CPU | 5000 rooms per core (idle sockets barely cost CPU; forwarding does) | 2 cores → 10000 rooms |

Production pins the relay to a 256 MiB memory ceiling (`RELAY_MEMORY_BUDGET_MB=256`, about 10% of the
2.6 GB available), so the smallest of the three gives **`MAX_ROOMS=8192`, `MAX_CONNECTIONS_PER_IP=104`**:

```
capacity rooms=8192 perIp=104 evict=lru memory=256MiB fd=32767 (limits: memoryRooms=8192 fdRooms=10922 cpuRooms=10000)
```

Why each bound lands there:

- **Memory**: the box has only 63 MiB of swap left, so the budget is pinned to 256 MiB instead of
  following a momentary `os.freemem()`. 8192 channels cost about 197 MiB measured, and with the 67 MiB
  baseline the process stays around the budget, leaving nginx and the site on the same host untouched.
- **File descriptors**: systemd's default soft limit is 1024, which would cap the relay at 170 channels;
  the unit written by `install.sh` therefore sets `LimitNOFILE=65535` (a per-process limit, so it takes
  nothing away from nginx or SSH). Node has no `process.getrlimit`, so the relay reads `/proc/self/limits`
  and reports the 32767 that actually applies instead of a 8192 fallback.
- **CPU**: 2 cores allow 10000, so memory — not CPU — is what actually holds this box back.

The unit also carries a cgroup backstop: `MemoryHigh=256M`, `MemoryMax=384M`. The budget above covers
room memory the relay accounts for itself; this layer covers a leak — only the relay process gets
killed, so the 63 MiB of remaining swap cannot pull nginx and the site into the same OOM hole.

The reverse proxy on the same host has to be counted too (no `limit_conn`, `worker_connections 51200`
× 2 workers): 8192 channels are 16384 client connections plus 16384 upstream ones at nginx — about 32%
of the connection budget and roughly 260 MiB extra. Together with the relay's own 256 MiB that stays
inside the 2.5 GB available on this box, so opening the relay capacity does not cost the site on the
same machine.

An explicit `MAX_ROOMS` / `MAX_CONNECTIONS_PER_IP` can only **lower** the value: anything above the
budget is clamped and flagged in the startup log and in `capacity.clamped`. To genuinely raise it,
use a bigger box or raise `RELAY_MEMORY_BUDGET_MB` (that one only touches the memory budget, so it
still cannot squeeze nginx, the site or SSH on the same host). `MAX_CONNECTIONS_PER_IP=0` keeps its
old meaning and disables the per-address cap.

### Full relay: release the least recently used, never on a clock

A channel is never dropped because of its age: there is no "idle for N days" timer and no such
environment variable. Release happens only when there is genuinely no free slot (rooms hit
`MAX_ROOMS`, or one source hits `MAX_CONNECTIONS_PER_IP`):

- The **least recently used** channel goes first (earliest `lastActiveAt`); a channel that was just
  created or just forwarded a frame sorts behind it.
- Use is measured in **application frames** (`relay.frame` / `relay.send` / the phone's `ping`). A ws
  heartbeat only proves the socket is alive, so it does not refresh the clock — a channel that sat
  idle for a week is simply the least recently used one.
- Rooms full: the oldest room is released, both ends get `relay.error` plus close code `4006`, and
  the new room is refused (`4009 connector busy`) only when every room is in use.
- One source full: the oldest socket of that address is released first; if it is still full the
  upgrade is dropped.
- Eviction happens **only under pressure** — nobody is disconnected on a schedule — and
  `/healthz.evicted` reports cumulative counts (`rooms` / `sockets`) without any room identifiers.
  `capacity.evictPolicy` is always `lru`; `capacity.oldestIdleMs` is observation only and decides
  nothing.

### Traffic gates: the relay is not free storage

The relay exists for messages, photos and backups between a paired desktop and phone — not as a free
file host. Since 0.4.0 four gates apply. The defaults are deliberately conservative and a self-hoster
can raise them or turn them off with environment variables (in the unit file or on the command line):

| Gate | Default | Variable | What happens when exceeded |
| --- | --- | --- | --- |
| Frame size | 1 MiB | `RELAY_MAX_FRAME_BYTES` | ws `maxPayload` closes the socket with `1009` |
| Bytes per room | 64 MiB/minute | `RELAY_ROOM_MB_PER_MIN` | `relay.error` + `4010` on that connection |
| Bytes per source | 128 MiB/minute | `RELAY_IP_MB_PER_MIN` | Same, keyed by client IP (last `X-Forwarded-For` entry behind a proxy) |
| Handshake deadline | 15 s | `RELAY_AUTH_TIMEOUT_MS` | A socket that never sends `relay.hello` is closed with `4008` |
| Frames per connection | 900/minute | `RELAY_MAX_MESSAGES_PER_MINUTE` | Socket closed with `4008` (`rate limit`); 0 disables this gate, byte gates still apply |

Why it is shaped this way:

- **It limits rate, not total volume.** The phone splits file transfers into 128 KiB chunks
  (`pilot-link/lib/files.js`), about 175 KiB after base64, so 1 MiB per frame is generous for real use.
  What has to be stopped is pushing a large file out as ten thousand small frames. 64 MiB/minute is
  roughly 1 MiB/s — a 100 MB file still takes 90 seconds, while a hostile source can take at most
  2 MiB/s and cannot squeeze the co-located nginx and site out of bandwidth.
- **Five overruns from one source in one window pauses that source for 30 minutes**, dropped at the
  upgrade stage before a WebSocket exists. A script retrying with different tuning only locks itself
  out; a real user waits at most one accounting window.
- **The pending queue also has a byte cap** (256 KiB). Without it, 32 frames × 1 MiB was a 32 MiB
  memory opening per room while the desktop is offline.
- Send `0` to disable a dimension (reasonable when you self-host for yourself). `/healthz.policy` then
  shows 0 for it.
- `/healthz` gained two sections: `policy` (the gate values in effect) and `abuse` (`bandwidth` /
  `banned` / `authTimeout` / `pendingDropped` / `bannedSources` counters) so you can tell whether
  someone is using your relay as bandwidth.

```bash
# Self-hosted and you do want large transfers: widen the rate gates (the frame cap stays on)
RELAY_ROOM_MB_PER_MIN=2048 RELAY_IP_MB_PER_MIN=4096 node server.mjs
```

On the client side a `4010` arrives as `relay.error` with a readable reason ("this channel exceeded
64 MiB per minute, use a direct LAN connection for large files"); the phone treats it as a network
interruption and backs off, so it does not hammer the gate in a retry loop.

## Admission code and random path

Once a public relay URL ends up in a blog post or a group chat, the realistic risk is not an
intruder — it is the relay becoming free bandwidth. 0.2.3 adds an **L1 admission code** and keeps it
deliberately weak:

- The connection string looks like `wss://relay.example.com/c/9f3a…#k=home:7d1c9e04…`. Both the
  random path and the random code are generated by `install.sh` / `install.ps1`, which print the
  whole string.
- The code travels in the `access` field of `relay.hello`. It never enters the URL path and never
  enters the E2E layer. The relay checks it **before creating a room**, so a bad code does not even
  leave an empty room behind.
- It does not encrypt anything (E2E does) and it cannot stop someone forwarding the whole
  connection string. What it stops is "scan the address and use it". Anything stronger means
  accounts and device enrolment, which is the wrong weight for a self-hosted relay.
- Roll out through `RELAY_ACCESS_STRICT`: configure codes but leave them unenforced first and watch
  `access.anonymous` in `/healthz`, then flip to `1` once every device is updated.

```bash
# Two codes. Delete the desk entry later to revoke only that device.
RELAY_ACCESS_KEYS="home:$(openssl rand -hex 24),desk:$(openssl rand -hex 24)" \
RELAY_ACCESS_STRICT=1 PORT=8789 node server.mjs
```

Rotation: change `RELAY_ACCESS_KEYS`, restart the connector, then paste the new connection string
into the desktop again. The old code stops working immediately; existing phones get `4009` on their
next reconnect and the app tells the user to rescan.

| `relay.hello`: every field is client-chosen | The refusal happens before anything is allocated |
| --- | --- |
| ![Hello fields](docs/diagrams/en/relay-admission-open.png) | ![Refusal order](docs/diagrams/en/relay-admission-order.png) |

| A ticket: four fields and one HMAC | The secret sits in the URL fragment |
| --- | --- |
| ![Ticket](docs/diagrams/en/relay-admission-ticket.png) | ![URL](docs/diagrams/en/relay-admission-url.png) |

## Connection recovery

When the desktop relay socket drops briefly, the connector does not kick the phone immediately: it
keeps the phone WebSocket for the grace period, answers the phone's heartbeats on the desktop's
behalf, and waits for the desktop to rejoin the same room. The desktop may send a stable
`hostInstance` in `relay.hello`; the same value means the same process reconnecting, so the phone
connection resumes seamlessly, while a different value (desktop rebooted) makes the connector have
the phone re-handshake instead of leaving a fake-online connection behind. Business frames during
the grace period are dropped, and only `hello` / `hello.proof` / `pair.join` are buffered, so a
command is never executed after the phone has already timed out.

## Windows

Unzip and run in that directory:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The script will:

1. check for Node.js 22.12+;
2. generate `run-connector.cmd`;
3. create a scheduled task `PilotConnector` that starts at user logon;
4. health-check `http://127.0.0.1:8789/healthz`.

Windows also needs a reverse proxy for `wss://` (nginx / Caddy / IIS all work); then put
`wss://your-domain/connector` into Pilot. To uninstall:

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

## systemd

```bash
useradd --system --home /opt/pilot-connector --shell /usr/sbin/nologin pilot
mkdir -p /opt/pilot-connector
cp server.mjs package.json /opt/pilot-connector/
cd /opt/pilot-connector && npm install --omit=dev
cp deploy/pilot-connector.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now pilot-connector
```

The service runs as the `www` user on `127.0.0.1:8789` by default. If you use another user or path,
update the service file accordingly. The one-line installer generates a variant that runs as the
`pilot` user.

## nginx

Add this to the HTTPS server block (see `deploy/nginx-connector.conf` for the full sample):

```nginx
location = /connector {
    proxy_pass http://127.0.0.1:8789;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering off;
    access_log off;
}
```

## Configure it in Pilot

Open "Phone connection" on the desktop, fill `wss://your-domain/connector` into "Self-hosted relay"
and save. Saving drops the old relay room, and the next pairing QR code uses the new address. Leave
it empty to connect over the local network only.

You can also override it with an environment variable (takes precedence over the setting):

```bash
PILOT_RELAY_URL=wss://relay.example.com/connector
```

## Security model

- The connector only forwards ciphertext; pairing tokens and phone session keys never cross the
  server in plaintext.
- Frame contents are not logged; only runtime state such as connection counts is kept.
- At most 4 phones per room; 1 MiB per frame, 64 MiB/minute per room and 128 MiB/minute per source
  (overruns close the connection with `4010`); a socket that does not complete the handshake within
  15 seconds is closed with `4008`; five overruns from one source in one window pause that source for
  30 minutes (see "Traffic gates" above).
- Room keys are generated on the desktop and handed over through a one-time QR code; the connector
  only enforces room isolation.

## Abuse handling for relay operators

The connector cannot see what a room is transferring — that is the point of a blind relay. So
operator-side abuse handling is deliberately **coarse**: cut the source off, never inspect the traffic.

1. Watch `/healthz`: it reports `sources` (distinct addresses currently connected) next to
   `rooms` / `hosts` / `phones`. An address holding many rooms with no phones, or a source count that
   climbs while `phones` stays flat, is the usual signature.
2. `MAX_CONNECTIONS_PER_IP` stops one machine from opening thousands of sockets. Behind nginx or
   Caddy the limit counts the last `X-Forwarded-For` entry and the proxy must forward it (both sample
   configs do). A direct, non-loopback connection is counted by its own address.
3. To cut an address off, add it to `RELAY_BLOCK_IPS` and restart — `/healthz` then reports
   `blockedSources`. Keep the list in your deployment config, not in an ad-hoc shell variable.
4. **The half that needs no operator is built in**: in `/healthz.abuse`, a climbing `bandwidth` means
   someone crossed a rate gate (already disconnected), `banned` / `bannedSources` means a source kept
   overrunning and is paused for 30 minutes, and `authTimeout` means someone is opening sockets
   without handshaking to burn file descriptors. Any of these non-zero is worth a look at the source
   address.
5. Keep the access log you need to identify sources, but **do not** start logging frame payloads to
   investigate. Doing so breaks the blind-relay promise for every other user of that relay and moves
   you into "holding users' data" territory.
6. What this cannot do: it cannot stop someone running their own relay or a self-compiled client.
   The project policy, reporting channel and response commitments are in
   [`RESPONSIBLE_USE.md`](../community/RESPONSIBLE_USE.md).

## License

[Apache License 2.0](LICENSE). Self-hosting or commercially hosting a relay needs no extra
permission and no publication of your modified source — keep [`NOTICE`](NOTICE) and you are done.
