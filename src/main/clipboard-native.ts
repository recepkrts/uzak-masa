import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { clipboard } from 'electron';
import koffi from 'koffi';
import type { ClipboardBackend } from './clipboard.ts';

/** Sayaç pano içeriğini okumaz; macOS'un yapıştırma izni uyarısını yalnızca gerçek değişiklik tetikler. */
function nativeSequence(): (() => number | string | Promise<string>) {
  if (process.platform === 'darwin') {
    const objc = koffi.load('/usr/lib/libobjc.A.dylib');
    const getClass = objc.func('void *objc_getClass(const char *name)');
    const selector = objc.func('void *sel_registerName(const char *name)');
    const sendPtr = objc.func('objc_msgSend', 'void *', ['void *', 'void *']);
    const sendLong = objc.func('objc_msgSend', 'int64_t', ['void *', 'void *']);
    const board = sendPtr(getClass('NSPasteboard'), selector('generalPasteboard'));
    const changeCount = selector('changeCount');
    if (!board) throw new Error('NSPasteboard bulunamadı');
    return () => Number(sendLong(board, changeCount));
  }
  if (process.platform === 'win32') {
    const user32 = koffi.load('user32.dll');
    const sequence = user32.func('uint32_t __stdcall GetClipboardSequenceNumber()');
    return () => sequence() as number;
  }
  // Linux: sayaç yok, içeriğin kendisi karşılaştırılır.
  return () => clipboard.readText();
}

export function createClipboardBackend(): ClipboardBackend {
  return {
    sequence: nativeSequence(),
    readText: () => clipboard.readText(),
    writeText: (text) => clipboard.writeText(text),
  };
}

/** Yalnızca geliştirme testleri: sistem panosu yerine bir dosya kullanılır. */
export function createFileClipboard(file: string): ClipboardBackend {
  const read = () => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
  return {
    sequence: () => { try { const s = statSync(file); return `${s.mtimeMs}:${s.size}:${read()}`; } catch { return 'yok'; } },
    readText: async () => read(),
    writeText: async (text) => writeFileSync(file, text),
  };
}
