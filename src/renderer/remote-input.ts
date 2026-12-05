import type { InputEvent, Platform } from '../shared/protocol.ts';

interface Options {
  video: HTMLVideoElement;
  local: Platform;
  remote: Platform;
  send(event: InputEvent): void;
}

/** Video üzerindeki fare ve klavyeyi yakalar; kapatma işlevini döndürür. */
export function captureInput({ video, local, remote, send }: Options): () => void {
  const abort = new AbortController();
  const options = { signal: abort.signal };
  const pressed = new Set<0 | 1 | 2>();
  // Mac ile Windows arasında Cmd ve Ctrl yer değiştirir: Cmd+C, karşıda Ctrl+C olur.
  const swap = (local === 'darwin') !== (remote === 'darwin');
  let pendingMove: { x: number; y: number } | null = null;
  let wheelX = 0;
  let wheelY = 0;
  let frame = 0;

  const locate = (event: MouseEvent) => {
    const box = video.getBoundingClientRect();
    const { videoWidth: vw, videoHeight: vh } = video;
    if (!vw || !vh || !box.width || !box.height) return null;
    const scale = Math.min(box.width / vw, box.height / vh);
    const x = (event.clientX - box.left - (box.width - vw * scale) / 2) / (vw * scale);
    const y = (event.clientY - box.top - (box.height - vh * scale) / 2) / (vh * scale);
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    return { x: clamp(x), y: clamp(y), inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
  };

  const flush = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (pendingMove) send({ k: 'move', ...pendingMove });
    if (wheelX || wheelY) {
      const limit = (n: number) => Math.min(5000, Math.max(-5000, n));
      send({ k: 'wheel', dx: limit(wheelX), dy: limit(wheelY) });
    }
    pendingMove = null;
    wheelX = wheelY = 0;
  };
  const schedule = () => { frame ||= requestAnimationFrame(flush); };

  const releaseAll = () => {
    flush();
    pressed.clear();
    send({ k: 'release' });
  };

  window.addEventListener('mousemove', (event) => {
    const point = locate(event);
    if (!point || (event.target !== video && !pressed.size)) return;
    if (!point.inside && !pressed.size) return;
    pendingMove = { x: point.x, y: point.y };
    schedule();
  }, options);

  video.addEventListener('mousedown', (event) => {
    const point = locate(event);
    if (!point?.inside || event.button > 2) return;
    event.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur();
    const button = event.button as 0 | 1 | 2;
    flush();
    pressed.add(button);
    const clicks = Math.min(3, Math.max(1, event.detail));
    send({ k: 'button', button, down: true, x: point.x, y: point.y, clicks });
  }, options);

  window.addEventListener('mouseup', (event) => {
    const button = event.button as 0 | 1 | 2;
    const point = locate(event);
    if (!point || !pressed.delete(button)) return;
    event.preventDefault();
    flush();
    const clicks = Math.min(3, Math.max(1, event.detail));
    send({ k: 'button', button, down: false, x: point.x, y: point.y, clicks });
  }, options);

  video.addEventListener('contextmenu', (event) => event.preventDefault(), options);
  video.addEventListener('wheel', (event) => {
    event.preventDefault();
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : 1;
    wheelX += event.deltaX * unit;
    wheelY += event.deltaY * unit;
    schedule();
  }, { ...options, passive: false });

  const remap = (code: string) => {
    if (!swap) return code;
    if (code.startsWith('Meta')) return code.replace('Meta', 'Control');
    if (code.startsWith('Control')) return code.replace('Control', 'Meta');
    return code;
  };
  const onKey = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!event.code) return;
    flush();
    const down = event.type === 'keydown';
    const code = remap(event.code);
    send({ k: 'key', code, down });
    // macOS, Cmd basılıyken diğer tuşların keyup olayını göndermez.
    const modifier = /^(Meta|Control|Shift|Alt)/.test(event.code);
    if (down && local === 'darwin' && event.metaKey && !modifier) send({ k: 'key', code, down: false });
  };
  window.addEventListener('keydown', onKey, { ...options, capture: true });
  window.addEventListener('keyup', onKey, { ...options, capture: true });
  window.addEventListener('blur', releaseAll, options);

  return () => {
    releaseAll();
    abort.abort();
  };
}
