import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopApi } from '../shared/api.ts';

const call = (name: string) => (...args: unknown[]) => ipcRenderer.invoke(name, ...args);

const api = {
  getState: call('getState'),
  setServerUrl: call('setServerUrl'),
  setUnattended: call('setUnattended'),
  addTrusted: call('addTrusted'),
  removeTrusted: call('removeTrusted'),
  renameRecent: call('renameRecent'),
  removeRecent: call('removeRecent'),
  openPermission: call('openPermission'),
  connect: call('connect'),
  end: call('end'),
  submitOffer: call('submitOffer'),
  submitAnswer: call('submitAnswer'),
  submitCandidate: call('submitCandidate'),
  connected: call('connected'),
  captureFailed: call('captureFailed'),
  input: (sessionId, event) => ipcRenderer.send('input', sessionId, event),
  clipboardIn: (sessionId, text) => ipcRenderer.send('clipboardIn', sessionId, text),
  setClipboard: call('setClipboard'),
  onClipboard: (callback) => { ipcRenderer.on('clipboard', (_e, id, text) => callback(id, text)); },
  onClipboardNotice: (callback) => { ipcRenderer.on('clipboard-notice', (_e, text) => callback(text)); },
  onState: (callback) => { ipcRenderer.on('state', (_e, state) => callback(state)); },
  onSession: (callback) => { ipcRenderer.on('session', (_e, event) => callback(event)); },
} as DesktopApi;

contextBridge.exposeInMainWorld('desktop', api);
