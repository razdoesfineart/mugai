const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  // Window controls
  minimize: () => ipcRenderer.send("win:minimize"),
  maximize: () => ipcRenderer.send("win:maximize"),
  close:    () => ipcRenderer.send("win:close"),

  // Config
  getConfig: ()       => ipcRenderer.invoke("config:get"),
  setConfig: (data)   => ipcRenderer.invoke("config:set", data),

  // Bot
  startBot:  (cfg)    => ipcRenderer.invoke("bot:start", cfg),
  stopBot:   ()       => ipcRenderer.invoke("bot:stop"),
  botStatus: ()       => ipcRenderer.invoke("bot:status"),
  onBotEvent: (cb)    => ipcRenderer.on("bot:event", (_, payload) => cb(payload)),

  // Wallets
  loadWallets: (cfg)  => ipcRenderer.invoke("wallets:load", cfg),

  // Gas
  fetchGas: (cfg)     => ipcRenderer.invoke("gas:fetch", cfg),

  // Security
  securityInfo: () => ipcRenderer.invoke("security:info"),

  // External links
  openLink: (url) => ipcRenderer.send("open:external", url),
});
