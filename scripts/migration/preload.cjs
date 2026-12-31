'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('migration', {
  save: password => ipcRenderer.invoke('export-workbench', password, Object.fromEntries(
    Object.keys(localStorage).filter(key => key.startsWith('devtools.')).map(key => [key, localStorage.getItem(key)]),
  )),
});
