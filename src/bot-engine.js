const { ethers } = require("ethers");

const PROBE_ABI = [
  "function mintingEnabled() view returns (bool)",
  "function saleIsActive() view returns (bool)",
  "function publicSaleActive() view returns (bool)",
  "function isMintOpen() view returns (bool)",
  "function paused() view returns (bool)",
  "function totalSupply() view returns (uint256)",
  "function price() view returns (uint256)",
  "function mintPrice() view returns (uint256)",
  "function cost() view returns (uint256)",
];

class BotEngine {
  constructor(config, emit) {
    this.config = config;
    this.emit = emit; // (event, data) => void
    this.running = false;
    this.status = "idle";
    this.provider = null;
    this.pollTimer = null;
    this.txHistory = [];
  }

  async start() {
    this.running = true;
    this._setStatus("connecting");
    this._log("info", "Bot starting...");

    // Connect RPC
    try {
      this.provider = new ethers.JsonRpcProvider(this.config.rpcUrl);
      await this.provider.getBlockNumber();
      this._log("success", "RPC connected — " + this.config.rpcUrl.split("/v2/")[0]);
    } catch (err) {
      this._log("error", "RPC connection failed: " + err.message);
      this._setStatus("error");
      this.running = false;
      return;
    }

    // Load wallets
    this.signers = this.config.privateKeys.map(
      (k) => new ethers.Wallet(k, this.provider)
    );
    this._log("info", `Loaded ${this.signers.length} wallet(s)`);

    for (const s of this.signers) {
      const bal = await this.provider.getBalance(s.address);
      this._log("info", `  ${s.address.slice(0, 10)}... — ${parseFloat(ethers.formatEther(bal)).toFixed(4)} ETH`);
    }

    // Probe contract
    this._setStatus("monitoring");
    this._log("info", `Monitoring contract ${this.config.contractAddress}`);
    await this._detectMintPrice();
    this._startPolling();
  }

  async stop() {
    this.running = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this._setStatus("idle");
    this._log("warn", "Bot stopped by user");
  }

  getStatus() {
    return { running: this.running, status: this.status };
  }

  // ── Private ────────────────────────────────────────────────────────────────

  _startPolling() {
    const interval = parseInt(this.config.pollInterval) || 500;
    this.pollTimer = setInterval(() => this._poll(), interval);
  }

  async _poll() {
    if (!this.running) return;
    try {
      const open = await this._checkMintOpen();
      if (open) {
        clearInterval(this.pollTimer);
        this._log("success", "🟢 MINT IS OPEN — executing");
        this._setStatus("minting");
        await this._executeMint();
      }
    } catch (err) {
      this._log("error", "Poll error: " + err.message);
    }
  }

  async _checkMintOpen() {
    const contract = new ethers.Contract(
      this.config.contractAddress, PROBE_ABI, this.provider
    );
    const checks = [
      { fn: "saleIsActive", invert: false },
      { fn: "mintingEnabled", invert: false },
      { fn: "publicSaleActive", invert: false },
      { fn: "isMintOpen", invert: false },
      { fn: "paused", invert: true },
    ];
    for (const { fn, invert } of checks) {
      try {
        const val = await contract[fn]();
        if (invert ? !val : val) return true;
      } catch {}
    }
    return false;
  }

  async _detectMintPrice() {
    const contract = new ethers.Contract(
      this.config.contractAddress, PROBE_ABI, this.provider
    );
    for (const fn of ["price", "mintPrice", "cost"]) {
      try {
        const p = await contract[fn]();
        this.mintPrice = p;
        this._log("info", `Mint price: ${ethers.formatEther(p)} ETH`);
        this.emit("price", { eth: ethers.formatEther(p) });
        return;
      } catch {}
    }
    this.mintPrice = 0n;
    this._log("info", "Mint price: free / not detected");
  }

  async _executeMint() {
    const fnSig = this.config.mintFunction || "mint(uint256)";
    const qty = parseInt(this.config.mintQuantity) || 1;
    const abi = [`function ${fnSig} payable`];
    const value = this.mintPrice * BigInt(qty);

    const feeData = await this.provider.getFeeData();
    const priorityFee = ethers.parseUnits(
      (this.config.priorityFeeGwei || "5").toString(), "gwei"
    );
    const maxFee = (feeData.lastBaseFeePerGas || 0n) * 2n + priorityFee;

    const results = await Promise.allSettled(
      this.signers.map(async (signer) => {
        const contract = new ethers.Contract(
          this.config.contractAddress, abi, signer
        );
        const fnName = fnSig.split("(")[0];
        const args = fnSig.includes("uint256") ? [qty] : [];
        const nonce = await this.provider.getTransactionCount(signer.address, "pending");

        // Simulate
        try {
          await contract[fnName].staticCall(...args, { value, from: signer.address });
          this._log("success", `Simulation passed — ${signer.address.slice(0,10)}...`);
        } catch (err) {
          throw new Error(`Simulation failed: ${err.message}`);
        }

        if (this.config.dryRun) {
          this._log("warn", `[DRY RUN] Would mint from ${signer.address.slice(0,10)}...`);
          return { dryRun: true, address: signer.address };
        }

        const tx = await contract[fnName](...args, {
          value,
          nonce,
          maxFeePerGas: maxFee,
          maxPriorityFeePerGas: priorityFee,
          gasLimit: 250_000n,
        });

        this._log("info", `Tx sent: ${tx.hash.slice(0,18)}...`);
        this.emit("tx:sent", { hash: tx.hash, address: signer.address });

        const receipt = await tx.wait(1);
        const entry = {
          hash: tx.hash,
          address: signer.address,
          block: receipt.blockNumber,
          gasUsed: receipt.gasUsed.toString(),
          status: "success",
          timestamp: Date.now(),
        };
        this.txHistory.push(entry);
        this.emit("tx:confirmed", entry);
        this._log("success", `✅ Confirmed block ${receipt.blockNumber} — ${signer.address.slice(0,10)}...`);
        return entry;
      })
    );

    const ok = results.filter((r) => r.status === "fulfilled").length;
    const fail = results.filter((r) => r.status === "rejected").length;

    results.filter(r => r.status === "rejected").forEach(r => {
      this._log("error", r.reason?.message || String(r.reason));
      this.txHistory.push({ status: "failed", error: r.reason?.message, timestamp: Date.now() });
    });

    this._log("info", `━━ Done: ${ok} success / ${fail} failed ━━`);
    this._setStatus("done");
  }

  _setStatus(s) {
    this.status = s;
    this.emit("status", { status: s });
  }

  _log(type, msg) {
    this.emit("log", { type, msg, ts: new Date().toTimeString().slice(0, 8) });
  }
}

module.exports = { BotEngine };
