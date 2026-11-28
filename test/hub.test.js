const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { WebSocket } = require('ws');

function identity(name = 'Test device') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const id = crypto.createHash('sha256').update(raw).digest('hex');
  return { id, privateKey, publicKey: raw.toString('base64url'), profile: { id, name, color: 0xff5577bb, avatar: null, version: 1 } };
}

async function start(t, options = {}) {
  const { createHub } = require('../index');
  const server = createHub(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const sockets = new Set();
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return { server, url: `ws://127.0.0.1:${server.address().port}/v2/hub`, sockets };
}

async function connect(hub, person, register = true, headers = {}, options = {}) {
  const ws = new WebSocket(hub.url, { headers, ...options });
  hub.sockets.add(ws);
  const queue = [];
  const waiters = [];
  ws.on('message', (data, binary) => {
    const message = binary ? data : JSON.parse(data.toString());
    const index = waiters.findIndex((entry) => entry.predicate(message));
    if (index < 0) queue.push(message);
    else waiters.splice(index, 1)[0].resolve(message);
  });
  function next(predicate = () => true) {
    const index = queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const entry = { predicate, resolve: (value) => { clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => { waiters.splice(waiters.indexOf(entry), 1); reject(new Error('message timeout')); }, 2000);
      waiters.push(entry);
    });
  }
  const challenge = await next((msg) => msg.type === 'hub.challenge');
  assert.equal(challenge.protocol, 2);
  assert.equal(Buffer.from(challenge.nonce, 'base64url').length, 32);
  const client = { ws, next, send: (msg) => ws.send(JSON.stringify(msg)), person, challenge };
  client.registration = () => ({
    type: 'client.register', deviceId: person.id, publicKey: person.publicKey,
    signature: crypto.sign(null, Buffer.from(`openBullet/hub/2\n${challenge.nonce}\n${person.id}`), person.privateKey).toString('base64url'),
    profile: person.profile, platform: 'test',
  });
  if (register) {
    client.send(client.registration());
    assert.equal((await next((msg) => msg.type === 'hub.registered')).deviceId, person.id);
  }
  return client;
}

async function pair(a, b) {
  a.send({ type: 'pairing.createCode', requestId: 'create' });
  const created = await a.next((msg) => msg.type === 'pairing.codeCreated');
  assert.equal(created.requestId, 'create');
  assert.match(created.code, /^\d{6}$/);
  b.send({ type: 'pairing.useCode', code: created.code, requestId: 'use' });
  const used = await b.next((msg) => msg.type === 'pairing.success');
  assert.equal(used.requestId, 'use');
  assert.equal(used.peerId, a.person.id);
  assert.equal(used.isInitiator, true);
  assert.equal((await a.next((msg) => msg.type === 'pairing.success')).isInitiator, false);
  return created.code;
}

async function stream(a, b, id = crypto.randomBytes(16).toString('hex')) {
  a.send({ type: 'stream.open', streamId: id, targetId: b.person.id });
  assert.equal((await a.next((msg) => msg.type === 'stream.ready')).streamId, id);
  assert.equal((await b.next((msg) => msg.type === 'stream.incoming')).sourceId, a.person.id);
  return id;
}

function binary(id, bytes = Buffer.from('opaque TLS')) {
  return Buffer.concat([Buffer.from(id, 'hex'), bytes]);
}

function closed(ws) {
  return new Promise((resolve) => ws.once('close', (code) => resolve(code)));
}

test('import does not listen and exports a server factory', () => {
  const result = spawnSync(process.execPath, ['-e', "const assert=require('node:assert/strict'); const {createHub}=require('./index'); assert.equal(typeof createHub,'function'); process.exit(0)"], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('forged identity cannot register or replace a live identity', async (t) => {
  const hub = await start(t);
  const person = identity();
  const live = await connect(hub, person);
  const forged = await connect(hub, identity('forger'), false);
  const bad = forged.registration();
  bad.deviceId = person.id;
  bad.profile.id = person.id;
  forged.send(bad);
  assert.equal((await forged.next((msg) => msg.type === 'hub.error')).error, 'INVALID_IDENTITY');
  const duplicate = await connect(hub, person, false);
  duplicate.send(duplicate.registration());
  assert.equal((await duplicate.next((msg) => msg.type === 'hub.error')).error, 'IDENTITY_IN_USE');
  live.send({ type: 'hub.ping' });
  assert.equal((await live.next()).type, 'hub.pong');
});

test('a reconnecting device replaces its own dead connection after a quick probe', async (t) => {
  const hub = await start(t, { duplicateProbeMs: 200 });
  const person = identity();
  const stale = await connect(hub, person);
  // A half-open connection: the server's ping never reaches this client, so no pong comes back.
  stale.ws._socket.pause();
  const first = await connect(hub, person, false);
  first.send(first.registration());
  assert.equal((await first.next((msg) => msg.type === 'hub.error')).error, 'IDENTITY_IN_USE');
  await new Promise((resolve) => setTimeout(resolve, 400));
  const retry = await connect(hub, person, false);
  retry.send(retry.registration());
  assert.equal((await retry.next((msg) => msg.type === 'hub.registered')).deviceId, person.id);
});

test('a live connection is kept when a duplicate registration arrives', async (t) => {
  const hub = await start(t, { duplicateProbeMs: 200 });
  const person = identity();
  const live = await connect(hub, person);
  const duplicate = await connect(hub, person, false);
  duplicate.send(duplicate.registration());
  assert.equal((await duplicate.next((msg) => msg.type === 'hub.error')).error, 'IDENTITY_IN_USE');
  await new Promise((resolve) => setTimeout(resolve, 400));
  live.send({ type: 'hub.ping' });
  assert.equal((await live.next((msg) => msg.type === 'hub.pong')).type, 'hub.pong');
  const again = await connect(hub, person, false);
  again.send(again.registration());
  assert.equal((await again.next((msg) => msg.type === 'hub.error')).error, 'IDENTITY_IN_USE');
});

test('duplicate probe gets its full reply window across the regular heartbeat', async (t) => {
  let heartbeat;
  const setInterval = global.setInterval;
  t.mock.method(global, 'setInterval', (callback, delay, ...args) => {
    if (delay === 30_000) heartbeat = callback;
    return setInterval(callback, delay, ...args);
  });
  const hub = await start(t, { duplicateProbeMs: 200 });
  const person = identity();
  const live = await connect(hub, person, true, {}, { autoPong: false });
  live.ws.on('ping', (data) => {
    const timer = setTimeout(() => {
      if (live.ws.readyState === WebSocket.OPEN) live.ws.pong(data);
    }, 40);
    t.after(() => clearTimeout(timer));
  });
  const duplicate = await connect(hub, person, false);
  duplicate.send(duplicate.registration());
  assert.equal((await duplicate.next((msg) => msg.type === 'hub.error')).error, 'IDENTITY_IN_USE');
  heartbeat();
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(live.ws.readyState, WebSocket.OPEN);
  live.send({ type: 'hub.ping' });
  assert.equal((await live.next((msg) => msg.type === 'hub.pong')).type, 'hub.pong');
});

for (const kind of ['application', 'ping']) {
  test(`inbound activity (${kind}) cancels a duplicate probe without a pong`, async (t) => {
    const hub = await start(t, { duplicateProbeMs: 100 });
    const person = identity();
    const live = await connect(hub, person, true, {}, { autoPong: false });
    const activity = setInterval(() => {
      if (live.ws.readyState !== WebSocket.OPEN) return;
      if (kind === 'application') live.send({ type: 'hub.ping' });
      else live.ws.ping();
    }, 10);
    t.after(() => clearInterval(activity));
    const duplicate = await connect(hub, person, false);
    duplicate.send(duplicate.registration());
    assert.equal((await duplicate.next((msg) => msg.type === 'hub.error')).error, 'IDENTITY_IN_USE');
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(live.ws.readyState, WebSocket.OPEN);
    live.send({ type: 'peer.query', requestId: 'still-online' });
    assert.deepEqual((await live.next((msg) => msg.requestId === 'still-online')).peers, {});
  });
}

test('registration binds the nonce once and validates profile ownership and name', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity(), false);
  const invalid = a.registration();
  invalid.profile = { id: identity().id, name: 'device' };
  a.send(invalid);
  assert.equal((await a.next()).error, 'INVALID_PROFILE');
  const b = await connect(hub, identity(), false);
  const empty = b.registration();
  empty.profile.name = '  ';
  b.send(empty);
  assert.equal((await b.next()).error, 'INVALID_PROFILE');
  const c = await connect(hub, identity());
  c.send(c.registration());
  assert.equal((await c.next()).error, 'ALREADY_REGISTERED');
});

test('invalid pairing codes correlate replies and peer queries report only online state for listed IDs', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  a.send({ type: 'pairing.useCode', code: '000000', requestId: 'bad-code' });
  const error = await a.next();
  assert.equal(error.error, 'INVALID_OR_EXPIRED_CODE');
  assert.equal(error.requestId, 'bad-code');
  const offline = identity().id;
  a.send({ type: 'peer.query', peerIds: [b.person.id, offline, a.person.id, 'invalid'] });
  assert.deepEqual((await a.next()).peers, { [b.person.id]: { online: true }, [offline]: { online: false } });
});

test('pairing codes are replaced, single use, and pairing creation is rate limited', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  a.send({ type: 'pairing.createCode', requestId: 'old' });
  const old = await a.next();
  a.send({ type: 'pairing.createCode', requestId: 'new' });
  const fresh = await a.next();
  b.send({ type: 'pairing.useCode', code: old.code, requestId: 'replaced' });
  assert.equal((await b.next()).error, 'INVALID_OR_EXPIRED_CODE');
  b.send({ type: 'pairing.useCode', code: fresh.code, requestId: 'fresh' });
  assert.equal((await b.next()).type, 'pairing.success');
  await a.next();
  b.send({ type: 'pairing.useCode', code: fresh.code, requestId: 'used' });
  assert.equal((await b.next()).error, 'INVALID_OR_EXPIRED_CODE');
  for (let index = 0; index < 4; index++) {
    a.send({ type: 'pairing.createCode', requestId: `limited-${index}` });
    const reply = await a.next();
    if (index === 3) { assert.equal(reply.error, 'RATE_LIMITED'); assert.equal(reply.requestId, 'limited-3'); }
  }
});

test('any registered device can open a stream to an online device and duplicate stream IDs cannot overwrite', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  const id = crypto.randomBytes(16).toString('hex');
  a.send({ type: 'stream.open', streamId: crypto.randomBytes(16).toString('hex'), targetId: a.person.id });
  assert.equal((await a.next()).error, 'INVALID_TARGET');
  // 中继不保存配对：两端是否接受由各自本地信任决定。
  await stream(a, b, id);
  b.send({ type: 'stream.open', streamId: id, targetId: a.person.id });
  assert.equal((await b.next()).error, 'STREAM_EXISTS');
  a.ws.send(binary(id));
  assert.deepEqual(await b.next(Buffer.isBuffer), binary(id));
  a.send({ type: 'stream.open', streamId: 'not-a-random-id', targetId: b.person.id });
  assert.equal((await a.next()).error, 'INVALID_STREAM_ID');
});

test('unauthenticated and unrelated sockets cannot inject bytes or close streams', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  const outsider = await connect(hub, identity());
  const anonymous = await connect(hub, identity(), false);
  await pair(a, b);
  const id = await stream(a, b);
  outsider.ws.send(binary(id));
  assert.equal((await outsider.next()).error, 'NOT_STREAM_PARTICIPANT');
  outsider.send({ type: 'stream.close', streamId: id });
  assert.equal((await outsider.next()).error, 'NOT_STREAM_PARTICIPANT');
  anonymous.ws.send(binary(id));
  assert.equal((await anonymous.next()).error, 'UNAUTHENTICATED');
  a.ws.send(binary(id));
  assert.deepEqual(await b.next(Buffer.isBuffer), binary(id));
});

test('receiver credit replenishes only consumed bytes and target disconnect cleans source streams', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  await pair(a, b);
  const id = await stream(a, b);
  b.send({ type: 'stream.credit', streamId: id, bytes: 1 });
  assert.equal((await b.next()).error, 'INVALID_CREDIT');
  const payload = binary(id, Buffer.alloc(64 * 1024));
  a.ws.send(payload);
  assert.deepEqual(await b.next(Buffer.isBuffer), payload);
  b.send({ type: 'stream.credit', streamId: id, bytes: 64 * 1024 });
  assert.equal((await a.next()).bytes, 64 * 1024);
  b.ws.close();
  assert.equal((await a.next()).type, 'stream.closed');
  a.ws.send(binary(id));
  assert.equal((await a.next()).error, 'UNKNOWN_STREAM');
});

test('sender exceeding the eight MiB window closes its stream', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  await pair(a, b);
  const id = await stream(a, b);
  const payload = binary(id, Buffer.alloc(64 * 1024));
  for (let index = 0; index < 128; index++) {
    a.ws.send(payload);
    await b.next(Buffer.isBuffer);
  }
  a.ws.send(binary(id, Buffer.from('overflow')));
  assert.equal((await a.next()).error, 'CREDIT_EXCEEDED');
  assert.equal((await b.next()).type, 'stream.closed');
});

// 2026-11-29（R3）：流按发起方分开计。同一方向最多 8 条，反方向和这台设备自己发起的不受影响。
test('stream limits count each direction separately, so a full inbound side never blocks dialling out', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  for (let index = 0; index < 8; index++) await stream(a, b);
  a.send({ type: 'stream.open', streamId: crypto.randomBytes(16).toString('hex'), targetId: b.person.id });
  assert.equal((await a.next()).error, 'STREAM_LIMIT');
  await stream(b, a);
  const c = await connect(hub, identity());
  await stream(b, c);
});

test('one address cannot fill a device with streams by rotating identities', async (t) => {
  const hub = await start(t, { trustProxyLoopback: true });
  const victim = await connect(hub, identity(), true, { 'X-Real-IP': '198.51.100.9' });
  const friend = await connect(hub, identity(), true, { 'X-Real-IP': '203.0.113.7' });
  const strangers = [];
  for (let index = 0; index < 3; index++) strangers.push(await connect(hub, identity(), true, { 'X-Real-IP': '192.0.2.66' }));
  for (const stranger of strangers.slice(0, 2)) for (let index = 0; index < 8; index++) await stream(stranger, victim);
  strangers[2].send({ type: 'stream.open', streamId: crypto.randomBytes(16).toString('hex'), targetId: victim.person.id });
  assert.equal((await strangers[2].next()).error, 'STREAM_LIMIT', 'sixteen streams from one address is the most it gets');
  await stream(friend, victim);
  await stream(victim, friend);
});

test('a device takes at most 64 inbound streams in all', async (t) => {
  const hub = await start(t, { trustProxyLoopback: true });
  const victim = await connect(hub, identity(), true, { 'X-Real-IP': '198.51.100.9' });
  for (let address = 1; address <= 4; address++) {
    for (let person = 0; person < 2; person++) {
      const sender = await connect(hub, identity(), true, { 'X-Real-IP': `192.0.2.${address}` });
      for (let index = 0; index < 8; index++) await stream(sender, victim);
    }
  }
  const late = await connect(hub, identity(), true, { 'X-Real-IP': '192.0.2.99' });
  late.send({ type: 'stream.open', streamId: crypto.randomBytes(16).toString('hex'), targetId: victim.person.id });
  assert.equal((await late.next()).error, 'STREAM_LIMIT');
  await stream(victim, late);
});

test('a stream with no traffic either way is closed after the idle limit, a busy one stays', async (t) => {
  const hub = await start(t, { streamIdleMs: 300 });
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  const busy = await stream(a, b), idle = await stream(a, b);
  for (let tick = 0; tick < 8; tick++) {
    a.ws.send(binary(busy));
    assert.equal((await b.next((message) => Buffer.isBuffer(message))).subarray(16).toString(), 'opaque TLS');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal((await a.next((message) => message.type === 'stream.closed')).streamId, idle);
  assert.equal((await b.next((message) => message.type === 'stream.closed')).streamId, idle);
  a.ws.send(binary(busy));
  assert.equal((await b.next((message) => Buffer.isBuffer(message))).subarray(16).toString(), 'opaque TLS', 'the busy stream is still open');
});

test('the relay keeps no state: a restart forgets nothing it needs and writes no file', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbullet-hub-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'pairs.json');
  fs.writeFileSync(stateFile, 'not json: the old file is ignored, not parsed or removed');
  const alice = identity('Alice');
  const bob = identity('Bob');
  const first = await start(t, { stateFile });
  const a = await connect(first, alice);
  const b = await connect(first, bob);
  await pair(a, b);
  await registerPush(b, 'device-b-token');
  a.ws.terminate();
  b.ws.terminate();
  await new Promise((resolve) => first.server.close(resolve));
  const second = await start(t, { stateFile });
  const a2 = await connect(second, alice);
  const b2 = await connect(second, bob);
  a2.send({ type: 'peer.query', peerIds: [bob.id, identity().id] });
  assert.deepEqual((await a2.next()).peers[bob.id], { online: true });
  await stream(a2, b2);
  assert.deepEqual(fs.readdirSync(dir), ['pairs.json']);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), 'not json: the old file is ignored, not parsed or removed');
});

test('binary payloads above 64 KiB and websocket frames above 512 KiB are rejected', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  await pair(a, b);
  const id = await stream(a, b);
  a.ws.send(binary(id, Buffer.alloc(64 * 1024 + 1)));
  assert.equal((await a.next()).error, 'INVALID_BINARY_FRAME');
  const whenClosed = closed(a.ws);
  a.ws.send(JSON.stringify({ type: 'hub.ping', padding: 'x'.repeat(512 * 1024) }));
  assert.equal(await whenClosed, 1009);
});

test('registration rejects replayed proof and enforces avatar and grapheme limits', async (t) => {
  const hub = await start(t);
  const person = identity();
  const a = await connect(hub, person, false);
  const replay = a.registration();
  a.ws.close();
  const b = await connect(hub, person, false);
  b.send(replay);
  assert.equal((await b.next()).error, 'INVALID_IDENTITY');
  const c = await connect(hub, identity('👨‍👩‍👧‍👦'.repeat(20)), false);
  c.send(c.registration());
  assert.equal((await c.next()).type, 'hub.registered');
  const d = await connect(hub, identity('a'.repeat(21)), false);
  d.send(d.registration());
  assert.equal((await d.next()).error, 'INVALID_PROFILE');
  const e = await connect(hub, identity(), false);
  const oversized = e.registration();
  oversized.profile.avatar = Buffer.alloc(256 * 1024 + 1).toString('base64');
  e.send(oversized);
  assert.equal((await e.next()).error, 'INVALID_PROFILE');
  const f = await connect(hub, identity(), false);
  const accepted = f.registration();
  accepted.profile.avatar = Buffer.alloc(256 * 1024).toString('base64');
  f.send(accepted);
  assert.equal((await f.next()).type, 'hub.registered');
});

test('pairing guesses remain rate limited after reconnecting the same identity', async (t) => {
  const hub = await start(t);
  const person = identity();
  const a = await connect(hub, person);
  for (let index = 0; index < 5; index++) {
    a.send({ type: 'pairing.useCode', code: '000000', requestId: String(index) });
    assert.equal((await a.next()).error, 'INVALID_OR_EXPIRED_CODE');
  }
  const whenClosed = closed(a.ws);
  a.ws.close();
  await whenClosed;
  const b = await connect(hub, person);
  b.send({ type: 'pairing.useCode', code: '000000', requestId: 'limited' });
  const reply = await b.next();
  assert.equal(reply.error, 'RATE_LIMITED');
  assert.equal(reply.requestId, 'limited');
});

test('unrelated participants cannot credit a stream and peer forwarding has no bypass', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  const c = await connect(hub, identity());
  await pair(a, b);
  const id = await stream(a, b);
  c.send({ type: 'stream.credit', streamId: id, bytes: 1 });
  assert.equal((await c.next()).error, 'NOT_STREAM_PARTICIPANT');
  c.send({ type: 'peer.forward', targetId: b.person.id, payload: 'bypass' });
  assert.equal((await c.next()).error, 'UNKNOWN_MESSAGE');
  a.send({ type: 'stream.close', streamId: id });
  assert.equal((await b.next()).type, 'stream.closed');
  a.send({ type: 'stream.close', streamId: id });
  assert.equal((await a.next()).error, 'UNKNOWN_STREAM');
});

test('health reports protocol 2 without identity or profile information', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity('Private name'));
  const response = await fetch(hub.url.replace('ws:', 'http:').replace('/v2/hub', '/health'));
  const result = await response.json();
  assert.equal(result.protocol, 2);
  assert.deepEqual(result.features, ['stateless']);
  assert.equal(JSON.stringify(result).includes(a.person.id), false);
  assert.equal(JSON.stringify(result).includes('Private name'), false);
});

// 2026-11-29（R3）：同一地址 10 分钟里猜错 5 次就停 10 分钟，换身份也一样。
test('pairing code guesses are rate limited across rotating identities at one address', async (t) => {
  const hub = await start(t);
  for (let index = 0; index < 6; index++) {
    const client = await connect(hub, identity());
    client.send({ type: 'pairing.useCode', code: '000000', requestId: 'guess' });
    assert.equal((await client.next()).error, index === 5 ? 'RATE_LIMITED' : 'INVALID_OR_EXPIRED_CODE');
    client.ws.close();
  }
});

test('the whole relay stops taking guesses once the shared budget for the window is used up', async (t) => {
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);
  const hub = await start(t, { trustProxyLoopback: true, pairingGuessBudget: 3 });
  for (let index = 0; index < 4; index++) {
    const client = await connect(hub, identity(), true, { 'X-Real-IP': `192.0.2.${index + 1}` });
    client.send({ type: 'pairing.useCode', code: '000000' });
    assert.equal((await client.next()).error, index === 3 ? 'RATE_LIMITED' : 'INVALID_OR_EXPIRED_CODE');
  }
  now += 10 * 60_000;
  const later = await connect(hub, identity(), true, { 'X-Real-IP': '192.0.2.50' });
  later.send({ type: 'pairing.useCode', code: '000000' });
  assert.equal((await later.next()).error, 'INVALID_OR_EXPIRED_CODE', 'a new window starts again');
});

test('query without peer IDs returns nothing because the relay keeps no pairs', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  await pair(a, b);
  a.send({ type: 'peer.query' });
  assert.deepEqual((await a.next()).peers, {});
});

test('half closing a stream preserves delayed response bytes until both directions finish', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const b = await connect(hub, identity());
  await pair(a, b);
  const id = await stream(a, b);
  a.ws.send(binary(id, Buffer.from('request tail')));
  a.send({ type: 'stream.finish', streamId: id });
  assert.deepEqual(await b.next(), binary(id, Buffer.from('request tail')));
  assert.equal((await b.next()).type, 'stream.finish');
  a.ws.send(binary(id, Buffer.from('cannot send after finish')));
  assert.equal((await a.next()).error, 'STREAM_FINISHED');
  await new Promise((resolve) => setTimeout(resolve, 20));
  b.ws.send(binary(id, Buffer.from('delayed response tail')));
  b.send({ type: 'stream.finish', streamId: id });
  assert.deepEqual(await a.next(), binary(id, Buffer.from('delayed response tail')));
  assert.equal((await a.next()).type, 'stream.finish');
  await stream(a, b, id);
});

test('deep unknown registration fields cannot crash pairing or presence replies', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity(), false);
  const registration = JSON.stringify(a.registration()).replace('"profile":{', `"profile":{"unknown":${'['.repeat(12_000)}0${']'.repeat(12_000)},`);
  a.ws.send(registration);
  assert.equal((await a.next()).type, 'hub.registered');
  const b = await connect(hub, identity());
  await pair(a, b);
  b.send({ type: 'peer.query', peerIds: [a.person.id] });
  assert.deepEqual((await b.next()).peers[a.person.id], { online: true });
});

test('nested stream IDs and request IDs cannot crash error or code replies', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  const nested = `${'['.repeat(12_000)}0${']'.repeat(12_000)}`;
  a.ws.send(`{"type":"stream.open","streamId":${nested}}`);
  assert.equal((await a.next()).error, 'INVALID_STREAM_ID');
  a.ws.send(`{"type":"pairing.createCode","requestId":${nested}}`);
  assert.equal((await a.next()).type, 'pairing.codeCreated');
  a.send({ type: 'hub.ping' });
  assert.equal((await a.next()).type, 'hub.pong');
});


test('registration rejects profiles whose color would fail the peer application parser', async (t) => {
  const hub = await start(t);
  for (const color of [null, 'blue', 1.5]) {
    const client = await connect(hub, identity(), false);
    const registration = client.registration();
    registration.profile.color = color;
    client.send(registration);
    assert.equal((await client.next()).error, 'INVALID_PROFILE');
  }
});


test('proxy headers are ignored by default when enforcing address guess limits', async (t) => {
  const hub = await start(t);
  for (let index = 0; index < 6; index++) {
    const client = await connect(hub, identity(), true, { 'X-Real-IP': `192.0.2.${index + 1}` });
    client.send({ type: 'pairing.useCode', code: '000000' });
    assert.equal((await client.next()).error, index === 5 ? 'RATE_LIMITED' : 'INVALID_OR_EXPIRED_CODE');
  }
});

test('trusted loopback proxy keeps separate address quotas for different real client IPs', async (t) => {
  const hub = await start(t, { trustProxyLoopback: true });
  for (const ip of ['192.0.2.1', '192.0.2.2', '2001:db8::1', '2001:db8::2']) {
    const client = await connect(hub, identity(), true, { 'X-Real-IP': ip });
    for (let guess = 0; guess < 5; guess++) {
      client.send({ type: 'pairing.useCode', code: '000000' });
      assert.equal((await client.next()).error, 'INVALID_OR_EXPIRED_CODE');
    }
  }
});

test('trusted proxy cannot bypass the device guess limit by changing the real IP', async (t) => {
  const hub = await start(t, { trustProxyLoopback: true });
  const person = identity();
  for (const ip of ['192.0.2.1', '192.0.2.2']) {
    const client = await connect(hub, person, true, { 'X-Real-IP': ip });
    for (let guess = 0; guess < 5; guess++) {
      client.send({ type: 'pairing.useCode', code: '000000' });
      assert.equal((await client.next()).error, 'INVALID_OR_EXPIRED_CODE');
    }
    const whenClosed = closed(client.ws);
    client.ws.close();
    await whenClosed;
  }
  const third = await connect(hub, person, true, { 'X-Real-IP': '192.0.2.3' });
  third.send({ type: 'pairing.useCode', code: '000000', requestId: 'same-device' });
  const reply = await third.next();
  assert.equal(reply.error, 'RATE_LIMITED');
  assert.equal(reply.requestId, 'same-device');
});

test('invalid or multiple real IP values fall back to the socket address', async (t) => {
  const hub = await start(t, { trustProxyLoopback: true });
  const headers = ['invalid', '192.0.2.1, 192.0.2.2', '192.0.2.1:1234', '999.0.0.1', 'not-an-ip', 'invalid'];
  for (const [index, header] of headers.entries()) {
    const client = await connect(hub, identity(), true, { 'X-Real-IP': header });
    client.send({ type: 'pairing.useCode', code: '000000' });
    assert.equal((await client.next()).error, index === 5 ? 'RATE_LIMITED' : 'INVALID_OR_EXPIRED_CODE', header);
  }
});

async function pushResponse(client, message) {
  client.send(message); client.send({ type: 'hub.ping' });
  const response = await client.next();
  if (response.type !== 'hub.pong') assert.deepEqual(await client.next(), { type: 'hub.pong' });
  return response;
}

async function registerPush(client, token, extra = {}) {
  assert.deepEqual(await pushResponse(client, { type: 'push.register', token, ...extra }), { type: 'push.registered' });
}

test('push blocked sources cannot wake through either entry while other paired sources can', async t => {
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const hub = await start(t, { sendWake: async token => { calls.push(token); } });
  const a = await connect(hub, identity()), b = await connect(hub, identity()), c = await connect(hub, identity());
  await pair(a, b); await pair(c, b);
  await registerPush(b, 'device-b-token', { blockedPeerIds: [a.person.id] });
  await registerPush(a, 'device-a-token', { deviceId: b.person.id, blockedPeerIds: [] });
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, []);
  assert.deepEqual(await pushResponse(c, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, ['device-b-token']);
  await registerPush(b, 'device-b-token', { blockedPeerIds: [] });
  now += 10000;
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, ['device-b-token', 'device-b-token']);
  await registerPush(b, 'device-b-token', { blockedPeerIds: [a.person.id] });
  const disconnected = closed(b.ws); b.ws.terminate(); await disconnected;
  a.send({ type: 'peer.query', peerIds: [b.person.id] }); await a.next();
  now += 10000;
  for (const client of [a, c]) {
    const streamId = crypto.randomBytes(16).toString('hex');
    client.send({ type: 'stream.open', streamId, targetId: b.person.id });
    assert.deepEqual(await client.next(), { type: 'stream.error', error: 'PEER_OFFLINE', streamId });
    assert.equal(calls.length, client === a ? 2 : 3);
  }
});

test('push tokens and blocklists live only in memory and are forgotten on restart', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbullet-push-blocks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'pairs.json'), alice = identity(), bob = identity(), charlie = identity();
  const firstCalls = [];
  const first = await start(t, { stateFile, sendWake: async token => { firstCalls.push(token); } });
  const a = await connect(first, alice), b = await connect(first, bob), c = await connect(first, charlie);
  await registerPush(b, 'device-b-token', { blockedPeerIds: [alice.id] });
  // 设备离线后令牌仍在内存里，供唤醒使用。
  const disconnected = closed(b.ws); b.ws.terminate(); await disconnected;
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: bob.id }), { type: 'hub.pong' });
  assert.deepEqual(await pushResponse(c, { type: 'push.wake', targetId: bob.id }), { type: 'hub.pong' });
  assert.deepEqual(firstCalls, ['device-b-token']);
  assert.equal(fs.existsSync(stateFile), false);
  a.ws.terminate(); c.ws.terminate(); await new Promise(resolve => first.server.close(resolve));
  const calls = [];
  const second = await start(t, { stateFile, sendWake: async token => { calls.push(token); } });
  const c2 = await connect(second, charlie);
  assert.deepEqual(await pushResponse(c2, { type: 'push.wake', targetId: bob.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(stateFile), false);
});

test('push blocklists validate the array limit and every identity', async t => {
  const hub = await start(t), a = await connect(hub, identity());
  for (const blockedPeerIds of [null, 'invalid', {}, ['invalid'], [123], Array(1025).fill(a.person.id)]) {
    assert.deepEqual(await pushResponse(a, { type: 'push.register', token: 'device-a-token', blockedPeerIds }),
      { type: 'hub.error', error: 'INVALID_PUSH_BLOCKED_PEERS' });
  }
  await registerPush(a, 'device-a-token', { blockedPeerIds: Array(1024).fill(a.person.id) });
});

test('push registration requires a signed device and cannot replace another device token', async t => {
  const calls = [];
  const hub = await start(t, { sendWake: async token => { calls.push(token); } });
  const unauthenticated = await connect(hub, identity(), false);
  for (const type of ['push.register', 'push.wake']) {
    unauthenticated.send({ type, token: 'forged-token', targetId: identity().id });
    assert.equal((await unauthenticated.next()).error, 'UNAUTHENTICATED');
  }
  const a = await connect(hub, identity()), b = await connect(hub, identity());
  await pair(a, b);
  await registerPush(b, 'device-b-token');
  await registerPush(a, 'device-a-token', { deviceId: b.person.id, targetId: b.person.id });
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  assert.deepEqual(await pushResponse(b, { type: 'push.wake', targetId: a.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, ['device-b-token', 'device-a-token']);
});

test('push registration validates tokens and null removes only the current device token', async t => {
  const calls = [];
  const hub = await start(t, { sendWake: async token => { calls.push(token); } });
  const a = await connect(hub, identity()), b = await connect(hub, identity());
  await pair(a, b);
  for (const token of [undefined, '', ' ', 'a b', 'a\nb', 'a\0b', 'x'.repeat(4097), false, 123, {}]) {
    assert.deepEqual(await pushResponse(a, { type: 'push.register', token }), { type: 'hub.error', error: 'INVALID_PUSH_TOKEN' });
  }
  await registerPush(a, 'x'.repeat(4096));
  await registerPush(b, 'device-b-token');
  await registerPush(a, null, { deviceId: b.person.id });
  assert.deepEqual(await pushResponse(b, { type: 'push.wake', targetId: a.person.id }), { type: 'hub.pong' });
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, ['device-b-token']);
});

test('push wake rejects invalid targets and wakes any registered device without exposing its token', async t => {
  const calls = [];
  const hub = await start(t, { sendWake: async token => { calls.push(token); } });
  const a = await connect(hub, identity()), b = await connect(hub, identity());
  await registerPush(b, 'private-device-token');
  for (const targetId of [a.person.id, 'invalid', {}]) {
    assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId }), { type: 'hub.error', error: 'INVALID_TARGET' });
  }
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, ['private-device-token']);
});

test('push wake shares a target cooldown with offline streams and sender failures do not affect the hub', async t => {
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const hub = await start(t, { sendWake: async token => { calls.push(token); throw new Error('private-sender-result'); } });
  const a = await connect(hub, identity()), b = await connect(hub, identity()), c = await connect(hub, identity());
  await pair(a, b); await pair(a, c);
  await registerPush(b, 'device-b-token'); await registerPush(c, 'device-c-token');
  const disconnected = closed(b.ws); b.ws.terminate(); await disconnected;
  a.send({ type: 'peer.query', peerIds: [b.person.id] });
  assert.deepEqual((await a.next()).peers, { [b.person.id]: { online: false } });
  const offlineStream = async () => {
    const streamId = crypto.randomBytes(16).toString('hex');
    a.send({ type: 'stream.open', streamId, targetId: b.person.id });
    assert.deepEqual(await a.next(), { type: 'stream.error', error: 'PEER_OFFLINE', streamId });
  };
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  await offlineStream();
  now += 9999;
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, ['device-b-token']);
  now++;
  await offlineStream();
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: c.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, ['device-b-token', 'device-b-token', 'device-c-token']);
  await stream(a, c);
  assert.equal(calls.length, 3);
});

test('push registration and paired wake keep working when no sender is configured', async t => {
  const hub = await start(t);
  const a = await connect(hub, identity()), b = await connect(hub, identity());
  await pair(a, b); await registerPush(b, 'device-b-token');
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  await stream(a, b);
});

test('FCM startup enables the adapter only when both environment values are present', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbullet-fcm-startup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const capture = path.join(root, 'sender.json'), preload = path.join(root, 'preload.js');
  fs.writeFileSync(preload, `const fs=require('node:fs'),Module=require('node:module'),load=Module._load;
Module._load=function(id,parent,...args){if(id==='./fcm'){return{createFcmSender(options){fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(options));return async()=>{};}};}return load.call(this,id,parent,...args);};
setImmediate(()=>process.exit(0));`);
  for (const values of [{}, { OPENBULLET_FCM_PROJECT_ID: 'test-project' },
    { OPENBULLET_FCM_CREDENTIALS: '/unused-service-account.json' },
    { OPENBULLET_FCM_PROJECT_ID: 'test-project', OPENBULLET_FCM_CREDENTIALS: '/unused-service-account.json' }]) {
    const env = { ...process.env, PORT: '0', HOST: '127.0.0.1', HUB_STATE_FILE: path.join(root, 'pairs.json') };
    delete env.OPENBULLET_FCM_PROJECT_ID; delete env.OPENBULLET_FCM_CREDENTIALS;
    fs.rmSync(capture, { force: true });
    const result = spawnSync(process.execPath, ['--require', preload, path.join(__dirname, '..', 'index.js')],
      { env: { ...env, ...values }, encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 0, result.stderr);
    if (Object.keys(values).length === 2) {
      assert.deepEqual(JSON.parse(fs.readFileSync(capture, 'utf8')),
        { projectId: 'test-project', credentialFile: '/unused-service-account.json' });
    } else { assert.equal(fs.existsSync(capture), false); }
  }
});

// 2026-11-29（R3）：每个来源地址的连接数有上限，在升级握手时就拒绝；断开一条又能连。
test('each source address gets a bounded number of connections', async (t) => {
  const hub = await start(t, { maxConnectionsPerAddress: 3 });
  const clients = [];
  for (let index = 0; index < 3; index++) clients.push(await connect(hub, identity(), index < 2));
  const refused = new WebSocket(hub.url);
  refused.on('error', () => {}); // 被拒绝的握手随后会报“连接建立前已关闭”，这里不关心。
  const status = await new Promise((resolve) => refused.on('unexpected-response', (_, response) => resolve(response.statusCode)));
  assert.equal(status, 429);
  const whenClosed = closed(clients[2].ws);
  clients[2].ws.close();
  await whenClosed;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await connect(hub, identity());
});

test('ping floods are cut off and presence and push registration are rate limited', async (t) => {
  const hub = await start(t);
  const a = await connect(hub, identity());
  for (let index = 0; index < 30; index++) {
    a.send({ type: 'push.register', token: `token-${index}` });
    assert.equal((await a.next()).type, 'push.registered');
  }
  a.send({ type: 'push.register', token: 'one-too-many' });
  assert.equal((await a.next()).error, 'RATE_LIMITED');
  for (let index = 0; index < 120; index++) {
    a.send({ type: 'peer.query', peerIds: [], requestId: String(index) });
    assert.equal((await a.next()).type, 'peer.status');
  }
  a.send({ type: 'peer.query', peerIds: [], requestId: 'flood' });
  assert.deepEqual(await a.next(), { type: 'hub.error', error: 'RATE_LIMITED', requestId: 'flood' });
  const b = await connect(hub, identity());
  const whenClosed = closed(b.ws);
  for (let index = 0; index < 121; index++) b.send({ type: 'hub.ping' });
  assert.equal(await whenClosed, 1008);
});

test('push tokens of devices gone for longer than the retention period no longer wake them', async (t) => {
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const day = 24 * 3600_000;
  const hub = await start(t, { sendWake: async (token) => { calls.push(token); }, pushRetentionMs: 30 * day });
  const a = await connect(hub, identity()), b = await connect(hub, identity());
  await registerPush(b, 'device-b-token');
  const disconnected = closed(b.ws); b.ws.terminate(); await disconnected;
  a.send({ type: 'peer.query', peerIds: [b.person.id] });
  assert.deepEqual((await a.next()).peers, { [b.person.id]: { online: false } }, 'the relay has seen it go');
  now += 29 * day;
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, ['device-b-token'], 'still woken within the retention period');
  now += 2 * day;
  assert.deepEqual(await pushResponse(a, { type: 'push.wake', targetId: b.person.id }), { type: 'hub.pong' });
  assert.deepEqual(calls, ['device-b-token']);
});

test('when push storage is full the device offline the longest makes room', async (t) => {
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const hub = await start(t, { sendWake: async (token) => { calls.push(token); }, maxPushDevices: 2 });
  const waker = await connect(hub, identity());
  const people = [identity(), identity(), identity()];
  for (const [index, person] of people.entries()) {
    const client = await connect(hub, person);
    await registerPush(client, `token-${index}`);
    const disconnected = closed(client.ws); client.ws.terminate(); await disconnected;
    waker.send({ type: 'peer.query', peerIds: [person.id] });
    assert.deepEqual((await waker.next()).peers, { [person.id]: { online: false } });
    now += 1000;
  }
  for (const person of people) {
    now += 20_000;
    assert.deepEqual(await pushResponse(waker, { type: 'push.wake', targetId: person.id }), { type: 'hub.pong' });
  }
  assert.deepEqual(calls, ['token-1', 'token-2'], 'the first device, offline the longest, was dropped');
});
