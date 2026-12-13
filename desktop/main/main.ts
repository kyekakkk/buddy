import { app, BrowserWindow, clipboard, dialog, ipcMain, session } from 'electron';
import type { MediaAccessPermissionRequest } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BUDDY_ORIGIN, isTrustedAudioPermission, isTrustedClipboardWrite, isTrustedNavigation } from './permission-policy';

const conversationExportChannel = 'conversation:export';
const replyCopyChannel = 'reply:copy';

// The page clipboard does not show up in Electron's clipboard on the Linux CI display.
// Copy from the main process, and only from Buddy's own top frame.
function registerReplyCopy(): void {
  ipcMain.handle(replyCopyChannel, (event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('Copy expects text');
    const frame = event.senderFrame;
    if (!frame || frame.parent !== null || !isTrustedNavigation(frame.url)) throw new Error('Untrusted copy sender');
    clipboard.writeText(text);
  });
}

// The save dialog runs here, not in the renderer, so the page never touches the file system.
function registerConversationExport(): void {
  ipcMain.handle(conversationExportChannel, async (event, markdown: unknown) => {
    if (typeof markdown !== 'string') throw new Error('Conversation export expects text');
    const frame = event.senderFrame;
    if (!frame || frame.parent !== null || !isTrustedNavigation(frame.url)) throw new Error('Untrusted export sender');

    const options = { defaultPath: 'buddy-conversation.md', filters: [{ name: 'Markdown', extensions: ['md'] }] };
    const owner = BrowserWindow.fromWebContents(event.sender);
    const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return false;

    await writeFile(result.filePath, markdown, 'utf8');
    return true;
  });
}

// Microphone access is granted only when both Electron permission paths agree:
// the synchronous check and the asynchronous request.
function applyPermissionPolicy(): void {
  const buddySession = session.defaultSession;

  buddySession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const mediaTypes = (details as MediaAccessPermissionRequest).mediaTypes ?? [];
    callback(
      isTrustedAudioPermission({
        permission,
        origin: details.requestingUrl,
        isMainFrame: details.isMainFrame,
        mediaTypes,
      }) || isTrustedClipboardWrite({
        permission,
        origin: details.requestingUrl,
        isMainFrame: details.isMainFrame,
      }),
    );
  });

  buddySession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    const origin = details.requestingUrl ?? requestingOrigin;
    return isTrustedAudioPermission({
      permission,
      origin,
      isMainFrame: details.isMainFrame,
      // A missing media type means the frame did not disclose video; an explicit
      // `video` or `unknown` type is denied by the policy.
      mediaTypes: [details.mediaType ?? 'audio'],
    }) || isTrustedClipboardWrite({ permission, origin, isMainFrame: details.isMainFrame });
  });
}

function hardenWindow(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const blockUntrustedNavigation = (event: Electron.Event, url: string) => {
    if (!isTrustedNavigation(url)) event.preventDefault();
  };
  win.webContents.on('will-navigate', blockUntrustedNavigation);
  win.webContents.on('will-redirect', blockUntrustedNavigation);
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 480,
    minHeight: 420,
    title: 'Buddy',
    backgroundColor: '#f6f4ef',
    show: false,
    webPreferences: {
      // The renderer is a plain web page: no Node.js. Its only bridge is preload.ts.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      preload: join(__dirname, 'preload.js'),
    },
  });

  hardenWindow(win);
  win.once('ready-to-show', () => win.show());
  void win.loadURL(`${BUDDY_ORIGIN}/`);
}

app.whenReady().then(() => {
  applyPermissionPolicy();
  registerReplyCopy();
  registerConversationExport();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
