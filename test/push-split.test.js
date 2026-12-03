const test = require('node:test');
const assert = require('node:assert/strict');
const pc = require('../push-crypto');

// 每段上限与 Dart 的 PushCrypto.maxPartChars 一致：16384 个 UTF-16 码元。
const head = { kind: 'dm', senderId: 'a'.repeat(64), recipientId: 'b'.repeat(64), messageId: '3f2b8c1d-5e6a-4b7c-8d9e-0a1b2c3d4e5f',
  sentAt: 1700000000000, textHash: 'h', identityKey: 'k', sig: 's' };

test('the per-part cap is the 16384 code units written in the protocol', () => {
  assert.equal(pc.MAX_PART_CHARS, 16384);
});

test('splitText never makes a part longer than the cap, however well the text compresses', () => {
  const text = 'z'.repeat(pc.MAX_PART_CHARS * 3);
  const { parts, truncated } = pc.splitText(head, text);
  assert.equal(parts.length, 3);
  assert.ok(parts.every(part => part.length <= pc.MAX_PART_CHARS));
  assert.equal(parts.join(''), text);
  assert.equal(truncated, false);
});

test('one grapheme cluster longer than the cap is cut by code points and nothing is lost', () => {
  const text = 'e' + String.fromCharCode(0x301).repeat(pc.MAX_PART_CHARS + 5000);
  const { parts, truncated } = pc.splitText(head, text);
  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => part.length <= pc.MAX_PART_CHARS));
  assert.equal(parts.join(''), text);
  assert.equal(truncated, false);
});

test('text beyond MAX_CHUNKS capped parts is truncated', () => {
  const { parts, truncated } = pc.splitText(head, 'y'.repeat(pc.MAX_PART_CHARS * (pc.MAX_CHUNKS + 1)));
  assert.equal(parts.length, pc.MAX_CHUNKS);
  assert.ok(parts.every(part => part.length === pc.MAX_PART_CHARS));
  assert.equal(truncated, true);
});

test('a grapheme cluster of two hundred thousand code points is cut by code points without a stack error', () => {
  const text = 'e' + String.fromCharCode(0x301).repeat(200000);
  const { parts, truncated } = pc.splitText(head, text);
  assert.equal(parts.length, pc.MAX_CHUNKS);
  assert.ok(parts.every(part => part.length === pc.MAX_PART_CHARS));
  assert.ok(text.startsWith(parts.join('')));
  assert.equal(truncated, true);
});

test('text after a huge grapheme cluster is kept', () => {
  const text = 'e' + String.fromCharCode(0x301).repeat(20000) + 'tail text';
  const { parts, truncated } = pc.splitText(head, text);
  assert.ok(parts.every(part => part.length <= pc.MAX_PART_CHARS));
  assert.equal(parts.join(''), text);
  assert.equal(truncated, false);
});
