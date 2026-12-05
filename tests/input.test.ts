import assert from 'node:assert/strict';
import { test } from 'node:test';
import koffi from 'koffi';
import { InputController, type NativeInput } from '../src/main/input/index.ts';
import { MAC_KEYS, WINDOWS_KEYS } from '../src/main/input/keymaps.ts';
import { createMacInput } from '../src/main/input/mac.ts';
import { defineInputStruct, toAbsolute } from '../src/main/input/windows.ts';

test('basılı tuş ve düğmeler oturum sonunda bırakılır, bilinmeyen tuş yok sayılır', () => {
  const log: string[] = [];
  const native: NativeInput = {
    supports: (code) => Object.hasOwn(MAC_KEYS, code),
    move: (p, held) => log.push(`move ${p.x},${p.y} ${held}`),
    button: (b, down) => log.push(`button ${b} ${down}`),
    wheel: () => {},
    key: (code, down, held) => log.push(`key ${code} ${down} [${[...held]}]`),
  };
  const input = new InputController(native, (x, y) => ({ x: x * 100, y: y * 100 }));
  input.handle({ k: 'key', code: 'constructor', down: true });
  input.handle({ k: 'key', code: 'KeyA', down: false });
  input.handle({ k: 'key', code: 'ShiftLeft', down: true });
  input.handle({ k: 'button', button: 0, down: true, x: 0.5, y: 0.5, clicks: 1 });
  input.handle({ k: 'move', x: 1, y: 1 });
  input.release();
  input.release();
  assert.deepEqual(log, [
    'key ShiftLeft true [ShiftLeft]', 'button 0 true', 'move 100,100 0',
    'button 0 false', 'key ShiftLeft false []',
  ]);
});

test('tuş tablolarında aynı koda giden iki tuş yok', () => {
  for (const map of [MAC_KEYS, WINDOWS_KEYS]) {
    const codes = Object.values(map);
    assert.equal(new Set(codes).size, codes.length);
  }
});

test('Windows INPUT yapısı 64 bitte 40 bayttır, koordinatlar uçlara oturur', () => {
  const type = defineInputStruct();
  assert.equal(koffi.sizeof(type), 40);
  assert.equal(koffi.offsetof(type, 'u'), 8);
  assert.equal(toAbsolute(-1920, -1920, 3840), 0);
  assert.equal(toAbsolute(1919, -1920, 3840), 65535);
});

// Yalnızca sistem işlevlerini bağlar; fareyi veya klavyeyi hareket ettirmez.
test('macOS işlevleri yüklenir', { skip: process.platform !== 'darwin' }, () => {
  assert.equal(createMacInput().supports('KeyA'), true);
  assert.equal(createMacInput.length, 0);
});
