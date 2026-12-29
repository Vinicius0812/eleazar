// Everything the interface can ask of the desktop shell. The main process checks the sender and the values again.
const { contextBridge, ipcRenderer } = require("electron");

/** The page receives only the value, never the event, and gets back how to stop listening. */
const follow = channel => listener => {
  const handle = (_event, value) => { listener(value); };
  ipcRenderer.on(channel, handle);
  return () => { ipcRenderer.removeListener(channel, handle); };
};

contextBridge.exposeInMainWorld("eleazarDesktop", {
  getSettings: () => ipcRenderer.invoke("eleazar:settings:read"),
  setSetting: (key, value) => ipcRenderer.invoke("eleazar:settings:change", key, value),
  onOpen: follow("eleazar:open"),
  onRecovered: follow("eleazar:recovered")
});
