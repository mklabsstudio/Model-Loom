// The Computer Use notice's Stop button: hover lets the click-through window take the mouse, click stops the task.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('computerNotice', {
  hover: over => ipcRenderer.send('computer-notice:hover', !!over),
  stop: () => ipcRenderer.send('computer-notice:stop'),
});
