import { contextBridge, ipcRenderer } from 'electron';

// Sandboxed preloads cannot import local modules, so the channel name is repeated from main.ts.
contextBridge.exposeInMainWorld('buddyDesktop', {
  copyText: (text: string): Promise<void> => ipcRenderer.invoke('reply:copy', text),
  exportConversation: (markdown: string): Promise<boolean> => ipcRenderer.invoke('conversation:export', markdown),
});
