const http = require('node:http');
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const { WebSocketServer, WebSocket } = require('ws');

const WINDOW = 8 * 1024 * 1024;
const MAX_BUFFER = 64 * 1024 * 1024;
const ID = /^[a-f0-9]{64}$/;
const STREAM_ID = /^[a-f0-9]{32}$/;
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// 2026-11-29 加固（项目审查待确认事项 R3）。流按“谁发起”分开计：设备自己发起的流有自己的额度，
// 陌生身份只能占它的入站额度，占满了这台设备照样能主动连出去找联系人。
// 一对设备正常最多同时用：会话 1 条 + 上传连接 4 条（应用的 maxConnectionsPerHost）+ 重连时新旧会话重叠，所以每个方向 8 条。
const STREAMS_PER_DIRECTION = 8;
const OUTBOUND_STREAMS = 32;
const INBOUND_STREAMS = 64;
// 同一来源地址（不论多少个身份）最多占一台设备的入站额度的四分之一。
const INBOUND_STREAMS_PER_ADDRESS = 16;
const MAX_STREAMS = 2048;
// 推送令牌和屏蔽名单在设备离线后保留，用来唤醒它；离线超过 30 天才清掉，总条数也有上限，免得随手生成的身份把内存撑大。
// 配对码猜错：同一地址 10 分钟里错 5 次，这 10 分钟内不能再试；全中继 10 分钟里一共错满 [pairingGuessBudget] 次，
// 窗口剩下的时间所有人都不能再试。输错的码对应不到具体哪个码，所以没法按码计数；10 分钟正好是一个码的有效期，
// 这样每个码一生最多被猜 300 次左右（命中率约 0.03%），猜中了对方还得点“添加”。
const GUESS_WINDOW_MS = 10 * 60_000, GUESSES_PER_ADDRESS = 5;

function createHub({ trustProxyLoopback = false, duplicateProbeMs = 4_000, sendWake, blobs,
  streamIdleMs = 60_000, maxConnectionsPerAddress = 64, pairingGuessBudget = 300,
  pushRetentionMs = 30 * 24 * 3600_000, maxPushDevices = 20_000 } = {}) {
  const clients = new Map();
  const codes = new Map();
  const ownerCodes = new Map();
  const streams = new Map();
  const pushTokens = new Map();
  const pushBlockedPeers = new Map();
  const wakeUntil = new Map();
  const rates = new Map();
  const pushSeen = new Map();
  const connectionsByAddress = new Map();
  const validPushToken = token => typeof token === 'string' && token.length > 0 && token.length <= 4096 && !/[\s\x00-\x1f\x7f]/.test(token);
  const validPushBlockedPeers = ids => Array.isArray(ids) && ids.length <= 1024 && ids.every(id => typeof id === 'string' && ID.test(id));
  // 无状态：不读写任何状态文件（stateFile 参数保留只为兼容旧调用方，忽略）。配对、联系人与信任都在设备本地。
  // 推送令牌和屏蔽名单只存内存（设备离线后仍保留，用于唤醒），中继重启即丢失；客户端每次登记成功后自动重发。
  // 2026-11-29（R3）：离线超过 pushRetentionMs（30 天）的不再唤醒，定时清理时删掉；条数到 maxPushDevices 时先淘汰离线最久的。

  function forgetPush(deviceId) {
    pushTokens.delete(deviceId); pushBlockedPeers.delete(deviceId); pushSeen.delete(deviceId); wakeUntil.delete(deviceId);
  }
  // 按最近一次在线的时间排队：Map 保持插入顺序，先删再插就排到最后。
  function touchPush(deviceId) {
    if (!pushTokens.has(deviceId) && !pushBlockedPeers.has(deviceId)) return;
    pushSeen.delete(deviceId); pushSeen.set(deviceId, Date.now());
  }
  function makeRoomForPush(deviceId) {
    if (pushTokens.has(deviceId) || pushBlockedPeers.has(deviceId)) return;
    for (const id of pushSeen.keys()) {
      if (Math.max(pushTokens.size, pushBlockedPeers.size) < maxPushDevices) return;
      if (!clients.has(id)) forgetPush(id);
    }
  }

  function wakeTarget(sourceId, targetId) {
    // 离线太久的设备不再唤醒（定时清理之前也一样）。
    if (!clients.has(targetId) && (pushSeen.get(targetId) ?? Infinity) <= Date.now() - pushRetentionMs) { forgetPush(targetId); return; }
    // 收件方屏蔽先于限频检查，不让被屏蔽来源占用其他联系人的唤醒名额。
    if (pushBlockedPeers.get(targetId)?.has(sourceId)) { return; }
    const token = pushTokens.get(targetId), now = Date.now();
    if (typeof sendWake !== 'function' || !token || wakeUntil.get(targetId) > now) { return; }
    // 同一目标的显式唤醒和离线建流共用限频；推送结果不参与消息送达状态。
    wakeUntil.set(targetId, now + 10_000);
    Promise.resolve().then(() => sendWake(token)).catch(() => {});
  }

  function send(client, message, offender = client) {
    if (client.ws.readyState !== WebSocket.OPEN) return false;
    const binary = Buffer.isBuffer(message);
    const data = binary ? message : JSON.stringify(message);
    if (client.ws.bufferedAmount + Buffer.byteLength(data) > MAX_BUFFER) {
      offender.ws.close(1008, 'RELAY_BUFFER_LIMIT');
      return false;
    }
    client.ws.send(data, { binary });
    return true;
  }

  // 入站数据证明连接仍存活，同时结束重复登记触发的旧连接探测。
  function markAlive(client) {
    client.alive = true;
    clearTimeout(client.probe);
    client.probe = null;
  }

  function probe(existing) {
    if (existing.probe) return;
    try { existing.ws.ping(); } catch (_) { existing.ws.terminate(); return; }
    const pending = setTimeout(() => {
      if (existing.probe !== pending) return;
      existing.probe = null;
      existing.ws.terminate();
    }, duplicateProbeMs);
    existing.probe = pending;
    pending.unref();
  }

  function error(client, code, message = {}, type = 'hub.error') {
    send(client, { type, error: code, ...(typeof message.streamId === 'string' ? { streamId: message.streamId } : {}),
      ...(typeof message.requestId === 'string' ? { requestId: typeof message.requestId === 'string' ? message.requestId : undefined } : {}) });
  }

  function removeCode(deviceId) {
    const code = ownerCodes.get(deviceId);
    if (code) codes.delete(code);
    ownerCodes.delete(deviceId);
  }

  // 每次有数据或额度往来都记一下；超过 streamIdleMs 没有任何往来的流由定时清理关掉。
  function touchStream(stream) { stream.lastActive = Date.now(); }

  function closeStream(streamId, origin, notify = true) {
    const stream = streams.get(streamId);
    if (!stream) return;
    streams.delete(streamId);
    for (const client of stream.participants) {
      client.streams.delete(streamId);
      if (notify && client !== origin) send(client, { type: 'stream.closed', streamId });
    }
  }

  // 接入码试错：按来源地址记，10 分钟一个窗口。
  const blobCodeFailures = new Map();
  const BLOB_CODE_WINDOW_MS = 10 * 60_000, BLOB_CODE_MAX_FAILURES = 10;
  function blobCodeLocked(address) {
    const entry = blobCodeFailures.get(address);
    if (!entry) return false;
    if (entry.until <= Date.now()) { blobCodeFailures.delete(address); return false; }
    return entry.count >= BLOB_CODE_MAX_FAILURES;
  }
  function blobCodeFailed(address) {
    const now = Date.now();
    if (blobCodeFailures.size > 10_000) for (const [key, value] of blobCodeFailures) if (value.until <= now) blobCodeFailures.delete(key);
    let entry = blobCodeFailures.get(address);
    if (!entry || entry.until <= now) { entry = { count: 0, until: now + BLOB_CODE_WINDOW_MS }; blobCodeFailures.set(address, entry); }
    entry.count++;
  }

  function limited(deviceId, operation, maximum) {
    const key = `${deviceId}:${operation}`;
    const now = Date.now();
    let rate = rates.get(key);
    if (!rate || rate.until <= now) {
      rate = { count: 0, until: now + 60_000 };
      rates.set(key, rate);
    }
    return ++rate.count > maximum;
  }

  const guessFailures = new Map();
  let guessBudget = { count: 0, until: 0 };
  function guessesLocked(address) {
    const now = Date.now();
    if (guessBudget.until > now && guessBudget.count >= pairingGuessBudget) return true;
    const entry = guessFailures.get(address);
    return Boolean(entry && entry.until > now && entry.count >= GUESSES_PER_ADDRESS);
  }
  function guessFailed(address) {
    const now = Date.now();
    if (guessBudget.until <= now) guessBudget = { count: 0, until: now + GUESS_WINDOW_MS };
    guessBudget.count++;
    if (guessFailures.size > 10_000) for (const [key, value] of guessFailures) if (value.until <= now) guessFailures.delete(key);
    let entry = guessFailures.get(address);
    if (!entry || entry.until <= now) { entry = { count: 0, until: now + GUESS_WINDOW_MS }; guessFailures.set(address, entry); }
    entry.count++;
  }

  function streamCounts(client, other) {
    let outbound = 0, direction = 0, inbound = 0, inboundFromAddress = 0;
    for (const id of client.streams) {
      const stream = streams.get(id);
      if (stream?.opener === client) { outbound++; if (stream.participants[1] === other) direction++; }
    }
    for (const id of other.streams) {
      const stream = streams.get(id);
      if (stream && stream.opener !== other) { inbound++; if (stream.opener.address === client.address) inboundFromAddress++; }
    }
    return { outbound, direction, inbound, inboundFromAddress };
  }

  function validProfile(profile, deviceId) {
    if (!profile || profile.id !== deviceId || typeof profile.name !== 'string') return false;
    const name = profile.name.trim();
    if (!name) return false;
    let count = 0;
    for (const _ of graphemes.segment(name)) if (++count > 20) return false;
    if (!Number.isSafeInteger(profile.color)) return false;
    if (profile.version != null && !Number.isSafeInteger(profile.version)) return false;
    if (profile.avatar != null) {
      if (typeof profile.avatar !== 'string' || profile.avatar.length > Math.ceil(256 * 1024 / 3) * 4 ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(profile.avatar) ||
          Buffer.from(profile.avatar, 'base64').length > 256 * 1024) return false;
    }
    return true;
  }

  function validIdentity(message, nonce) {
    const { deviceId, publicKey, signature } = message;
    if (!nonce || typeof deviceId !== 'string' || !ID.test(deviceId) ||
        typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(publicKey) ||
        typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
    const raw = Buffer.from(publicKey, 'base64url');
    const proof = Buffer.from(signature, 'base64url');
    if (raw.toString('base64url') !== publicKey || proof.toString('base64url') !== signature ||
        crypto.createHash('sha256').update(raw).digest('hex') !== deviceId) return false;
    try {
      const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
      return crypto.verify(null, Buffer.from(`openBullet/hub/2\n${nonce}\n${deviceId}`), key, proof);
    } catch (_) {
      return false;
    }
  }

  // 本机反向代理传入的 X-Real-IP 才可信（见 README），用于限流。
  function sourceAddress(req) {
    const socketAddress = req.socket.remoteAddress;
    const realIP = req.headers['x-real-ip'];
    const trustedProxy = trustProxyLoopback === true && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(socketAddress);
    return trustedProxy && typeof realIP === 'string' && isIP(realIP) ? realIP : socketAddress;
  }

  const server = http.createServer((req, res) => {
    // 中继暂存（开启时）：/v2/blobs 下的上传、提交、下载与删除，见 blobs.js。
    if (blobs && blobs.handle(req, res, sourceAddress(req))) return;
    if (req.url !== '/health' && req.url !== '/') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'openbullet-hub', protocol: 2, features: blobs ? ['stateless', 'blobs'] : ['stateless'] }));
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/v2/hub') {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    // 每个来源地址的连接数有上限（含还没登记的连接）：一台电脑上应用和几个助手各占一条，手机运营商的 NAT 下很多人共用一个地址，所以默认放得很宽。
    if ((connectionsByAddress.get(sourceAddress(req)) ?? 0) >= maxConnectionsPerAddress) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    const address = sourceAddress(req);
    connectionsByAddress.set(address, (connectionsByAddress.get(address) ?? 0) + 1);
    const client = { ws, address, deviceId: null, profile: null, streams: new Set(), alive: true };
    let nonce = crypto.randomBytes(32).toString('base64url');
    const timeout = setTimeout(() => ws.close(1008, 'REGISTRATION_TIMEOUT'), 10_000);
    timeout.unref();
    send(client, { type: 'hub.challenge', protocol: 2, nonce });
    ws.on('pong', () => markAlive(client));
    ws.on('ping', () => markAlive(client));
    ws.on('error', () => {}); // ws reports malformed/oversized frames before closing them.

    function participant(message) {
      const stream = streams.get(message.streamId);
      if (!stream) {
        error(client, 'UNKNOWN_STREAM', message, 'stream.error');
        return null;
      }
      if (!stream.participants.includes(client)) {
        error(client, 'NOT_STREAM_PARTICIPANT', message, 'stream.error');
        return null;
      }
      return stream;
    }

    ws.on('message', (data, isBinary) => {
      markAlive(client);
      if (isBinary) {
        if (!client.deviceId) return error(client, 'UNAUTHENTICATED');
        if (data.length <= 16 || data.length > 16 + 64 * 1024) return error(client, 'INVALID_BINARY_FRAME', {}, 'stream.error');
        const streamId = data.subarray(0, 16).toString('hex');
        const stream = participant({ streamId });
        if (!stream) return;
        if (stream.finished.has(client)) return error(client, 'STREAM_FINISHED', { streamId }, 'stream.error');
        const bytes = data.length - 16;
        if (stream.credit.get(client) < bytes) {
          error(client, 'CREDIT_EXCEEDED', { streamId }, 'stream.error');
          closeStream(streamId);
          return;
        }
        const other = stream.participants.find((peer) => peer !== client);
        if (send(other, data, client)) { stream.credit.set(client, stream.credit.get(client) - bytes); touchStream(stream); }
        return;
      }
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch (_) {
        return error(client, 'INVALID_MESSAGE');
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return error(client, 'INVALID_MESSAGE');
      if (message.type === 'client.register') {
        if (client.deviceId) return error(client, 'ALREADY_REGISTERED');
        const challenge = nonce;
        nonce = null;
        if (!validIdentity(message, challenge)) return error(client, 'INVALID_IDENTITY');
        if (!validProfile(message.profile, message.deviceId)) return error(client, 'INVALID_PROFILE');
        if (clients.has(message.deviceId)) {
          // The signature above proves the same device is back; its old socket is often half-open after a
          // network switch. Probe it now instead of waiting for the 30 s sweep, so the device's retry succeeds.
          probe(clients.get(message.deviceId));
          return error(client, 'IDENTITY_IN_USE');
        }
        client.deviceId = message.deviceId;
        client.profile = { id: message.deviceId, name: message.profile.name.trim() };
        for (const field of ['color', 'avatar', 'version']) {
          if (message.profile[field] !== undefined) client.profile[field] = message.profile[field];
        }
        client.platform = typeof message.platform === 'string' ? message.platform : 'unknown';
        clients.set(client.deviceId, client);
        touchPush(client.deviceId);
        clearTimeout(timeout);
        send(client, { type: 'hub.registered', deviceId: client.deviceId, status: 'ok', ...(blobs ? { blobs: blobs.capabilities() } : {}) });
        return;
      }
      if (!client.deviceId) return error(client, 'UNAUTHENTICATED', message);
      // 应用每 30 秒一次，另有网络切换时的探测；超出很多只可能是洪水，直接断开，不回客户端可能误处理的错误。
      if (message.type === 'hub.ping') {
        if (limited(client.deviceId, 'ping', 120)) return ws.close(1008, 'RATE_LIMITED');
        return send(client, { type: 'hub.pong' });
      }
      if (message.type === 'blob.token') {
        if (!blobs) return error(client, 'BLOB_DISABLED', message);
        if (limited(client.deviceId, 'blob-token', 120)) return error(client, 'RATE_LIMITED', message);
        // 试接入码按来源地址计数（2026-11-28 审查：原来按连接和设备身份计，重连或换一个自生成的身份就清零）：
        // 同一地址 10 分钟内错 10 次，之后这 10 分钟里一律拒绝，不再比对接入码。
        if (blobCodeLocked(client.address)) return error(client, 'BLOB_ACCESS_DENIED', message);
        try {
          const { token, expiresAt } = blobs.issueToken(client.deviceId, message.accessCode);
          return send(client, { type: 'blob.token.ok', token, expiresAt, requestId: typeof message.requestId === 'string' ? message.requestId : undefined });
        } catch (_) {
          blobCodeFailed(client.address);
          return error(client, 'BLOB_ACCESS_DENIED', message);
        }
      }
      if (message.type === 'push.register') {
        if (limited(client.deviceId, 'push-register', 30)) return error(client, 'RATE_LIMITED', message);
        const token = message.token;
        if (token !== null && !validPushToken(token)) { return error(client, 'INVALID_PUSH_TOKEN', message); }
        const blocked = message.blockedPeerIds === undefined ? [] : message.blockedPeerIds;
        if (!validPushBlockedPeers(blocked)) { return error(client, 'INVALID_PUSH_BLOCKED_PEERS', message); }
        if (token !== null || blocked.length) makeRoomForPush(client.deviceId);
        if (token === null) { pushTokens.delete(client.deviceId); }
        else { pushTokens.set(client.deviceId, token); }
        if (blocked.length) { pushBlockedPeers.set(client.deviceId, new Set(blocked)); }
        else { pushBlockedPeers.delete(client.deviceId); }
        if (pushTokens.has(client.deviceId) || pushBlockedPeers.has(client.deviceId)) touchPush(client.deviceId);
        else pushSeen.delete(client.deviceId);
        return send(client, { type: 'push.registered' });
      }
      if (message.type === 'push.wake') {
        const targetId = message.targetId;
        if (typeof targetId !== 'string' || !ID.test(targetId) || targetId === client.deviceId) {
          return error(client, 'INVALID_TARGET', message);
        }
        if (limited(client.deviceId, 'wake', 60)) return error(client, 'RATE_LIMITED', message);
        wakeTarget(client.deviceId, targetId); return;
      }
      if (message.type === 'pairing.createCode') {
        if (limited(client.address, 'address-create', 20) || limited(client.deviceId, 'create', 5)) return error(client, 'RATE_LIMITED', message, 'pairing.error');
        removeCode(client.deviceId);
        let code;
        do { code = crypto.randomInt(100000, 1000000).toString(); } while (codes.has(code));
        codes.set(code, { deviceId: client.deviceId, expiresAt: Date.now() + 600_000 });
        ownerCodes.set(client.deviceId, code);
        send(client, { type: 'pairing.codeCreated', code, expiresIn: 600, requestId: typeof message.requestId === 'string' ? message.requestId : undefined });
        return;
      }
      if (message.type === 'pairing.useCode') {
        if (limited(client.address, 'address-use', 30) || limited(client.deviceId, 'use', 10) || guessesLocked(client.address)) {
          return error(client, 'RATE_LIMITED', message, 'pairing.error');
        }
        const target = typeof message.code === 'string' && /^\d{6}$/.test(message.code) ? codes.get(message.code) : null;
        if (!target || target.expiresAt <= Date.now()) {
          guessFailed(client.address);
          return error(client, 'INVALID_OR_EXPIRED_CODE', message, 'pairing.error');
        }
        if (target.deviceId === client.deviceId) return error(client, 'CANNOT_PAIR_SELF', message, 'pairing.error');
        const other = clients.get(target.deviceId);
        if (!other || other.ws.readyState !== WebSocket.OPEN) {
          removeCode(target.deviceId);
          return error(client, 'PEER_OFFLINE', message, 'pairing.error');
        }
        // 只撮合双方交换身份，不登记配对；之后能否互连由两端本地信任决定。
        removeCode(target.deviceId);
        send(client, { type: 'pairing.success', peerId: other.deviceId, profile: other.profile, isInitiator: true, requestId: typeof message.requestId === 'string' ? message.requestId : undefined });
        send(other, { type: 'pairing.success', peerId: client.deviceId, profile: client.profile, isInitiator: false });
        return;
      }
      if (message.type === 'peer.query') {
        // 应用每 15 秒查一次，失败后 2 秒补查一次。
        if (limited(client.deviceId, 'peer-query', 120)) return error(client, 'RATE_LIMITED', message);
        // 只回答调用方明确列出的设备，且只给在线与否；资料由设备之间的端到端会话交换。
        const peers = {};
        if (Array.isArray(message.peerIds)) {
          for (const id of message.peerIds.slice(0, 1024)) {
            if (typeof id !== 'string' || !ID.test(id) || id === client.deviceId) continue;
            const other = clients.get(id);
            peers[id] = { online: Boolean(other && other.ws.readyState === WebSocket.OPEN) };
          }
        }
        return send(client, { type: 'peer.status', peers, requestId: typeof message.requestId === 'string' ? message.requestId : undefined });
      }
      if (message.type === 'stream.open') {
        const { streamId, targetId } = message;
        if (typeof streamId !== 'string' || !STREAM_ID.test(streamId)) return error(client, 'INVALID_STREAM_ID', message, 'stream.error');
        if (typeof targetId !== 'string' || !ID.test(targetId) || targetId === client.deviceId) return error(client, 'INVALID_TARGET', message, 'stream.error');
        if (limited(client.deviceId, 'stream', 600)) return error(client, 'RATE_LIMITED', message, 'stream.error');
        if (streams.has(streamId)) return error(client, 'STREAM_EXISTS', message, 'stream.error');
        const other = clients.get(targetId);
        if (!other || other.ws.readyState !== WebSocket.OPEN) {
          wakeTarget(client.deviceId, targetId); return error(client, 'PEER_OFFLINE', message, 'stream.error');
        }
        const counts = streamCounts(client, other);
        if (counts.outbound >= OUTBOUND_STREAMS || counts.direction >= STREAMS_PER_DIRECTION || counts.inbound >= INBOUND_STREAMS ||
            counts.inboundFromAddress >= INBOUND_STREAMS_PER_ADDRESS || streams.size >= MAX_STREAMS) {
          return error(client, 'STREAM_LIMIT', message, 'stream.error');
        }
        streams.set(streamId, { participants: [client, other], opener: client, credit: new Map([[client, WINDOW], [other, WINDOW]]),
          finished: new Set(), lastActive: Date.now() });
        client.streams.add(streamId);
        other.streams.add(streamId);
        send(other, { type: 'stream.incoming', streamId, sourceId: client.deviceId });
        send(client, { type: 'stream.ready', streamId });
        return;
      }
      if (message.type === 'stream.credit' || message.type === 'stream.close' || message.type === 'stream.finish') {
        const stream = participant(message);
        if (!stream) return;
        if (message.type === 'stream.close') return closeStream(message.streamId, client);
        touchStream(stream);
        const other = stream.participants.find((peer) => peer !== client);
        if (message.type === 'stream.finish') {
          if (stream.finished.has(client)) return error(client, 'STREAM_FINISHED', message, 'stream.error');
          stream.finished.add(client);
          send(other, { type: 'stream.finish', streamId: message.streamId });
          if (stream.finished.size === 2) closeStream(message.streamId, undefined, false);
          return;
        }
        if (!Number.isInteger(message.bytes) || message.bytes <= 0 || message.bytes > WINDOW || stream.credit.get(other) + message.bytes > WINDOW) {
          return error(client, 'INVALID_CREDIT', message, 'stream.error');
        }
        stream.credit.set(other, stream.credit.get(other) + message.bytes);
        send(other, { type: 'stream.credit', streamId: message.streamId, bytes: message.bytes });
        return;
      }
      error(client, 'UNKNOWN_MESSAGE', message);
    });

    ws.on('close', () => {
      clearTimeout(timeout); clearTimeout(client.probe);
      const remaining = (connectionsByAddress.get(address) ?? 1) - 1;
      if (remaining > 0) connectionsByAddress.set(address, remaining); else connectionsByAddress.delete(address);
      if (client.deviceId && clients.get(client.deviceId) === client) {
        clients.delete(client.deviceId);
        removeCode(client.deviceId);
        touchPush(client.deviceId);
      }
      for (const streamId of client.streams) closeStream(streamId, client);
    });
    ws.client = client;
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      // 旧连接探测拥有独立等待时间，常规心跳不能提前结束它。
      if (ws.client.probe) continue;
      if (!ws.client.alive) ws.terminate();
      else { ws.client.alive = false; ws.ping(); }
    }
    const now = Date.now();
    for (const info of codes.values()) if (info.expiresAt <= now) removeCode(info.deviceId);
    for (const [key, rate] of rates) if (rate.until <= now) rates.delete(key);
    for (const [id, until] of wakeUntil) if (until <= now) wakeUntil.delete(id);
    for (const [key, entry] of guessFailures) if (entry.until <= now) guessFailures.delete(key);
    for (const [id, seen] of pushSeen) {
      if (seen > now - pushRetentionMs) break; // 按时间排好了，后面的都更新。
      if (!clients.has(id)) forgetPush(id);
    }
  }, 30_000);
  heartbeat.unref();
  // 空闲的流：两个方向都没有数据、额度或结束帧往来超过 streamIdleMs 就关掉，通知两端。应用自己的会话每 10 秒一次心跳，
  // 30 秒收不到就断开，所以正常连接碰不到这个时限。
  const idleSweep = setInterval(() => {
    const cutoff = Date.now() - streamIdleMs;
    for (const [id, stream] of streams) if (stream.lastActive <= cutoff) closeStream(id);
  }, Math.max(50, Math.min(10_000, Math.floor(streamIdleMs / 4))));
  idleSweep.unref();
  const close = server.close.bind(server);
  server.close = (callback) => {
    clearInterval(heartbeat); clearInterval(idleSweep);
    blobs?.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    return close(callback);
  };
  return server;
}

module.exports = { createHub };

if (require.main === module) {
  const port = Number(process.env.PORT || 9000);
  const host = process.env.HOST || '127.0.0.1';
  const trustProxyLoopback = process.env.HUB_TRUST_PROXY_LOOPBACK === '1';
  const perAddress = Number(process.env.HUB_MAX_CONNECTIONS_PER_ADDRESS);
  const maxConnectionsPerAddress = Number.isInteger(perAddress) && perAddress > 0 ? perAddress : undefined;
  const projectId = process.env.OPENBULLET_FCM_PROJECT_ID, credentialFile = process.env.OPENBULLET_FCM_CREDENTIALS;
  const sendWake = projectId && credentialFile ? require('./fcm').createFcmSender({ projectId, credentialFile }) : undefined;
  const blobs = require('./blobs').blobStoreFromEnv();
  createHub({ trustProxyLoopback, sendWake, blobs, maxConnectionsPerAddress }).listen(port, host, () =>
    console.log(`Pullet Hub protocol 2 listening on ${host}:${port}${blobs ? ' (blob storage on)' : ''}`));
}
