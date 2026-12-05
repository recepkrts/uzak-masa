// İki gerçek uygulama kopyasını yerel sunucu üzerinden bağlar.
// Ekran yerine uygulama penceresi paylaşılır; tek tuş olarak eşlenmemiş F24 gönderilir.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createSignalingServer } from '../src/server/server.ts';

const electron = createRequire(import.meta.url)('electron');
const root = mkdtempSync(join(tmpdir(), 'uzak-masa-e2e-'));
const running = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(label, get, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const value = await get(); if (value) return value; } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error(`Zaman aşımı: ${label}${last ? ` (${last.message})` : ''}`);
}

async function launch(name, port, hidden) {
  // Gerçek pano yerine her kopya kendi test dosyasını kullanır.
  const env = {
    ...process.env, UZAK_MASA_PROFILE: join(root, name), UZAK_MASA_TEST_PATTERN: '1',
    UZAK_MASA_TEST_CLIPBOARD: join(root, `${name}-pano.txt`),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [
    '.', `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    '--use-mock-keychain', ...(hidden ? ['--hidden'] : []),
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  running.add(child);
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const targets = async () => (await fetch(`http://127.0.0.1:${port}/json`)).json();
  let target;
  try {
    target = await until(`${name} penceresi`, async () =>
      (await targets()).find((t) => t.url.endsWith('/index.html')));
  } catch (error) {
    throw new Error(`${error.message}\n--- ${name} ---\n${log}`);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, 'open');
  let seq = 0;
  const waiting = new Map();
  const consoleLog = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.method === 'Runtime.consoleAPICalled') {
      consoleLog.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    }
    if (m.method === 'Runtime.exceptionThrown') consoleLog.push(JSON.stringify(m.params.exceptionDetails));
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    waiting.set(++seq, resolve);
    ws.send(JSON.stringify({ id: seq, method, params }));
  });
  await send('Runtime.enable');
  const run = async (expression) => {
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  };
  await until(`${name} arayüzü`, () => run('document.getElementById("device-id").textContent'));
  return {
    run, targets, consoleLog, log: () => log,
    screenshot: async (path) => {
      const { result } = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path, Buffer.from(result.data, 'base64'));
    },
    stop: async () => {
      ws.terminate();
      const exited = once(child, 'exit');
      child.kill();
      await exited;
      running.delete(child);
    },
  };
}

// RTCPeerConnection örneklerini istatistik okumak için saklar.
const SPY = `(() => { const P = RTCPeerConnection; window.peers = [];
  window.RTCPeerConnection = class extends P { constructor(c) { super(c); window.peers.push(this); } }; })()`;
const stat = (type, field) => `(async () => { let n = 0;
  for (const s of (await window.peers.at(-1).getStats()).values()) if (s.type === '${type}') n += s.${field} ?? 0;
  return n; })()`;

const server = createSignalingServer({ allowedDevices: null });
let host;
let controller;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  const online = (app) => until('çevrimiçi', () =>
    app.run('document.getElementById("status").dataset.state === "online"'));

  // Çevrimiçi durumu yalnızca pencere görünürken yenilenir.
  controller = await launch('controller', 9341, false);
  await controller.run(`desktop.setServerUrl(${JSON.stringify(url)})`);
  await online(controller);
  const controllerId = (await controller.run('desktop.getState()')).deviceId;

  // Kimlik kalıcı mı? Güven ayarı da yeniden açılışta dosyadan yüklenir.
  host = await launch('host', 9342, false);
  const hostId = (await host.run('desktop.getState()')).deviceId;
  await host.stop();
  const keyFile = readFileSync(join(root, 'host', 'identity.bin'));
  assert.equal(keyFile.includes('privateKey'), false, 'gizli anahtar diskte şifreli olmalı');
  writeFileSync(join(root, 'host', 'settings.json'), JSON.stringify({
    serverUrl: url, unattended: true,
    trusted: [{ id: controllerId, label: 'Test cihazı', access: 'control' }],
  }));
  host = await launch('host', 9342, false);
  assert.equal((await host.run('desktop.getState()')).deviceId, hostId, 'kimlik kalıcı olmalı');
  await online(host);
  console.log('✔ kimlik şifreli ve kalıcı, iki cihaz çevrimiçi');
  if (process.env.E2E_SCREENSHOT) await host.screenshot(process.env.E2E_SCREENSHOT);

  const denied = await host.run(
    'navigator.mediaDevices.getDisplayMedia({video:true}).then(() => "açık", (e) => e.name)');
  assert.notEqual(denied, 'açık', 'oturum yokken ekran yakalama kapalı olmalı');
  console.log(`✔ oturum yokken ekran yakalama reddedildi (${denied})`);

  await host.run(SPY);
  await controller.run(SPY);
  await controller.run(`document.getElementById('peer-id').value = '${hostId}';
    document.getElementById('connect-form').requestSubmit()`);
  await until('WebRTC bağlantısı', () => controller.run('window.peers.at(-1)?.connectionState === "connected"'));
  console.log('✔ WebRTC bağlantısı kuruldu');

  const frames = await until('video karesi', () => controller.run(stat('inbound-rtp', 'framesDecoded')));
  const size = await until('video boyutu', () => controller.run(
    `(() => { const v = document.getElementById('screen'); return v.videoWidth && v.videoWidth + 'x' + v.videoHeight; })()`));
  console.log(`✔ görüntü geliyor (${size}, çözülen kare: ${frames})`);

  await until('gösterge', async () => (await host.targets()).some((t) => t.url.includes('/indicator.html')));
  assert.equal((await host.run('desktop.getState()')).locked, true);
  const change = await host.run(
    `desktop.addTrusted({id:'AAAA-AAAA-AAAA-AAAA',label:'x',access:'control'}).then(() => 'eklendi', () => 'reddedildi')`);
  assert.equal(change, 'reddedildi');
  console.log('✔ bağlantı göstergesi açık, ayarlar kilitli');

  await until('F24 iletimi', async () => {
    await controller.run(`window.dispatchEvent(new KeyboardEvent('keydown', {code: 'F24'}))`);
    return host.run(stat('data-channel', 'messagesReceived'));
  });
  console.log('✔ girdi kanalı çalışıyor');

  const board = (name) => join(root, `${name}-pano.txt`);
  const readBoard = (name) => { try { return readFileSync(board(name), 'utf8'); } catch { return ''; } };
  await until('pano kanalı', () => controller.run(`window.peers.at(-1).sctp && document.getElementById('clipboard-toggle').hidden === false`));
  await sleep(1200); // iki taraf da paylaşımı başlatsın
  writeFileSync(board('host'), 'uzaktan kopyalandı ğüşıöç @\n2. satır');
  await until('uzaktan buraya', () => readBoard('controller') === 'uzaktan kopyalandı ğüşıöç @\n2. satır');
  writeFileSync(board('controller'), 'buradan gönderildi');
  await until('buradan uzağa', () => readBoard('host') === 'buradan gönderildi');
  await sleep(1500);
  assert.equal(readBoard('controller'), 'buradan gönderildi', 'gelen metin geri yankılanmamalı');
  console.log('✔ pano iki yönde de aktarıldı, geri yankılanmadı');

  await controller.run(`document.getElementById('clipboard-toggle').click()`);
  assert.equal(await controller.run(`document.getElementById('clipboard-toggle').textContent`), 'Pano paylaşımı: kapalı');
  await sleep(800);
  writeFileSync(board('host'), 'kapalıyken uzakta');
  writeFileSync(board('controller'), 'kapalıyken burada');
  await sleep(2000);
  assert.equal(readBoard('controller'), 'kapalıyken burada');
  assert.equal(readBoard('host'), 'kapalıyken uzakta');
  console.log('✔ paylaşım kapatılınca iki yönde de durdu');

  const recents = async (app) => (await app.run('desktop.getState()')).recent;
  const saved = await until('son cihaz kaydı', async () => {
    const list = await recents(controller);
    return list[0]?.online === true && list;
  });
  assert.deepEqual(saved.map((d) => d.id), [hostId]);
  assert.ok(saved[0].name, 'cihazın adı kaydedilmeli');
  assert.deepEqual(await recents(host), [], 'bağlanılan tarafa kayıt eklenmemeli');
  const lockedRename = await host.run(
    `desktop.renameRecent('${hostId}', 'x').then(() => 'değişti', () => 'reddedildi')`);
  assert.equal(lockedRename, 'reddedildi');
  console.log('✔ cihaz adıyla kaydedildi ve çevrimiçi görünüyor, karşı tarafta kayıt yok');

  await controller.run(`document.getElementById('disconnect').click()`);
  await until('oturum sonu', async () => !(await host.run('desktop.getState()')).locked);
  await until('gösterge kapanışı', async () =>
    !(await host.targets()).some((t) => t.url.includes('/indicator.html')));
  assert.equal(await controller.run(`document.getElementById('viewer').hidden`), true);
  console.log('✔ bağlantı kesildi, gösterge kapandı, kilit açıldı');

  const click = (kind) => controller.run(`document.querySelector('[data-key="${kind} ${hostId}"]').click()`);
  const rowText = () => controller.run(`document.getElementById('recent').textContent`);
  await click('rename');
  await controller.run(`document.getElementById('rename-label').value = 'Ofis <b>PC</b>';
    document.getElementById('rename-form').requestSubmit()`);
  await until('yeni ad', async () => (await rowText()).includes('Ofis <b>PC</b>'));
  assert.equal(await controller.run(`document.getElementById('rename').open`), false);
  if (process.env.E2E_SCREENSHOT) {
    await controller.screenshot(process.env.E2E_SCREENSHOT.replace(/\.png$/, '-son-cihazlar.png'));
  }
  await click('connect');
  await until('listeden bağlantı', () => controller.run(
    'window.peers.length === 2 && window.peers[1].connectionState === "connected"'));
  await until('listeden bağlanınca kayıt', async () => (await recents(controller))[0].lastAt > saved[0].lastAt);
  assert.deepEqual((await recents(controller)).map((d) => d.label), ['Ofis <b>PC</b>']);
  console.log('✔ ad değişti, listeden bağlanıldı, verilen ad korundu');

  await controller.run(`document.getElementById('disconnect').click()`);
  await until('ikinci oturum sonu', async () => !(await host.run('desktop.getState()')).locked);
  const stored = JSON.parse(readFileSync(join(root, 'controller', 'settings.json'), 'utf8'));
  assert.equal(stored.recent[0].label, 'Ofis <b>PC</b>');
  assert.equal('online' in stored.recent[0], false, 'çevrimiçi durumu diske yazılmamalı');

  await host.stop();
  host = null;
  await until('çevrimdışı durumu', async () => (await rowText()).includes('Çevrimdışı'), 25000);
  console.log('✔ kapanan cihaz çevrimdışı görünüyor');
  await click('remove');
  await until('listeden çıkarma', () => controller.run(`document.getElementById('recent-section').hidden`));
  assert.deepEqual(await recents(controller), []);
  console.log('✔ cihaz listeden çıkarıldı');
} catch (error) {
  console.error('✖', error.message);
  for (const [name, app] of Object.entries({ host, controller })) {
    if (app) console.error(`--- ${name}\n${app.consoleLog.join('\n')}\n${app.log().slice(-1500)}`);
  }
  process.exitCode = 1;
} finally {
  for (const child of running) child.kill('SIGKILL');
  server.close();
  server.closeAllConnections();
  await sleep(300);
  rmSync(root, { recursive: true, force: true });
}
process.exit();
