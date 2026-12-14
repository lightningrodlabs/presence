// Throwaway. Renderer <-> utility process over a MessageChannelMain.
const path = require('node:path');
const { app, BrowserWindow, utilityProcess, MessageChannelMain, ipcMain } = require('electron');

const test = process.env.ILTEST || 'out-rgba';
const hidden = test.endsWith('hidden');

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1320,
    height: 820,
    title: 'ilspike frame transport',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Moss sets this to false on its windows (moss/src/main/windows.ts).
      backgroundThrottling: process.env.ILTHROTTLE === '1',
    },
  });
  const child = utilityProcess.fork(path.join(__dirname, 'worker.js'));
  const { port1, port2 } = new MessageChannelMain();
  child.postMessage({ type: 'port' }, [port2]);
  child.on('message', (line) => console.log(line));
  win.loadFile('index.html');
  win.webContents.once('did-finish-load', () => {
    win.webContents.postMessage('port', { test }, [port1]);
  });
  ipcMain.on('report', (_e, line) => console.log(line));
  ipcMain.on('quit', () => app.quit());
  ipcMain.on('ready', () => {
    if (!hidden) return;
    setTimeout(() => { win.minimize(); child.postMessage({ type: 'hidden-window' }); }, 12000);
    setTimeout(() => win.restore(), 32000);
  });
});
