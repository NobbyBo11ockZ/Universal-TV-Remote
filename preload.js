'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = [
  'remote:secret', 'remote:ready', 'remote:powered', 'remote:volume',
  'remote:current_app', 'remote:unpaired', 'remote:error', 'remote:disconnected', 'remote:link',
  'net:scanProgress', 'diag:update'
];

contextBridge.exposeInMainWorld('tv', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setPinned: (pinned) => ipcRenderer.invoke('window:setPinned', !!pinned),
  connect: (host) => ipcRenderer.invoke('remote:connect', host),
  disconnect: () => ipcRenderer.invoke('remote:disconnect'),
  sendCode: (code) => ipcRenderer.invoke('remote:sendCode', code),
  sendKey: (key) => ipcRenderer.invoke('remote:sendKey', key),
  sendAppLink: (link) => ipcRenderer.invoke('remote:sendAppLink', link),
  scanNetwork: () => ipcRenderer.invoke('net:scan'),
  cancelScan: () => ipcRenderer.invoke('net:scanCancel'),
  getDiagnostics: () => ipcRenderer.invoke('diag:get'),
  copyDiagnostics: () => ipcRenderer.invoke('diag:copy'),
  openLog: () => ipcRenderer.invoke('diag:openLog'),
  on: (channel, cb) => {
    if (!EVENTS.includes(channel) || typeof cb !== 'function') return () => {};
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  }
});
