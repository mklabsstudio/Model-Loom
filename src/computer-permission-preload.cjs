// The Computer Use permission window can only report its height and the chosen button.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('permission', {
  size: height => ipcRenderer.send('permission:size', height),
  choose: index => ipcRenderer.send('permission:choose', index),
});
