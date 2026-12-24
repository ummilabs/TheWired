# Deploying The Wired

How production is put together and what a deploy actually touches. Host
addresses, credentials and account details are deliberately not in this file;
they live in the private ops runbook.

## Shape

- **Images.** Every push to `main` that passes tests runs
  `.github/workflows/build-images.yml`, which publishes
  `ghcr.io/ummilabs/thewired-{backend,gateway,relay,landing,proxy}:latest`.
  Application code — and the Caddyfile, which is baked into `thewired-proxy` —
  only reaches production through these images.
- **Host.** One Docker host running `docker-compose.prod.yml`. Four things
  live on it and are edited by hand: that compose file, `.env`,
  `deploy/deploy-all.sh` and `caddy-sites/` (host-only Caddy sites, see
  [Edge config](#edge-config-caddy)). They are **not** updated by pulling
  images.
- **Edge.** Caddy (the `proxy` image) terminates TLS for the apex, `api.`,
  `relay.` and `livekit.` hostnames and routes to the containers over the
  compose network. If DNS is behind Cloudflare it must be DNS-only (grey
  cloud): the relay and LiveKit are WebSockets/UDP, and LiveKit media never
  goes through Caddy at all. Its Caddyfile is the one in the image
  ([Edge config](#edge-config-caddy)).

## Routine deploy (code change only)

```bash
./deploy/deploy-all.sh
```

That validates the compose file, pulls the new images and recreates changed
containers. Wait for the `build-images` run on `main` to finish first, or you
pull the previous build.

## Going back to an earlier build

Every image is also tagged with the short id of the commit it was built from;
the tags are on the image's package page on GitHub. To run an older build, name
it in `.env` and deploy again:

```bash
BACKEND_IMAGE_TAG=1a2b3c4   # also GATEWAY_, RELAY_, LANDING_ and PROXY_IMAGE_TAG
```

Set it back to `latest` to follow `main` again. Only the code goes back: a
database migration that ran since then stays, so read what it changed first.

## When `docker-compose.prod.yml` or `.env` changes

Compose forwards only the variables named under each service's
`environment:`. A new backend setting therefore needs **two** things: the
variable added to the compose file, and a value in `.env`. Because the file
on the host is edited in place, the flow is:

1. Make the change in the repo (this file is the reference copy), with a line
   in `.env.production.example`. `pnpm check:env` fails when the two, or the
   code, disagree.
2. Apply the same edit on the host — copy the file over or edit it there.
3. Add any new values to `.env` on the host.
4. `docker compose -f docker-compose.prod.yml config > /dev/null` — a missing
   required variable or a YAML mistake is reported here.
5. `./deploy/deploy-all.sh`.

Keep the repo copy identical to the host copy; drift between them is how
settings silently stop reaching containers.

## Edge config (Caddy)

`services/proxy/Caddyfile` is baked into the `thewired-proxy` image, so a
routine deploy is all it takes to change routes, headers or limits.

**Never bind-mount a host file over `/etc/caddy/Caddyfile`.** Caddy then reads
that file and ignores the one in the image: every later proxy image is pulled,
recreated and changes nothing, with no error anywhere. That is how merged edge
changes (share routes, security headers, the API body cap) once sat
undeployed for months. `deploy/deploy-all.sh` refuses to run while
`docker-compose.prod.yml` has such a mount.

Sites the proxy serves that don't belong in the public Caddyfile go on the
host instead, one file per site:

```
/opt/thewired/caddy-sites/<name>.caddy   →   /etc/caddy/sites/<name>.caddy (read-only)
```

The Caddyfile imports `/etc/caddy/sites/*.caddy` after its snippets, so a site
file can `import security_headers`. An empty or missing folder is fine.

The admin API is off (`admin off`), so Caddy cannot reload in place. After
adding or editing a site file, check it, then restart the proxy (a few seconds
of downtime for every hostname):

```bash
docker compose -f docker-compose.prod.yml run --rm --no-deps --entrypoint caddy \
  proxy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose -f docker-compose.prod.yml restart proxy
```

### Moving off a host Caddyfile mount

If the host's compose file still mounts a whole Caddyfile (`deploy-all.sh`
says so):

1. Wait until the published proxy image contains the `import /etc/caddy/sites/*.caddy`
   line (`docker run --rm --entrypoint cat ghcr.io/ummilabs/thewired-proxy:latest /etc/caddy/Caddyfile`
   after a `pull`).
2. Copy every site block that exists only in the host file into
   `/opt/thewired/caddy-sites/<name>.caddy`. Compare the host file with
   `services/proxy/Caddyfile`: anything else that differs is drift and should be
   resolved in the repo.
3. In the host's `docker-compose.prod.yml`, replace the Caddyfile mount with the
   `./caddy-sites:/etc/caddy/sites:ro` line from the repo copy.
4. `./deploy/deploy-all.sh` (it recreates the proxy because its volumes
   changed), then run the smoke checks below. Keep the old host file as a
   backup until they pass.

## Required variables

Compose refuses to start without these (`${VAR:?}`):

| Variable | Generate with |
|---|---|
| `POSTGRES_PASSWORD` | `openssl rand -hex 32`. Hex, because it goes into a URL: a `/` from `-base64` breaks it |
| `MEILI_MASTER_KEY` | `openssl rand -base64 32` |
| `RELAY_SECRET_KEY` | `openssl rand -hex 32` |
| `PUBLIC_RELAY_URL` | the relay's public `wss://` address — clients sign it when they log in to the relay |
| `TRUSTED_PROXIES` | the proxy's Docker subnet (`docker network inspect thewired_frontend`) — whose `X-Forwarded-For` the gateway believes |
| `MEDIA_TOKEN_SECRET` | `openssl rand -hex 32` — signs protected-music playback tokens; the backend will not mint without it |
| `LIVEKIT_NODE_IP` | the host's public IP — advertised to WebRTC clients; a loopback or container IP breaks every call |
| `LIVEKIT_API_KEY` | any name (e.g. `thewired`) — the token-signing key id, shared by the backend and LiveKit |
| `LIVEKIT_API_SECRET` | `openssl rand -base64 32` — the LiveKit signaling endpoint is public, so this is what stops strangers minting room tokens |

Everything else has a default in the compose file; `.env.production.example`
lists every setting with notes. Nothing secret has a default.

## Host firewall

Inbound, from anywhere:

| Port | Used by |
|---|---|
| 80, 443 TCP | Caddy (HTTP → HTTPS, TLS, all WebSocket signaling) |
| 7881 TCP | LiveKit ICE over TCP (UDP-blocked networks) |
| 7882 UDP | LiveKit media |
| 3478 UDP | LiveKit embedded TURN (symmetric-NAT clients) |

7880 is published by compose for Caddy's convenience but should stay closed
at the firewall. SSH should be restricted to known addresses.

## Log retention

Every container logs to the host's systemd journal (`logging: *logging` in the
compose file), and the journal deletes entries after 30 days. The privacy
policy (`services/landing/src/pages/privacy.astro`) promises that window for
server logs, which include client IPs, so change the two together.

One-time host setup, in `/etc/systemd/journald.conf.d/retention.conf`:

```ini
[Journal]
Storage=persistent
# The journal deletes whole files once all their entries are expired, so
# rotate files daily and expire at 29 days: nothing outlives 30.
MaxFileSec=1day
MaxRetentionSec=29day
# Disk cap; whichever limit is hit first wins. Sized so that one day of
# unusually heavy logging cannot push the rest of the 30 days out.
SystemMaxUse=4G
# Keep entries out of rsyslog's /var/log/syslog, which rotates on its own
# (longer) schedule. Read logs with journalctl or `docker compose logs`.
ForwardToSyslog=no
```

Then `sudo systemctl restart systemd-journald`, and recreate the containers
(`docker compose -f docker-compose.prod.yml up -d --force-recreate`): a
container's log driver is fixed when it is created. `docker compose logs`
works as before, and `journalctl CONTAINER_NAME=<container>` reads one
container's history.

The policy allows one exception: specific entries needed to investigate a
particular security incident or abuse report may be kept longer. Export just
those entries before they expire (e.g. `journalctl CONTAINER_NAME=<container>
--since … --until … > incident-<id>.log`), keep the file with the incident,
and delete it when the investigation is closed.

## DNS

A records, all to the host's public IP, DNS-only: the apex, `api`, `relay`,
`livekit` and `turn` (the TURN hostname must resolve to `LIVEKIT_NODE_IP`).

## Smoke checks after a deploy

```bash
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs livekit --tail 50 | grep -iE "nodeIP|turn"
curl -sf https://api.thewired.app/health
curl -s https://thewired.app/.well-known/assetlinks.json
curl -s -A "iPhone" "https://thewired.app/profile/<pubkey>?section=music" | grep -o "Get soot"
# The image's Caddyfile is the one running (both come from it):
curl -sI https://thewired.app/ | grep -i strict-transport-security
curl -s -o /dev/null -w "%{http_code}\n" https://soot.win/.well-known/apple-app-site-association
```

The LiveKit log line must show `nodeIP` equal to the host's public IP. Then,
from a client on a different network: join a voice channel (the in-app
`wiredDebug.calls()` console command shows the room state) and play a private
track (proves token minting).

## Desktop client

The desktop app is not deployed here. It ships through GitHub Releases
(`.github/workflows/release.yml`) and the in-app auto-updater; a client-side
change reaches users only with a tagged release.
