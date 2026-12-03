const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const pc = require('../push-crypto');
const { createPushGateway, createApnsSender, createGatewayForwarder, pushGatewayFromEnv, resultOf } = require('../push');

const hex = () => crypto.randomBytes(32).toString('hex');
const UUID = '7f0c3a52-8d1e-4a8b-9f0e-1c2d3e4f5a6b';
const NOW = 1700000000000;

function setup(overrides = {}) {
  const keys = pc.generateKeyPair();
  const targetId = hex(), senderId = hex();
  const fields = { v: 1, platform: 'ios', env: 'sandbox', bundle: 'dev.openbullet.openBullet', token: 'a'.repeat(64),
    deviceId: targetId, senderId, exp: Math.floor(NOW / 1000) + 30 * 86400, ...overrides };
  const credential = pc.sealCredential(keys.publicKey, fields);
  const request = { credential, targetId, senderId, messageId: UUID, index: 1, total: 3, body: 'c2VhbGVk' };
  return { keys, fields, credential, request };
}

test('credentials round trip and tampering is rejected', () => {
  const { keys, fields, credential } = setup();
  assert.deepEqual(pc.openCredential(keys.privateKey, credential), fields);
  const bytes = pc.unb64(credential); bytes[bytes.length - 1] ^= 1;
  assert.throws(() => pc.openCredential(keys.privateKey, pc.b64(bytes)));
  assert.throws(() => pc.openCredential(pc.generateKeyPair().privateKey, credential));
});

test('the gateway checks target, sender, bundle and expiry before sending', async () => {
  const sent = [];
  const apns = async args => { sent.push(args); return 202; };
  const now = () => NOW;
  const ok = setup();
  const deliver = createPushGateway({ privateKey: ok.keys.privateKey, apns, now });
  assert.deepEqual(await deliver(ok.request), { status: 202 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].token, 'a'.repeat(64));
  assert.equal(sent[0].env, 'sandbox');
  assert.equal(sent[0].collapseId, crypto.createHash('sha256').update(UUID).digest('hex').slice(0, 32));
  assert.deepEqual(sent[0].payload, { aps: { alert: { 'loc-key': 'PUSH_NEW_MESSAGE' }, 'mutable-content': 1, sound: 'default' },
    m: UUID, i: 1, n: 3, b: 'c2VhbGVk' });
  assert.deepEqual(await deliver({ ...ok.request, targetId: hex() }), { status: 403 });
  assert.deepEqual(await deliver({ ...ok.request, senderId: hex() }), { status: 403 });
  assert.deepEqual(await deliver({ ...ok.request, credential: 'Z2FyYmFnZQ' }), { status: 403 });
  assert.deepEqual(await deliver({ ...ok.request, index: 3 }), { status: 400 });
  assert.deepEqual(await deliver({ ...ok.request, body: '!' }), { status: 400 });
  const other = setup({ bundle: 'com.example.other' });
  const deliverOther = createPushGateway({ privateKey: other.keys.privateKey, apns, now });
  assert.deepEqual(await deliverOther(other.request), { status: 403 });
  const expired = setup({ exp: Math.floor(NOW / 1000) - 1 });
  const deliverExpired = createPushGateway({ privateKey: expired.keys.privateKey, apns, now });
  assert.deepEqual(await deliverExpired(expired.request), { status: 410 });
  assert.equal(sent.length, 1);
  for (const value of [deliver, deliverOther, deliverExpired]) value.close();
});

test('android credentials go to FCM with the same data fields and unknown routes are unavailable', async () => {
  const calls = [];
  const android = setup({ platform: 'android', env: undefined, bundle: 'dev.openbullet.open_bullet' });
  const deliver = createPushGateway({ privateKey: android.keys.privateKey, fcm: async (token, data) => { calls.push({ token, data }); return 410; },
    now: () => NOW });
  assert.deepEqual(await deliver(android.request), { status: 410 });
  assert.deepEqual(calls, [{ token: 'a'.repeat(64), data: { m: UUID, i: 1, n: 3, b: 'c2VhbGVk' } }]);
  deliver.close();
  const crossed = setup({ platform: 'android', env: undefined }); // 安卓凭证配 iOS 包名
  const deliverCrossed = createPushGateway({ privateKey: crossed.keys.privateKey, fcm: async () => 202, now: () => NOW });
  assert.deepEqual(await deliverCrossed(crossed.request), { status: 403 });
  deliverCrossed.close();
  const ios = setup({ env: 'staging' });
  const noRoute = createPushGateway({ privateKey: ios.keys.privateKey, apns: async () => 202, now: () => NOW });
  assert.deepEqual(await noRoute(ios.request), { status: 503 });
  noRoute.close();
});

test('tokens are checked per platform and rate limited by their normalized form', async () => {
  const sent = [];
  const upper = setup({ token: 'AB'.repeat(32) });
  const deliver = createPushGateway({ privateKey: upper.keys.privateKey, apns: async args => { sent.push(args.token); return 202; },
    now: () => NOW, perTokenPerMinute: 1 });
  assert.deepEqual(await deliver(upper.request), { status: 202 });
  assert.deepEqual(sent, ['ab'.repeat(32)]);
  // 同一令牌换大小写不算新令牌：限流照样生效。
  const again = pc.sealCredential(upper.keys.publicKey, { ...upper.fields, token: 'ab'.repeat(32) });
  assert.deepEqual(await deliver({ ...upper.request, credential: again }), { status: 429 });
  for (const token of [`../../3/device/${'a'.repeat(64)}`, `${'a'.repeat(64)}?1`, `${'a'.repeat(64)} `, 'a'.repeat(63)]) {
    const bad = setup({ token });
    const deliverBad = createPushGateway({ privateKey: bad.keys.privateKey, apns: async () => 202, now: () => NOW });
    assert.deepEqual(await deliverBad(bad.request), { status: 403 }, token);
    deliverBad.close();
  }
  deliver.close();
});

test('the gateway limits each system token per minute', async () => {
  let now = NOW;
  const ok = setup();
  const deliver = createPushGateway({ privateKey: ok.keys.privateKey, apns: async () => 202, now: () => now, perTokenPerMinute: 3 });
  for (let n = 0; n < 3; n++) assert.deepEqual(await deliver(ok.request), { status: 202 });
  assert.deepEqual(await deliver(ok.request), { status: 429 });
  now += 60_001;
  assert.deepEqual(await deliver(ok.request), { status: 202 });
  deliver.close();
});

function fakeHttp2(responses) {
  const requests = [];
  const connect = host => {
    const session = new EventEmitter();
    session.closed = false; session.destroyed = false; session.close = () => { session.closed = true; };
    session.request = headers => {
      const stream = new EventEmitter();
      let body = '';
      stream.close = () => {};
      stream.end = text => {
        body = text;
        const [status, reply] = responses.shift();
        requests.push({ host, headers, body: JSON.parse(body) });
        setImmediate(() => {
          stream.emit('response', { ':status': status });
          if (reply) stream.emit('data', Buffer.from(JSON.stringify(reply)));
          stream.emit('end');
        });
      };
      return stream;
    };
    return session;
  };
  return { requests, connect };
}

test('APNs requests carry a valid ES256 token and map Apple responses', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pullet-apns-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const keyFile = path.join(root, 'AuthKey_TEST.p8');
  await fs.writeFile(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const fake = fakeHttp2([[200], [410, { reason: 'Unregistered' }], [400, { reason: 'BadDeviceToken' }], [429], [500]]);
  const send = createApnsSender({ teamId: 'TEAMID1234', keyId: 'KEYID12345', keyFile, connect: fake.connect, now: () => NOW });
  const args = { env: 'production', bundle: 'dev.openbullet.openBullet', token: 'b'.repeat(64), collapseId: 'c'.repeat(32), payload: { m: UUID } };
  assert.deepEqual([await send(args), await send(args), await send(args), await send(args), await send(args)], [202, 410, 410, 429, 503]);
  const first = fake.requests[0];
  assert.equal(first.host, 'https://api.push.apple.com');
  assert.equal(first.headers[':path'], `/3/device/${'b'.repeat(64)}`);
  assert.equal(first.headers['apns-topic'], 'dev.openbullet.openBullet');
  assert.equal(first.headers['apns-push-type'], 'alert');
  assert.equal(first.headers['apns-priority'], '10');
  assert.equal(first.headers['apns-collapse-id'], 'c'.repeat(32));
  const [header, claims, signature] = first.headers.authorization.replace('bearer ', '').split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'ES256', kid: 'KEYID12345' });
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), { iss: 'TEAMID1234', iat: NOW / 1000 });
  assert.equal(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url')), true);
  // 同一个令牌在 50 分钟内复用。
  assert.equal(new Set(fake.requests.map(r => r.headers.authorization)).size, 1);
  send.close();
});

test('the forwarder passes the status through and hides network errors', async () => {
  const seen = [];
  const forward = createGatewayForwarder('https://gateway.invalid/v2/push', {
    fetch: async (url, options) => { seen.push({ url, body: JSON.parse(options.body) }); return new Response(null, { status: 410 }); } });
  assert.deepEqual(await forward({ a: 1 }), { status: 410 });
  assert.deepEqual(seen, [{ url: 'https://gateway.invalid/v2/push', body: { a: 1 } }]);
  const broken = createGatewayForwarder('https://gateway.invalid/v2/push', { fetch: async () => { throw new Error('private'); } });
  assert.deepEqual(await broken({}), { status: 503 });
});

test('environment picks a local gateway, a forwarder the operator turned on, or nothing by default', async () => {
  const warnings = [];
  for (const setting of [undefined, '', ' ', 'off', 'yes', 'gateway.example/v2/push']) {
    assert.equal(pushGatewayFromEnv(setting === undefined ? {} : { HUB_PUSH_GATEWAY: setting }, { warn: w => warnings.push(w) }),
      undefined, `${setting}`);
  }
  assert.equal(warnings.length, 2, 'an unrecognised value is reported, an unset or "off" one is not');
  const realFetch = globalThis.fetch, urls = [];
  globalThis.fetch = async url => { urls.push(url); return new Response(null, { status: 202 }); };
  try {
    for (const setting of ['on', ' https://gateway.example/v2/push ']) {
      const forwarder = pushGatewayFromEnv({ HUB_PUSH_GATEWAY: setting });
      assert.equal(forwarder.local, false);
      assert.deepEqual(await forwarder.deliver({}), { status: 202 });
    }
  } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(urls, ['https://openbullet-sg.duckdns.org/v2/push', 'https://gateway.example/v2/push']);
  const { privateKey } = pc.generateKeyPair();
  const local = pushGatewayFromEnv({ HUB_PUSH_GATEWAY_KEY: pc.b64(privateKey) });
  assert.equal(local.local, true);
  local.deliver.close();
  const fromFile = pushGatewayFromEnv({ HUB_PUSH_GATEWAY_KEY_FILE: '/secret/key' },
    { readKey: file => { assert.equal(file, '/secret/key'); return `${pc.b64(privateKey)}\n`; } });
  assert.equal(fromFile.local, true);
  fromFile.deliver.close();
  assert.deepEqual([202, 403, 410, 429, 503, 400].map(resultOf), ['accepted', 'invalid', 'invalid', 'limited', 'unavailable', 'unavailable']);
});

test('text splits on grapheme boundaries, every chunk fits and long text is truncated', () => {
  const head = { kind: 'dm', senderId: hex(), recipientId: hex(), messageId: UUID, sentAt: NOW, textHash: 'h', identityKey: 'k', sig: 's' };
  const short = pc.splitText(head, 'hello 👋🏽');
  assert.deepEqual(short, { parts: ['hello 👋🏽'], truncated: false });
  const random = crypto.randomBytes(30000).toString('base64'); // 压不小的文字，逼出多片
  const long = pc.splitText(head, random);
  assert.equal(long.parts.length, pc.MAX_CHUNKS);
  assert.equal(long.truncated, true);
  assert.ok(random.startsWith(long.parts.join('')));
  for (const part of long.parts) assert.ok(pc.packChunk({ ...head, truncated: true }, part).length <= pc.CHUNK_PLAIN - 2);
  const emoji = '👨‍👩‍👧‍👦'.repeat(2000);
  for (const part of pc.splitText(head, emoji).parts) assert.equal(part.length % '👨‍👩‍👧‍👦'.length, 0);
});
