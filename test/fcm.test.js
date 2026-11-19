const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

async function fixture(t, { authStatus = 200, sendStatus = 200, authBody } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-fcm-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credentialFile = path.join(root, 'service-account.json');
  await fs.writeFile(credentialFile, JSON.stringify({ type: 'service_account', client_email: 'wake@example.invalid',
    private_key_id: 'test-key', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: 'https://untrusted.invalid/token' }), { mode: 0o600 });
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    requests.push({ path: request.url, headers: request.headers, body });
    response.setHeader('content-type', 'application/json');
    if (request.url === '/oauth') {
      response.statusCode = authStatus;
      response.end(authBody ?? JSON.stringify({ access_token: 'private-access-token', expires_in: 3600, token_type: 'Bearer' }));
    } else {
      assert.equal(request.url, '/send');
      response.statusCode = sendStatus;
      response.end(JSON.stringify({ name: 'synthetic-message-id', private: 'private-service-response' }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  });
  const destinations = [];
  const fetch = (url, options) => {
    destinations.push(url);
    const route = url === 'https://oauth2.googleapis.com/token' ? '/oauth' : '/send';
    if (route === '/send') assert.equal(url, 'https://fcm.googleapis.com/v1/projects/test-project/messages:send');
    return globalThis.fetch(`http://127.0.0.1:${server.address().port}${route}`, options);
  };
  const sender = options => require('../fcm').createFcmSender({ projectId: 'test-project', credentialFile, fetch, ...options });
  return { sender, credentialFile, publicKey, requests, destinations };
}

test('FCM signs the official OAuth assertion and sends only a high priority wake hint', async t => {
  const context = await fixture(t);
  const now = 1700000000123;
  await context.sender({ now: () => now })('private-device-token');
  const oauth = context.requests[0];
  assert.equal(oauth.path, '/oauth');
  assert.match(oauth.headers['content-type'], /^application\/x-www-form-urlencoded/);
  const form = new URLSearchParams(oauth.body);
  assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header, claims, signature] = form.get('assertion').split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'RS256', typ: 'JWT', kid: 'test-key' });
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), { iss: 'wake@example.invalid',
    scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token',
    iat: 1700000000, exp: 1700003600 });
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), context.publicKey,
    Buffer.from(signature, 'base64url')), true);
  const sent = context.requests[1];
  assert.equal(sent.headers.authorization, 'Bearer private-access-token');
  assert.deepEqual(JSON.parse(sent.body), { message: { token: 'private-device-token',
    data: { type: 'openbullet.wake' }, android: { priority: 'HIGH' } } });
  assert.deepEqual(context.destinations, ['https://oauth2.googleapis.com/token',
    'https://fcm.googleapis.com/v1/projects/test-project/messages:send']);
});

test('FCM reuses an access token and refreshes it near expiry', async t => {
  const context = await fixture(t);
  let now = 1700000000000;
  const send = context.sender({ now: () => now });
  await send('device-one'); await send('device-two');
  now += 3539000; await send('device-three');
  assert.equal(context.requests.filter(row => row.path === '/oauth').length, 1);
  now += 2000; await send('device-four');
  assert.equal(context.requests.filter(row => row.path === '/oauth').length, 2);
  assert.equal(context.requests.filter(row => row.path === '/send').length, 4);
});

test('concurrent FCM wakes share one OAuth exchange', async t => {
  const context = await fixture(t);
  const send = context.sender();
  await Promise.all(['one', 'two', 'three'].map(token => send(token)));
  assert.equal(context.requests.filter(row => row.path === '/oauth').length, 1);
  assert.equal(context.requests.filter(row => row.path === '/send').length, 3);
});

test('OAuth HTTP and malformed responses expose only a fixed authentication error', async t => {
  for (const options of [{ authStatus: 401, authBody: 'private-service-response' },
    { authBody: 'private-invalid-json' }, { authBody: '{"access_token":"private-access-token","expires_in":0}' }]) {
    const context = await fixture(t, options);
    await assert.rejects(context.sender()('private-device-token'), error => {
      assert.equal(error.code, 'FCM_AUTH_FAILED'); assert.equal(error.message, 'FCM_AUTH_FAILED');
      assert.equal(error.cause, undefined); return true;
    });
    assert.equal(context.requests.filter(row => row.path === '/send').length, 0);
  }
});

test('FCM HTTP and network failures expose only a fixed send error', async t => {
  const context = await fixture(t, { sendStatus: 503 });
  await assert.rejects(context.sender()('private-device-token'), error => {
    assert.equal(error.code, 'FCM_SEND_FAILED'); assert.equal(error.message, 'FCM_SEND_FAILED');
    assert.equal(error.cause, undefined); return true;
  });
  const send = context.sender({ fetch: async (url, options) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response('{"access_token":"private-access-token","expires_in":3600}');
    }
    throw new Error('private-device-token private-access-token private-service-response');
  } });
  await assert.rejects(send('private-device-token'), { code: 'FCM_SEND_FAILED', message: 'FCM_SEND_FAILED' });
});

test('invalid credentials and OAuth network errors never expose key material', async t => {
  const context = await fixture(t);
  await fs.writeFile(context.credentialFile, '{"private_key":"private-key-material"');
  await assert.rejects(context.sender()('private-device-token'), { code: 'FCM_AUTH_FAILED', message: 'FCM_AUTH_FAILED' });
  await fs.writeFile(context.credentialFile, JSON.stringify({ type: 'service_account',
    client_email: 'wake@example.invalid', private_key: 'private-key-material' }));
  await assert.rejects(context.sender()('private-device-token'), { code: 'FCM_AUTH_FAILED', message: 'FCM_AUTH_FAILED' });
  assert.equal(context.requests.length, 0);
  const valid = await fixture(t);
  const send = valid.sender({ fetch: async () => { throw new Error('private-key-material private-access-token'); } });
  await assert.rejects(send('private-device-token'), { code: 'FCM_AUTH_FAILED', message: 'FCM_AUTH_FAILED' });
});
