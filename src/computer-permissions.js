import { BrowserWindow } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const WIDTH = 280; // about the width of a native macOS alert

// A modal of our own instead of dialog.showMessageBox: native alerts cannot color their
// buttons, and Deny / Allow Once / Allow in this chat must read as red / gray / blue.
// Resolves { response } with the index of the chosen button; closing the window is Deny.
export function showPermissionWindow(parent, prompt) {
  return new Promise(resolve => {
    if (prompt.signal?.aborted) return resolve({ response: prompt.cancelId });
    const window = new BrowserWindow({
      parent, modal: true, show: false, width: WIDTH, height: 240, useContentSize: true,
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      title: prompt.title, backgroundColor: '#00000000',
      webPreferences: { preload: path.join(here, 'computer-permission-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    let response = prompt.cancelId;
    const abort = () => { if (!window.isDestroyed()) window.close(); };
    prompt.signal?.addEventListener('abort', abort, { once: true });
    window.on('closed', () => {
      prompt.signal?.removeEventListener('abort', abort);
      resolve({ response });
    });
    window.webContents.ipc.on('permission:size', (_event, height) => {
      if (Number.isFinite(height) && !window.isDestroyed()) window.setContentSize(WIDTH, Math.min(Math.max(Math.ceil(height), 120), 720));
      if (!window.isDestroyed() && !window.isVisible()) window.show();
    });
    window.webContents.ipc.once('permission:choose', (_event, index) => {
      if (Number.isInteger(index) && index >= 0 && index < prompt.buttons.length) response = index;
      if (!window.isDestroyed()) window.close();
    });
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const { title, message, detail, buttons, defaultId, language } = prompt;
    window.loadFile(path.join(here, 'renderer', 'computer-permission.html'),
      { query: { prompt: JSON.stringify({ title, message, detail, buttons, defaultId, language }) } });
  });
}

// Only the permission window chooses a grant's scope; tool arguments cannot request it.
export async function requestComputerPermission({ parent, target, signal, language, stopLabel, show = showPermissionWindow }) {
  if (signal.aborted) return 'deny';
  const uk = language === 'uk';
  const result = await show(parent, {
    title: 'Computer Use', signal, language: uk ? 'uk' : 'en',
    message: uk ? `Дозволити керування «${target.name}»?` : `Allow control of “${target.name}”?`,
    detail: `${target.bundleId}\n${target.path}\n\n` + (uk
      ? `Агент зможе переглядати вікна, натискати кнопки й вводити текст. «Дозволити один раз» — лише для поточної задачі. «Дозволити в цьому чаті» — запам’ятати дозвіл для цього застосунку в цьому чаті, також після перезапуску (поки доступ не відкликано або чат не видалено). Керування використовує активне вікно. Зупинка: ${stopLabel} або Stop у чаті.`
      : `The agent can view windows, click controls and type text. Allow Once applies only to this task. Allow in this chat remembers this app for this chat, also after a restart, until access is released or the chat is deleted. Controls use the foreground. Stop with ${stopLabel} or Stop in the chat.`),
    buttons: uk ? ['Відхилити', 'Дозволити один раз', 'Дозволити в цьому чаті'] : ['Deny', 'Allow Once', 'Allow in this chat'],
    defaultId: 0, cancelId: 0,
  });
  if (signal.aborted) return 'deny';
  return result.response === 1 ? 'once' : result.response === 2 ? 'chat' : 'deny';
}
