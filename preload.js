const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('planApi', {
  load: () => ipcRenderer.invoke('plan:load'),
  save: (text) => ipcRenderer.invoke('plan:save', text),
  exportFile: (text, suggestedName) => ipcRenderer.invoke('plan:export', text, suggestedName),
  importFile: () => ipcRenderer.invoke('plan:import'),
  openDataFolder: () => ipcRenderer.invoke('plan:open-data-folder'),
});
