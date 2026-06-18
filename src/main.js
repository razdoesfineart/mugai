const { app, BrowserWindow, ipcMain, shell } = require("electron");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const WebSocket = require("ws");
const Store = require("electron-store");
const { machineIdSync } = require("node-machine-id");

// ── Encryption ────────────────────────────────────────────────────────────────
function getDerivedKey() {
  const machineId = machineIdSync({ original: true });
  return crypto.createHash("sha256").update(`mintbot-v1-${machineId}`).digest("hex").slice(0, 32);
}

let configStore, secretsStore;
function initStores() {
  const encryptionKey = getDerivedKey();
  configStore  = new Store({ name: "config",  encryptionKey, defaults: {} });
  secretsStore = new Store({ name: "secrets", encryptionKey, defaults: { privateKeys: [] } });
}

// ── Rust engine ───────────────────────────────────────────────────────────────
let rustProcess = null;
let wsClient    = null;
let mainWindow  = null;

const RUST_WS_PORT = 9147;

// Look for the binary in multiple locations — works regardless of folder structure
const ENGINE_PATH = (() => {
  const candidates = [
    path.join(__dirname, "../engine/mintbot-engine.exe"),   // mint-bot-app/engine/
    path.join(__dirname, "../../engine/mintbot-engine.exe"), // one level up
    path.join(process.cwd(), "engine/mintbot-engine.exe"),  // wherever npm start is run from
    path.join(process.cwd(), "../engine/mintbot-engine.exe"),
    path.join(process.cwd(), "mintbot-engine.exe"),          // same folder as cwd
  ];
  const fs = require("fs");
  const found = candidates.find(p => fs.existsSync(p));
  if (found) console.log("[engine] found at:", found);
  else console.warn("[engine] not found in any of:", candidates);
  return found || candidates[0]; // fallback to first so error message is clear
})();

function startRustEngine() {
  return new Promise((resolve, reject) => {
    // Spawn the compiled Rust binary
    rustProcess = spawn(ENGINE_PATH, [], {
      env: { ...process.env, RUST_LOG: "mintbot_engine=info" },
    });

    rustProcess.stdout.on("data", (d) => console.log("[rust]", d.toString().trim()));
    rustProcess.stderr.on("data", (d) => console.error("[rust:err]", d.toString().trim()));
    rustProcess.on("close", (code) => {
      console.log(`[rust] exited with code ${code}`);
      rustProcess = null; wsClient = null;
    });

    // Give Rust 500ms to bind the WebSocket port, then connect
    setTimeout(() => connectWsToRust(resolve, reject), 500);
  });
}

function connectWsToRust(resolve, reject, attempts = 0) {
  const ws = new WebSocket(`ws://127.0.0.1:${RUST_WS_PORT}`);

  ws.on("open", () => {
    console.log("[ws] Connected to Rust engine");
    wsClient = ws;
    resolve();
  });

  ws.on("message", (data) => {
    // Forward every Rust event to the Electron renderer
    if (mainWindow) {
      mainWindow.webContents.send("bot:event", JSON.parse(data.toString()));
    }
  });

  ws.on("error", (err) => {
    if (attempts < 10) {
      // Retry up to 10 times — Rust may still be starting
      setTimeout(() => connectWsToRust(resolve, reject, attempts + 1), 200);
    } else {
      reject(new Error("Could not connect to Rust engine: " + err.message));
    }
  });

  ws.on("close", () => { wsClient = null; });
}

function sendToRust(cmd, data) {
  if (!wsClient || wsClient.readyState !== WebSocket.OPEN) return false;
  wsClient.send(JSON.stringify({ cmd, data }));
  return true;
}

// ── Window ────────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100, height: 720, minWidth: 900, minHeight: 600,
    frame: false, titleBarStyle: "hidden", backgroundColor: "#0A0B12",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true, nodeIntegration: false,
    },
    show: false,
  });
  mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  mainWindow.once("ready-to-show", () => mainWindow.show());
}

app.whenReady().then(async () => {
  initStores();
  createWindow();

  // Try to start Rust engine — non-fatal if binary not found yet
  try {
    await startRustEngine();
    console.log("✓ Rust engine running");
  } catch (e) {
    console.warn("Rust engine not available:", e.message);
    console.warn("Run `cargo build --release` in the mintbot-rs folder first.");
  }
});

app.on("window-all-closed", () => {
  if (rustProcess) rustProcess.kill();
  if (process.platform !== "darwin") app.quit();
});

// ── Window controls ───────────────────────────────────────────────────────────
ipcMain.on("win:minimize", () => mainWindow.minimize());
ipcMain.on("win:maximize", () => mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize());
ipcMain.on("win:close",    () => { if (rustProcess) rustProcess.kill(); mainWindow.close(); });

// ── Config ────────────────────────────────────────────────────────────────────
ipcMain.handle("config:get", () => {
  const config = configStore.get("botConfig", {});
  const privateKeys = secretsStore.get("privateKeys", []);
  return { ...config, privateKeys };
});

ipcMain.handle("config:set", (_, data) => {
  const { privateKeys, ...safeConfig } = data;
  configStore.set("botConfig", safeConfig);
  if (privateKeys?.length) secretsStore.set("privateKeys", privateKeys);
  return true;
});

// ── Bot controls → forwarded to Rust via WebSocket ───────────────────────────
ipcMain.handle("bot:start", async (_, config) => {
  const privateKeys = secretsStore.get("privateKeys", []);
  const fullConfig  = { ...config, privateKeys };

  if (!wsClient) {
    // Rust engine not running — try to start it
    try {
      await startRustEngine();
    } catch (e) {
      return { error: "Rust engine unavailable: " + e.message };
    }
  }

  const sent = sendToRust("Start", fullConfig);
  return sent ? { ok: true } : { error: "Could not send to Rust engine" };
});

ipcMain.handle("bot:stop", async () => {
  sendToRust("Stop", null);
  return { ok: true };
});

// ── Wallet info (still in Node — just reads chain, no perf concern) ───────────
ipcMain.handle("wallets:load", async (_, { rpcUrl, privateKeys }) => {
  try {
    const { ethers } = require("ethers");
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const results = await Promise.all(
      privateKeys.map(async (key) => {
        const wallet = new ethers.Wallet(key, provider);
        const balance = await provider.getBalance(wallet.address);
        const nonce   = await provider.getTransactionCount(wallet.address, "pending");
        return {
          address: wallet.address,
          balance: ethers.formatEther(balance),
          nonce,
          status: parseFloat(ethers.formatEther(balance)) > 0.05 ? "ready" : "low",
        };
      })
    );
    return { wallets: results };
  } catch (err) {
    return { error: err.message };
  }
});

// ── Gas (still in Node) ───────────────────────────────────────────────────────
ipcMain.handle("gas:fetch", async (_, { rpcUrl }) => {
  try {
    const { ethers } = require("ethers");
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const [feeData, blockNumber] = await Promise.all([
      provider.getFeeData(), provider.getBlockNumber(),
    ]);
    return {
      baseFee: parseFloat(ethers.formatUnits(feeData.lastBaseFeePerGas || 0n, "gwei")).toFixed(2),
      maxFee:  parseFloat(ethers.formatUnits(feeData.maxFeePerGas || 0n, "gwei")).toFixed(2),
      gasPrice:parseFloat(ethers.formatUnits(feeData.gasPrice || 0n, "gwei")).toFixed(2),
      blockNumber,
    };
  } catch (err) {
    return { error: err.message };
  }
});

// ── Security info ─────────────────────────────────────────────────────────────
ipcMain.handle("security:info", () => ({
  configPath:  configStore.path,
  secretsPath: secretsStore.path,
  encrypted:   true,
  keySource:   "machine-hardware-id",
  engine:      "Rust (native binary)",
}));

ipcMain.on("open:external", (_, url) => shell.openExternal(url));
