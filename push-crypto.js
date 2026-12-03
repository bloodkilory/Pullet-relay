// 离线推送的加密格式。网关只用 openCredential；其余函数给测试向量和测试用，
// 应用端（Dart、Swift）各自实现同一格式，并对照 test/vectors/push-v1.json。
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const CREDENTIAL_INFO = 'pullet-push-credential-v1';
const CHUNK_INFO = 'pullet-push-v1';
const CHUNK_PLAIN = 2560; // 每片补齐后的明文长度：2 字节长度 + 压缩数据 + 补零
const MAX_CHUNKS = 8;
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');

const b64 = value => Buffer.from(value).toString('base64url');
const unb64 = value => Buffer.from(value, 'base64url');

function publicKeyFromRaw(raw) {
  if (raw.length !== 32) throw new Error('INVALID_KEY');
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64(raw) }, format: 'jwk' });
}
function privateKeyFromRaw(raw) {
  if (raw.length !== 32) throw new Error('INVALID_KEY');
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: 'der', type: 'pkcs8' });
}
const rawPublic = key => unb64(crypto.createPublicKey(key).export({ format: 'jwk' }).x);
const rawPrivate = key => unb64(key.export({ format: 'jwk' }).d);

function generateKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync('x25519');
  return { privateKey: rawPrivate(privateKey), publicKey: rawPublic(privateKey) };
}

// 临时 X25519 + HKDF-SHA256(salt = 临时公钥 ‖ 收件公钥) + AES-256-GCM。输出：临时公钥(32) ‖ 随机数(12) ‖ 密文 ‖ 标签(16)。
function seal(recipientPublic, plaintext, info, aad, { ephemeralPrivate, nonce } = {}) {
  const ephemeral = ephemeralPrivate ? privateKeyFromRaw(ephemeralPrivate) : crypto.generateKeyPairSync('x25519').privateKey;
  const ephemeralPublic = rawPublic(ephemeral);
  const shared = crypto.diffieHellman({ privateKey: ephemeral, publicKey: publicKeyFromRaw(recipientPublic) });
  const key = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([ephemeralPublic, recipientPublic]), info, 32));
  const iv = nonce ?? crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([ephemeralPublic, iv, body, cipher.getAuthTag()]);
}

function open(recipientPrivate, sealed, info, aad) {
  if (sealed.length < 32 + 12 + 16) throw new Error('INVALID_SEALED');
  const ephemeralPublic = sealed.subarray(0, 32), iv = sealed.subarray(32, 44);
  const body = sealed.subarray(44, sealed.length - 16), tag = sealed.subarray(sealed.length - 16);
  const privateKey = privateKeyFromRaw(recipientPrivate);
  const shared = crypto.diffieHellman({ privateKey, publicKey: publicKeyFromRaw(ephemeralPublic) });
  const key = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([ephemeralPublic, rawPublic(privateKey)]), info, 32));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad); decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

const sealCredential = (gatewayPublic, fields, options) =>
  b64(seal(gatewayPublic, Buffer.from(JSON.stringify(fields)), CREDENTIAL_INFO, Buffer.from(CREDENTIAL_INFO), options));
const openCredential = (gatewayPrivate, credential) =>
  JSON.parse(open(gatewayPrivate, unb64(credential), CREDENTIAL_INFO, Buffer.from(CREDENTIAL_INFO)).toString('utf8'));

// 规范 JSON：键按字典序、无空白。签名和 textHash 的输入都用它，Dart、Swift 必须一致。
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const chunkAad = (messageId, index, total) => Buffer.from(`${messageId}:${index}:${total}`);

const packChunk = (head, part) => zlib.deflateRawSync(Buffer.from(canonical({ head, part })));

function padChunk(compressed) {
  if (compressed.length > CHUNK_PLAIN - 2) throw new Error('CHUNK_TOO_LARGE');
  const out = Buffer.alloc(CHUNK_PLAIN);
  out.writeUInt16BE(compressed.length, 0); compressed.copy(out, 2);
  return out;
}

// 按字素边界切段：每段不超过 MAX_PART_CHARS 个码元，配上占位头压缩后不超过 budget。占位头与真实头压缩后可差约 20 字节，所以默认留 SPLIT_MARGIN 余量；
// 调用方仍要用真实头复核（padChunk 超长会抛错）。超过 MAX_CHUNKS 的部分不推送，头部标 truncated。
const SPLIT_MARGIN = 64;
// 每段最多多少个 UTF-16 码元（与 Dart 的 PushCrypto.maxPartChars 一致）：高度重复的文字压缩后很小，不设上限一片能装下几十万字。
const MAX_PART_CHARS = 16384;
// 每次只切一个窗口（最多两段长）：一段装不下超过 MAX_PART_CHARS 个字素簇，整段文字一次切开在旧版 Node 上会耗尽内存。
function splitText(head, text, budget = CHUNK_PLAIN - 2 - SPLIT_MARGIN) {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const fits = part => part.length <= MAX_PART_CHARS && packChunk({ ...head, truncated: true }, part).length <= budget;
  const parts = [];
  let pos = 0;
  while (pos < text.length && parts.length < MAX_CHUNKS) {
    const end = Math.min(text.length, pos + 2 * MAX_PART_CHARS);
    const graphemes = [...segmenter.segment(text.slice(pos, end))].map(s => s.segment);
    // 窗口末尾的字素簇可能被截断，留到下一个窗口；只剩一个时它本身就超长，下面按码点拆。
    if (end < text.length && graphemes.length > 1) graphemes.pop();
    // 单个字素簇（大量组合符）一片装不下或超过段长上限：只把它拆成码点，正常文字不受影响。
    const cluster = graphemes[0];
    if ([...cluster].length > 1 && (end < text.length && graphemes.length === 1 || !fits(cluster))) {
      graphemes.splice(0, 1, ...cluster);
    }
    let low = 1, high = graphemes.length, best = 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (fits(graphemes.slice(0, mid).join(''))) { best = mid; low = mid + 1; }
      else high = mid - 1;
    }
    const part = graphemes.slice(0, best).join('');
    parts.push(part);
    pos += part.length;
  }
  if (parts.length === 0) parts.push('');
  return { parts, truncated: pos < text.length };
}

module.exports = {
  CREDENTIAL_INFO, CHUNK_INFO, CHUNK_PLAIN, MAX_CHUNKS, SPLIT_MARGIN, MAX_PART_CHARS,
  b64, unb64, generateKeyPair, seal, open, sealCredential, openCredential,
  canonical, chunkAad, packChunk, padChunk, splitText,
};
