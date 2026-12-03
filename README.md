# Pullet relay

English · [简体中文](README.zh-Hans.md) · [繁體中文](README.zh-Hant.md)

Pullet connects your devices directly when they are on the same network. To reach a device across the internet, both
devices connect to a relay. Pullet doesn't run one for you: this repository is the relay, a small Node.js server you
run yourself. It forwards encrypted bytes between devices and cannot read them.

- **Stateless by default.** Nothing is written to disk, and a restart clears everything it held in memory. The one
  exception is optional file storage for group files, which you turn on yourself (section 7).
- **Small.** A few files of server code (`blobs.js` is the optional file storage, `push.js` passes on offline pushes, `fcm.js`
  and `push-crypto.js` are used only by the official push service), one dependency (`ws`).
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
| | With offline push forwarding on (section 7): who pushes to whom, when, and in how many parts; the push and the phone's push token are encrypted |

It writes nothing to disk and logs a single line when it starts. While it runs, memory holds only what it needs to
connect devices: the connected devices, pairing codes (gone after 10 minutes) and rate-limit counters. With offline push
forwarding on, each push passes straight through (section 7). You are the operator, so the metadata on the right passes through a server you
control. If you turn on file storage (section 7), it also keeps group files that were encrypted on the sending device,
until they expire; it can't read them.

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
git clone https://github.com/bloodkilory/Pullet-relay.git
cd Pullet-relay
npm ci --omit=dev --ignore-scripts
npm test
npm start
```

`npm start` prints `Pullet Hub protocol 2 listening on 127.0.0.1:9000`. In a second terminal:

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
sudo git clone https://github.com/bloodkilory/Pullet-relay.git /opt/openbullet-relay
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
- present a certificate the devices trust;
- only if you turn on file storage: pass plain HTTP requests on `/v2/blobs` to `127.0.0.1:9000`, with request bodies
  up to 2 MB and read/write timeouts of at least two minutes.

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
3. If the relay has file storage on (section 7), enter its access code in **Access code (optional)** below the address
   and tap **Save**. Or paste the address with the code, `wss://relay.example.com/v2/hub#code=<code>`, into the address
   box: the app splits it. The label then reads **Access code works**. Your other paired devices pick the code up
   automatically.
4. All devices that should reach each other use the same relay address.
5. To pair, one device shows its six-digit code; type it on the other device within 10 minutes and tap **Pair**.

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
| `HUB_MAX_CONNECTIONS_PER_ADDRESS` | `64` | Connections allowed at once from one client address. A computer uses one for the app and one for each AI assistant, and many phones can share one address behind a mobile carrier's NAT, so don't set it low. |
| `HUB_PUSH_GATEWAY` | off | `on` passes offline pushes to the Pullet push service (see below). Any other value that isn't an `http(s)://` address keeps it off. |

The memory limits are in the service file: `--max-old-space-size` (JavaScript heap, MB) in `ExecStart`, and `MemoryMax`.

### File storage (optional)

Off unless you set both `HUB_BLOB_DIR` and `HUB_BLOB_ACCESS_CODE`. With it on, someone who sends a file to a group uploads it **once, encrypted**, and
every member's devices download it when they can; the sender can go offline as soon as the upload finishes. Without it,
group files go straight from device to device as before.

- Each file gets its own random key and is encrypted on the sending device with AES-256-GCM in 1 MiB chunks before it is
  uploaded. The key and the download token travel only inside the group message the sender signs, over the encrypted
  sessions between devices. **The relay never gets the key and cannot read the file.**
- A changed, missing, reordered or truncated chunk fails decryption on the receiving device, which then also checks the
  SHA-256 from the signed message. The relay stores only the SHA-256 of each download token.
- The relay sees which device uploaded, the encrypted size, upload and expiry times, how often a file was downloaded and
  the downloaders' IP addresses. It does not see file names, contents, types or who is in the group. As operator you can
  delete a file or refuse to serve it, which stops downloads but cannot break secrecy or integrity.

To turn it on, first make an access code:

```bash
openssl rand -hex 8 | sed 's/..../&-/g; s/-$//'
```

It prints something like `3f9a-0c1d-7b42-e815`. Then give the service a private directory it may write to and set the variables:

```bash
sudo systemctl edit openbullet-relay
```

```ini
[Service]
StateDirectory=openbullet-relay
StateDirectoryMode=0700
Environment=HUB_BLOB_DIR=/var/lib/openbullet-relay/blobs
Environment=HUB_BLOB_ACCESS_CODE=<the code you just made>
```

Then add the `/v2/blobs` block to the reverse proxy (it is in `deploy/Caddyfile.example`, commented out), reload the
proxy and restart the relay. `/health` now lists `"blobs"` in `features`. Without the proxy route, uploads fail and the
apps fall back to sending directly.

To look the code up later, for example for someone new:

```bash
sudo systemctl cat openbullet-relay | grep HUB_BLOB_ACCESS_CODE
```

If you set it in a file named by `EnvironmentFile=` instead, it is in that file. To change the code, run
`sudo systemctl edit openbullet-relay` again, replace the value, restart the relay and enter the new code on every device;
a device that still has the old one sends group files directly until it gets the new code.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HUB_BLOB_DIR` | unset | Storage directory. Unset means storage is off. |
| `HUB_BLOB_RETENTION_HOURS` | `72` | How long a committed file is kept, 1–168. |
| `HUB_BLOB_MAX_BYTES` | `2147483648` | Largest single file (2 GB). |
| `HUB_BLOB_DEVICE_QUOTA_BYTES` | `5368709120` | Unexpired files per device in total (5 GB). |
| `HUB_BLOB_TOTAL_BYTES` | `42949672960` | All files in total (40 GB). |
| `HUB_BLOB_DISK_WATERMARK` | `0.85` | Refuse new files once the disk holding the directory is this full. |
| `HUB_BLOB_ACCESS_CODE` | unset | Access code, **required for storage**. With `HUB_BLOB_DIR` set but no code, storage stays off and the relay says why in its log. The app must have the same code in its relay settings (**Access code**) to upload; downloads don't need it. |

Any device that can reach the relay can register, and device identities cost nothing to make, so the per-device quota
doesn't stop someone who keeps making new identities. That is why storage needs an access code: without one, anyone who
found your relay could fill its disk. Share the code only with your people: send them the address as `wss://relay.example.com/v2/hub#code=<code>` and they paste it into the
app's relay address box (the app can also copy the address with the code); their other devices pick it up automatically.
When a file is over a limit, the disk is full or the code is wrong, the relay refuses it and the app sends directly
instead. Expired files, and uploads not committed within 6 hours, are removed every 10 minutes; after a restart the
relay rebuilds its index from the directory.

- Plan disk space as total limit ÷ watermark: the default 40 GB limit needs at least 50 GB free.
- **Don't back up the storage directory.** It holds only ciphertext, and a backup only keeps expired files around longer.
- Disk use and compliance are your responsibility as operator. The files are end-to-end encrypted; you can't and don't
  need to look inside.

### Offline push (optional)

Off unless you set `HUB_PUSH_GATEWAY=on`. A phone that turns on Offline push in the app gives its contacts an encrypted
push credential. When a device messages that phone while it's offline, it asks its relay to push the message. Pushing to
the Pullet app needs the developer's Apple and Google keys, which can't be in this repository, so the relay hands the push
to the Pullet push service at `https://openbullet-sg.duckdns.org/v2/push`, which passes it to Apple or Google.

- The message is encrypted on the sending device for the receiving phone. The relay, the push service, Apple and Google
  can't read it. The credential is encrypted for the push service, so the relay never sees the phone's push token.
- The push service sees the receiving phone's push token and app, both device IDs, the message ID and part number, the
  time and your relay's address. It writes nothing to disk and keeps no logs.
- While it's off, devices on your relay can't push to offline phones, and the app shows "Relay doesn't push". Phones can
  still get pushes sent through other relays.
- The proxy needs no new route: the relay only makes outgoing HTTPS requests. `/health` lists `"push"` in `features`
  while it's on.

```ini
Environment=HUB_PUSH_GATEWAY=on
```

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

Updating from 0.3 or earlier: file storage now needs `HUB_BLOB_ACCESS_CODE`. A relay that had storage on without a code
starts with storage off (the log says so) and the apps send group files directly until you set one.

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
| Trying codes | 30 per minute per address, 10 per minute per device; 5 wrong codes from one address lock that address out for 10 minutes; 300 wrong codes across the relay within 10 minutes pause code entry for everyone until the 10 minutes are up |
| Streams | counted by who opened them: 32 opened by one device, 8 from one device to another, 64 into one device (16 of them from any one address), 2048 on the relay, 600 new per minute per device |
| Idle streams | closed after 60 seconds with no data, credit or finish in either direction (the apps send a heartbeat every 10 seconds) |
| Connections | 64 at once per client address (`HUB_MAX_CONNECTIONS_PER_ADDRESS`); more get HTTP 429 |
| Presence and pings | `peer.query` 120 per minute per device; `hub.ping` 120 per minute per device, and a device that sends more is disconnected |
| Flow control | 8 MiB window per stream and direction, 64 KiB per data frame, 64 MiB buffered for a slow receiver |
| Control messages | 512 KiB per WebSocket message |
| Registration | must finish within 10 seconds of connecting |
| Heartbeat | ping every 30 seconds; a device that registers again replaces its old connection if the old one doesn't answer within 4 seconds |
| Profiles | name up to 20 characters, avatar up to 256 KiB |
| Offline push | 600 `push.send` per minute per device, 60 per minute from one device to another; the push service takes 120 pushes per minute per phone and 3000 per minute per relay address |

Streams are counted by who opened them so that strangers can only use up a device's incoming share: even then, the device
can still reach its contacts by connecting out. A pair of devices normally needs at most one stream for the session and
four for uploads, plus a short overlap while reconnecting, hence 8 in each direction. A wrong pairing code can't be tied
to any one code, so guesses are counted per address and across the relay. Ten minutes is how long a code lives, so each
code can be guessed about 300 times at most (about a 0.03% chance), and a match still has to be accepted on both devices.
The trade-off: someone guessing from many addresses can pause pairing on your relay until the window ends.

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

**Everyone gets "too many attempts" when pairing, or connections are refused with 429.** The relay sees every user as the
same address: the proxy doesn't set `X-Real-IP`, or `HUB_TRUST_PROXY_LOOPBACK` isn't `1`.

**File storage doesn't turn on.** The log says `File storage stays off`: set `HUB_BLOB_ACCESS_CODE` next to
`HUB_BLOB_DIR` and restart.

**A pairing code is rejected.** Codes expire after 10 minutes and work once, and both devices must use the same relay
address.

**Connections drop every minute or so.** A proxy, load balancer or CDN closes idle connections too early. Raise its idle
timeout above a minute; behind Cloudflare, make sure WebSockets are enabled.

**The service restarts under load.** It reached its memory limit. Raise `--max-old-space-size` and `MemoryMax` in the
service file.

## 11. How it works

- `GET /health` returns `{"status":"ok","service":"openbullet-hub","protocol":2,"features":["stateless"]}`, with
  `"blobs"` added to `features` while file storage is on and `"push"` while offline push forwarding is on.
- `/v2/hub` is a WebSocket. A device answers the relay's challenge by signing it with its Ed25519 key; its device ID is
  the SHA-256 of that public key. After that the relay hands out and redeems pairing codes, reports which devices are
  online, and forwards stream bytes with credit-based flow control.
- Inside each stream the two devices run TLS 1.3 with pinned self-signed certificates and check each other's device
  signatures. The relay never holds those keys.

- With file storage on, `/v2/blobs` takes encrypted uploads in chunks from registered devices, commits them, serves
  them to holders of a download token and deletes them when they expire (`blobs.js`).
- With offline push forwarding on, a `push.send` from a registered device is checked, rate-limited and handed to the
  push service with the sender's device ID; the result goes back to the sender (`push.js`).

`index.js`, `blobs.js`, `push.js` and the tests in `test/` are the reference for the protocol.

## 12. Security and license

Please report security problems privately to openbullet.official@gmail.com instead of opening a public issue.

The relay is released under the [MIT License](LICENSE). The Pullet apps are separate and not covered by it.
