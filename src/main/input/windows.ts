import koffi from 'koffi';
import { WINDOWS_KEYS } from './keymaps.ts';
import type { NativeInput } from './index.ts';

const MOVE = 0x0001, WHEEL = 0x0800, HWHEEL = 0x1000, VIRTUAL_DESK = 0x4000, ABSOLUTE = 0x8000;
const KEY_EXTENDED = 0x0001, KEY_UP = 0x0002, KEY_SCANCODE = 0x0008;
// Tarayıcı düğme sırası: sol, orta, sağ
const BUTTONS = [
  { down: 0x0002, up: 0x0004 },
  { down: 0x0020, up: 0x0040 },
  { down: 0x0008, up: 0x0010 },
] as const;

export function defineInputStruct() {
  const mouse = koffi.struct('MOUSEINPUT', {
    dx: 'int32_t', dy: 'int32_t', mouseData: 'int32_t',
    dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t',
  });
  const keyboard = koffi.struct('KEYBDINPUT', {
    wVk: 'uint16_t', wScan: 'uint16_t',
    dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t',
  });
  return koffi.struct('INPUT', {
    type: 'uint32_t', u: koffi.union('INPUT_UNION', { mi: mouse, ki: keyboard }),
  });
}

/** Fiziksel pikseli, sanal masaüstünün tamamına yayılan 0-65535 aralığına çevirir. */
export const toAbsolute = (value: number, origin: number, size: number) =>
  Math.round(((value - origin) * 65535) / Math.max(1, size - 1));

export function createWindowsInput(): NativeInput {
  const size = koffi.sizeof(defineInputStruct());
  const user32 = koffi.load('user32.dll');
  const sendInput = user32.func('uint32_t __stdcall SendInput(uint32_t count, INPUT *inputs, int size)');
  const metrics = user32.func('int __stdcall GetSystemMetrics(int index)');

  const mouse = (dwFlags: number, dx = 0, dy = 0, mouseData = 0) =>
    sendInput(1, [{ type: 0, u: { mi: { dx, dy, mouseData, dwFlags, time: 0, dwExtraInfo: 0 } } }], size);
  const moveTo = (point: { x: number; y: number }) =>
    mouse(
      MOVE | ABSOLUTE | VIRTUAL_DESK,
      toAbsolute(point.x, metrics(76), metrics(78)),
      toAbsolute(point.y, metrics(77), metrics(79)),
    );

  return {
    supports: (code) => Object.hasOwn(WINDOWS_KEYS, code),
    move: (point) => { moveTo(point); },
    button(button, down, point) {
      moveTo(point);
      mouse(down ? BUTTONS[button].down : BUTTONS[button].up);
    },
    wheel(dx, dy) {
      if (dy) mouse(WHEEL, 0, 0, Math.round(-dy * 1.2));
      if (dx) mouse(HWHEEL, 0, 0, Math.round(dx * 1.2));
    },
    key(code, down) {
      const scan = WINDOWS_KEYS[code]!;
      const dwFlags = KEY_SCANCODE | (scan > 0xff ? KEY_EXTENDED : 0) | (down ? 0 : KEY_UP);
      sendInput(1, [{
        type: 1, u: { ki: { wVk: 0, wScan: scan & 0xff, dwFlags, time: 0, dwExtraInfo: 0 } },
      }], size);
    },
  };
}
