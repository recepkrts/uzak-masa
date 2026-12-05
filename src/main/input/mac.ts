import koffi from 'koffi';
import { MAC_KEYS } from './keymaps.ts';
import type { NativeInput } from './index.ts';

const MODIFIERS: Readonly<Record<string, bigint>> = {
  Shift: 0x20000n, Control: 0x40000n, Alt: 0x80000n, Meta: 0x100000n,
};
const ALL_MODIFIERS = 0x1e0000n;
const HID_EVENT_TAP = 0;
const CLICK_STATE_FIELD = 1;
// Tarayıcı düğme sırası: sol, orta, sağ. CoreGraphics: sol 0, sağ 1, orta 2.
const BUTTONS = [
  { id: 0, down: 1, up: 2, drag: 6 },
  { id: 2, down: 25, up: 26, drag: 27 },
  { id: 1, down: 3, up: 4, drag: 7 },
] as const;

export function createMacInput(): NativeInput {
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  koffi.struct('CGPoint', { x: 'double', y: 'double' });

  const mouseEvent = cg.func('void *CGEventCreateMouseEvent(void *source, uint32_t type, CGPoint point, uint32_t button)');
  const keyEvent = cg.func('void *CGEventCreateKeyboardEvent(void *source, uint16_t key, bool down)');
  const wheelEvent = cg.func('void *CGEventCreateScrollWheelEvent2(void *source, uint32_t units, uint32_t count, int32_t w1, int32_t w2, int32_t w3)');
  const setField = cg.func('void CGEventSetIntegerValueField(void *event, uint32_t field, int64_t value)');
  const getFlags = cg.func('uint64_t CGEventGetFlags(void *event)');
  const setFlags = cg.func('void CGEventSetFlags(void *event, uint64_t flags)');
  const post = cg.func('void CGEventPost(uint32_t tap, void *event)');
  const release = cf.func('void CFRelease(void *ref)');

  let modifiers = 0n;
  const dispatch = (event: unknown) => {
    if (!event) return;
    const base = BigInt(getFlags(event)) & ~ALL_MODIFIERS;
    setFlags(event, base | modifiers);
    post(HID_EVENT_TAP, event);
    release(event);
  };

  return {
    supports: (code) => Object.hasOwn(MAC_KEYS, code),
    move({ x, y }, held) {
      const type = held === null ? 5 : BUTTONS[held].drag;
      dispatch(mouseEvent(null, type, { x, y }, held === null ? 0 : BUTTONS[held].id));
    },
    button(button, down, { x, y }, clicks) {
      const b = BUTTONS[button];
      const event = mouseEvent(null, down ? b.down : b.up, { x, y }, b.id);
      if (event) setField(event, CLICK_STATE_FIELD, clicks);
      dispatch(event);
    },
    wheel(dx, dy) {
      dispatch(wheelEvent(null, 0, 2, Math.round(-dy), Math.round(-dx), 0));
    },
    key(code, down, heldKeys) {
      modifiers = 0n;
      for (const held of heldKeys) modifiers |= MODIFIERS[held.replace(/(Left|Right)$/, '')] ?? 0n;
      dispatch(keyEvent(null, MAC_KEYS[code]!, down));
    },
  };
}
