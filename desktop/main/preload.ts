import { contextBridge, ipcRenderer } from 'electron';

// Sandboxed preloads cannot import local modules, so the channel name is repeated from main.ts.
contextBridge.exposeInMainWorld('buddyDesktop', {
  exportConversation: (markdown: string): Promise<boolean> => ipcRenderer.invoke('conversation:export', markdown),
});
