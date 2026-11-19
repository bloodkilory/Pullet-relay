# openBullet relay

English · [简体中文](README.zh-Hans.md) · [繁體中文](README.zh-Hant.md)

openBullet connects your devices directly when they are on the same network. To reach a device across the internet, both
devices connect to a relay. openBullet doesn't run one for you: this repository is the relay, a small Node.js server you
run yourself. It forwards encrypted bytes between devices and cannot read them.

- **Stateless.** Nothing is written to disk, and a restart clears everything it held in memory.
- **Small.** One file of server code, one dependency (`ws`).
- **MIT licensed.** Run it, change it, share it.

## Contents

1. [What the relay can and can't see](#1-what-the-relay-can-and-cant-see)
2. [Requirements](#2-requirements)
3. [Try it on your computer](#3-try-it-on-your-computer)
4. [Install on a server](#4-install-on-a-server)
5. [HTTPS with a reverse proxy](#5-https-with-a-reverse-proxy)
6. [Connect the apps](#6-connect-the-apps)
7. [Configuration](#7-configuration)
8. [Day-to-day operation](#8-day-to-day-operation)
9. [Built-in limits](#9-built-in-limits)
10. [Troubleshooting](#10-troubleshooting)
11. [How it works](#11-how-it-works)
12. [Security and license](#12-security-and-license)

## 1. What the relay can and can't see

Messages and files travel inside a TLS 1.3 connection between the two devices. The relay forwards those bytes without the
keys to read them.

| It can't see | It can see |
| --- | --- |
| Message text | Device IDs and public keys |
| Photos, videos and files | Device names, colours, avatars, platform and app version |
| File names | Which devices connect to each other |
| | Whether a device is online, and its IP address while connected |
| | Who sends to whom, when, and how many bytes |
| | Push tokens, if push wake-up is set up (section 7) |

It writes nothing to disk and logs a single line when it starts. While it runs, memory holds only what it needs to
connect devices: the connected devices, pairing codes (gone after 10 minutes), rate-limit counters, and push tokens and
block lists if push wake-up is in use. You are the operator, so the metadata on the right passes through a server you
control.

## 2. Requirements

- A Linux server with systemd and a public IP address. A small cloud machine is enough; the service file caps the relay
  at 768 MB of memory.
- A domain name whose A or AAAA record points at the server. The apps only connect over `wss://` with a certificate
  the device trusts, so the relay needs a real domain and certificate. A free dynamic-DNS name works.
- Ports 80 and 443 reachable from the internet (80 is used to obtain the certificate).
- Node.js 22 LTS (Node.js 20 also works) and git.
- [Caddy](https://caddyserver.com/docs/install) 2, or another reverse proxy that meets the requirements in section 5.

## 3. Try it on your computer

```bash
git clone https://github.com/bloodkilory/openBullet-relay.git
cd openBullet-relay
npm ci --omit=dev --ignore-scripts
npm test
npm start
```

`npm start` prints `openBullet Hub protocol 2 listening on 127.0.0.1:9000`. In a second terminal:

```bash
curl http://127.0.0.1:9000/health
# {"status":"ok","service":"openbullet-hub","protocol":2,"features":["stateless"]}
```

The apps accept plain `ws://` only for `localhost`, `127.0.0.1` and `::1`, so an app on the same computer can use
`ws://127.0.0.1:9000/v2/hub`. Every other device needs the HTTPS setup below.

## 4. Install on a server

The commands below are for Debian or Ubuntu, run by a user with `sudo`.

**4.1 Node.js and git.** Distribution packages of Node.js are often too old. Install Node.js 22 from
[nodejs.org](https://nodejs.org/en/download) or the [NodeSource packages](https://github.com/nodesource/distributions),
then check:

```bash
node -v          # v22.x (v20 or later works)
command -v node  # the path the service file uses, normally /usr/bin/node
```

**4.2 The code.**

```bash
sudo git clone https://github.com/bloodkilory/openBullet-relay.git /opt/openbullet-relay
cd /opt/openbullet-relay
sudo npm ci --omit=dev --ignore-scripts
```

**4.3 The service.** If `command -v node` printed something other than `/usr/bin/node`, edit `ExecStart` in
`deploy/openbullet-relay.service` first.

```bash
sudo cp deploy/openbullet-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now openbullet-relay
systemctl status openbullet-relay --no-pager
curl http://127.0.0.1:9000/health
```

The service runs as a throwaway system user that can read the code and write nothing, listens only on `127.0.0.1:9000`,
restarts if it stops, and is limited to a 256 MB JavaScript heap and 768 MB of memory in total.

## 5. HTTPS with a reverse proxy

The apps connect to `wss://<your domain>/v2/hub`. A reverse proxy in front of the relay holds the certificate and passes
connections to `127.0.0.1:9000`.

**Caddy** obtains and renews the certificate itself. With Caddy installed, and no other sites in its configuration:

```bash
sudo cp /opt/openbullet-relay/deploy/Caddyfile.example /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile        # replace relay.example.com with your domain
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl https://relay.example.com/health
```

If Caddy already serves other sites, add the site block from `deploy/Caddyfile.example` to the existing file instead of
replacing it.

**Another proxy** (nginx, HAProxy, a load balancer) has to:

- pass WebSocket upgrades on `/v2/hub` to `127.0.0.1:9000` over HTTP/1.1;
- set `X-Real-IP` to the client's address, overwriting any value the client sent;
- keep idle connections open for at least a minute (the relay pings every 30 seconds) and not buffer the stream;
- present a certificate the devices trust.

`X-Real-IP` matters because pairing is rate-limited per address. Without it every user appears as `127.0.0.1` and shares
one allowance, for example 20 new pairing codes per minute for everyone. The relay only reads the header from
connections that come from the same machine, and only with `HUB_TRUST_PROXY_LOOPBACK=1` (already set in the service file).

**Firewall:** allow TCP 80 and 443 (and UDP 443 if you want HTTP/3). Keep port 9000 closed to the outside.

## 6. Connect the apps

On every device that should meet through this relay:

1. Open **Add device**.
2. Tap **Relay server** at the bottom, enter the full address including the path, for example
   `wss://relay.example.com/v2/hub`, and tap **Reconnect**. **Internet connection** turns on and shows
   **Relay connected**.
3. All devices that should reach each other use the same relay address.
4. To pair, one device shows its six-digit code; type it on the other device within 10 minutes and tap **Pair**.

Anyone who knows the address can register devices on your relay. They still can't read anything, and your devices only
accept the devices they have paired with, but share the address only with people you trust.

## 7. Configuration

Settings are environment variables, set as `Environment=` lines in the service file. Run
`sudo systemctl daemon-reload && sudo systemctl restart openbullet-relay` after a change.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Address to listen on. Keep the loopback address behind a reverse proxy. |
| `PORT` | `9000` | Port to listen on. |
| `HUB_TRUST_PROXY_LOOPBACK` | off | `1` takes the client address from `X-Real-IP` on connections from `127.0.0.1` or `::1`. Needed behind a proxy on the same machine. |
| `OPENBULLET_FCM_PROJECT_ID`, `OPENBULLET_FCM_CREDENTIALS` | unset | Wake Android devices through Firebase Cloud Messaging. This only works for app builds made with the same Firebase project; the official openBullet apps can't be woken by a self-hosted relay. Leave both unset. |

The memory limits are in the service file: `--max-old-space-size` (JavaScript heap, MB) in `ExecStart`, and `MemoryMax`.

## 8. Day-to-day operation

```bash
systemctl status openbullet-relay --no-pager   # running?
journalctl -u openbullet-relay -n 50           # logs: one line per start, nothing per connection
curl https://relay.example.com/health          # what an uptime monitor should check (HTTP 200)
```

**Update.** Note the running version first, so you can return to it:

```bash
cd /opt/openbullet-relay
git rev-parse --short HEAD                     # write this down
sudo git pull --ff-only
sudo npm ci --omit=dev --ignore-scripts
sudo systemctl restart openbullet-relay
curl http://127.0.0.1:9000/health
```

A restart closes every connection. The apps reconnect by themselves; pairing codes that were waiting are lost and have to
be generated again.

**Roll back** to the version you wrote down:

```bash
cd /opt/openbullet-relay
sudo git checkout <version>
sudo npm ci --omit=dev --ignore-scripts
sudo systemctl restart openbullet-relay
```

**Uninstall:**

```bash
sudo systemctl disable --now openbullet-relay
sudo rm /etc/systemd/system/openbullet-relay.service
sudo systemctl daemon-reload
sudo rm -r /opt/openbullet-relay
```

Then remove the relay's site block from the reverse proxy and reload it.

## 9. Built-in limits

These are fixed in `index.js`.

| What | Limit |
| --- | --- |
| Pairing codes | 6 digits, single use, valid for 10 minutes |
| Creating codes | 20 per minute per address, 5 per minute per device |
| Trying codes | 30 per minute per address, 10 per minute per device |
| Streams | 16 open per device, 1024 on the relay, 600 new per minute per device |
| Flow control | 8 MiB window per stream and direction, 64 KiB per data frame, 64 MiB buffered for a slow receiver |
| Control messages | 512 KiB per WebSocket message |
| Registration | must finish within 10 seconds of connecting |
| Heartbeat | ping every 30 seconds; a device that registers again replaces its old connection if the old one doesn't answer within 4 seconds |
| Profiles | name up to 20 characters, avatar up to 256 KiB |
| Push wake-up | 60 per minute per device, one per target every 10 seconds |

## 10. Troubleshooting

**The app doesn't connect.**

- The address must start with `wss://` and end with `/v2/hub`.
- From another network, `curl https://relay.example.com/health` must return the JSON above. A certificate error means the
  proxy has no valid certificate yet (check that ports 80 and 443 are open and DNS points at the server).
- Check the WebSocket upgrade through the proxy. It should answer `HTTP/1.1 101 Switching Protocols` (press Ctrl-C to
  end):

  ```bash
  curl -i --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://relay.example.com/v2/hub
  ```

**The proxy returns 502.** The relay isn't running: see `systemctl status openbullet-relay` and
`journalctl -u openbullet-relay`.

**Everyone gets "too many attempts" when pairing.** The relay sees every user as the same address: the proxy doesn't set
`X-Real-IP`, or `HUB_TRUST_PROXY_LOOPBACK` isn't `1`.

**A pairing code is rejected.** Codes expire after 10 minutes and work once, and both devices must use the same relay
address.

**Connections drop every minute or so.** A proxy, load balancer or CDN closes idle connections too early. Raise its idle
timeout above a minute; behind Cloudflare, make sure WebSockets are enabled.

**The service restarts under load.** It reached its memory limit. Raise `--max-old-space-size` and `MemoryMax` in the
service file.

## 11. How it works

- `GET /health` returns `{"status":"ok","service":"openbullet-hub","protocol":2,"features":["stateless"]}`.
- `/v2/hub` is a WebSocket. A device answers the relay's challenge by signing it with its Ed25519 key; its device ID is
  the SHA-256 of that public key. After that the relay hands out and redeems pairing codes, reports which devices are
  online, and forwards stream bytes with credit-based flow control.
- Inside each stream the two devices run TLS 1.3 with pinned self-signed certificates and check each other's device
  signatures. The relay never holds those keys.

`index.js` and the tests in `test/` are the reference for the protocol.

## 12. Security and license

Please report security problems privately to openbullet.official@gmail.com instead of opening a public issue.

The relay is released under the [MIT License](LICENSE). The openBullet apps are separate and not covered by it.
