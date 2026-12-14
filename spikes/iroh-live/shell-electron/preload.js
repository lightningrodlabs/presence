const { contextBridge, ipcRenderer } = require('electron');
// Hands the port to the page's own world, so frames skip the context bridge.
ipcRenderer.on('port', (event, message) => {
  window.postMessage({ type: 'port', test: message.test }, '*', event.ports);
});
contextBridge.exposeInMainWorld('host', {
  report: (line) => ipcRenderer.send('report', line),
  quit: () => ipcRenderer.send('quit'),
  ready: () => ipcRenderer.send('ready'),
});
