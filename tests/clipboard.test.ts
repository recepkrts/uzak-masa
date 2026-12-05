import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ClipboardSync, MAX_CLIPBOARD_BYTES, normalizeLineEndings, type ClipboardBackend,
} from '../src/main/clipboard.ts';

function fake(initial = '') {
  const state = { text: initial, seq: 0, reads: 0 };
  const backend: ClipboardBackend = {
    sequence: async () => state.seq,
    readText: async () => { state.reads++; return state.text; },
    writeText: async (text) => { state.text = text; state.seq++; },
  };
  const copy = (text: string) => { state.text = text; state.seq++; };
  return { state, backend, copy };
}

function setup(platform: NodeJS.Platform = 'darwin', initial = '') {
  const board = fake(initial);
  const sent: string[] = [];
  const skipped: string[] = [];
  const sync = new ClipboardSync({
    backend: board.backend, platform, send: (t) => sent.push(t), skipped: (r) => skipped.push(r),
  });
  return { ...board, sync, sent, skipped };
}

test('pano: önceden kopyalanan metin gönderilmez, sonraki değişiklik bir kez gönderilir', async () => {
  const c = setup('darwin', 'eski gizli metin');
  await c.sync.start();
  await c.sync.poll();
  assert.deepEqual(c.sent, []);
  assert.equal(c.state.reads, 0, 'değişiklik yokken içerik okunmamalı');
  c.copy('yeni metin');
  await c.sync.poll();
  await c.sync.poll();
  assert.deepEqual(c.sent, ['yeni metin']);
  assert.equal(c.state.reads, 1);
});

test('pano: karşıdan gelen metin geri gönderilmez, satır sonları sisteme uyar', async () => {
  const c = setup('win32');
  await c.sync.start();
  assert.equal(await c.sync.apply('a\nb'), true);
  assert.equal(c.state.text, 'a\r\nb');
  await c.sync.poll();
  assert.deepEqual(c.sent, []);
  assert.equal(normalizeLineEndings('a\r\nb\rc', 'darwin'), 'a\nb\nc');
});

test('pano: kapalıyken hiçbir şey okunmaz, yazılmaz ve gönderilmez', async () => {
  const c = setup();
  assert.equal(await c.sync.apply('x'), false);
  c.copy('y');
  await c.sync.poll();
  await c.sync.start();
  c.sync.stop();
  c.copy('z');
  await c.sync.poll();
  assert.equal(await c.sync.apply('w'), false);
  assert.deepEqual(c.sent, []);
  assert.equal(c.state.text, 'z');
  assert.equal(c.state.reads, 0);
});

test('pano: çok uzun veya boş metin aktarılmaz', async () => {
  const c = setup();
  await c.sync.start();
  const big = 'ğ'.repeat(MAX_CLIPBOARD_BYTES / 2 + 1); // UTF-8'de 2 bayt
  c.copy(big);
  await c.sync.poll();
  assert.deepEqual(c.sent, []);
  assert.deepEqual(c.skipped, ['too-large']);
  assert.equal(await c.sync.apply(big), false);
  assert.equal(await c.sync.apply(''), false);
  assert.equal(c.state.text, big);
});

test('pano: kapatılıp açılınca araya giren eski okuma yeni oturuma gönderilmez', async () => {
  const board = fake();
  let release!: () => void;
  const slow: ClipboardBackend = {
    ...board.backend,
    readText: () => new Promise((resolve) => { release = () => resolve(board.state.text); }),
  };
  const sent: string[] = [];
  const sync = new ClipboardSync({ backend: slow, platform: 'darwin', send: (t) => sent.push(t) });
  await sync.start();
  board.copy('önceki oturum');
  const pending = sync.poll();
  await new Promise((r) => setImmediate(r));
  sync.stop();
  await sync.start();
  release();
  await pending;
  assert.deepEqual(sent, []);
});
