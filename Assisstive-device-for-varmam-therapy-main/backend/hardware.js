const fs = require("fs");
const path = require("path");
const net = require("net");
const os = require("os");
const { spawn } = require("child_process");
const readline = require("readline");
const { SerialPort } = require("serialport");
const { ReadlineParser } = require("@serialport/parser-readline");

// Canonical mode names used everywhere (config file, API, frontend).
const MODES = ["USB", "WiFi", "Bluetooth"];

function normalizeMode(mode) {
  const m = String(mode || "").trim().toLowerCase().replace(/[\s_-]/g, "");
  if (m === "usb" || m === "usbcable" || m === "usbserial" || m === "serial") return "USB";
  if (m === "wifi" || m === "wifitcp" || m === "tcp") return "WiFi";
  if (m === "bluetooth" || m === "ble") return "Bluetooth";
  return null;
}

// Hardware frames are in volts (0.000-3.300 V). Loading/unloading is detected when the peak
// changes by more than 1.5 % of full scale between frames (0.05 V). Values above 3.3 are
// treated as the legacy 0-100 scale (threshold 1.5).
const FULL_SCALE_VOLTS = 3.3;
function trendStatus(diff, maxForce) {
  const threshold = maxForce <= FULL_SCALE_VOLTS + 0.01 ? FULL_SCALE_VOLTS * 0.015 : 1.5;
  if (diff > threshold) return "loading";
  if (diff < -threshold) return "unloading";
  return "steady";
}

class HardwareInterface {
  constructor() {
    this.callback = null;
    this.status = "Disconnected"; // "Disconnected", "Connecting", "Connected", "Failed"
    this.lastError = null;
  }

  connect() {}
  disconnect() {}
  startReading() {}
  stopReading() {}

  onSensorData(callback) {
    this.callback = callback;
  }
}

class USBSerialInterface extends HardwareInterface {
  constructor(portPath) {
    super();
    this.path = portPath;
    this.port = null;
    this.parser = null;
    this.reconnectTimer = null;
    this.isClosedIntentionally = false;
    this.lastMaxForce = null;
  }

  connect() {
    if (!this.path) {
      this.status = "Disconnected";
      this.lastError = "No COM port configured.";
      console.log("[USB] No COM port configured.");
      return;
    }

    console.log(`[USB] Connecting to ${this.path}...`);
    this.status = "Connecting";
    this.lastError = null;
    this.isClosedIntentionally = false;

    try {
      this.port = new SerialPort({
        path: this.path,
        baudRate: 115200,
        autoOpen: false
      });

      this.port.open((err) => {
        if (err) {
          console.error(`[USB] Open error on ${this.path}:`, err.message);
          this.status = "Failed";
          this.lastError = err.message;
          this.scheduleReconnect();
          return;
        }

        console.log(`[USB] ✓ Port Connected: ${this.path}`);
        this.status = "Connected";
        this.lastError = null;

        if (!this.port) return; // disconnected while opening
        this.parser = this.port.pipe(new ReadlineParser({ delimiter: "\n" }));
        this.parser.on("data", (line) => {
          this.parseAndEmit(line);
        });
      });

      this.port.on("close", () => {
        console.log("[USB] Port closed.");
        this.status = "Disconnected";
        if (!this.isClosedIntentionally) {
          this.scheduleReconnect();
        }
      });

      this.port.on("error", (err) => {
        console.error("[USB] Port error:", err.message);
        this.status = "Failed";
        this.lastError = err.message;
        this.lastError = err.message;
        if (!this.isClosedIntentionally) {
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      console.error("[USB] Initialization failed:", err.message);
      this.status = "Failed";
      this.lastError = err.message;
      this.scheduleReconnect();
    }
  }

  disconnect() {
    this.isClosedIntentionally = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const port = this.port;
    this.port = null;
    this.parser = null;
    if (port) {
      try {
        port.removeAllListeners("data");
        if (port.isOpen) port.close();
      } catch (e) {
        console.error("[USB] Error while closing port:", e.message);
      }
    }
    this.status = "Disconnected";
    console.log("[USB] Disconnected.");
  }
  
  startReading() {
    if (this.port && this.port.isOpen) {
        this.port.write("START\n");
        console.log("[USB] START command sent");
    }
}

stopReading() {
    if (this.port && this.port.isOpen) {
        this.port.write("STOP\n");
        console.log("[USB] STOP command sent");
    }
}

  scheduleReconnect() {
    if (this.isClosedIntentionally) return;
    if (this.reconnectTimer) return;

    console.log("[USB] Reconnecting in 5s...");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }

  parseAndEmit(line) {
    try {
      const parts = line.trim().split(",");
      const values = parts.map(Number);
      if (values.length !== 64 || values.some(isNaN)) {
        return;
      }

      const avg_force = parseFloat((values.reduce((a, b) => a + b, 0) / 64).toFixed(2));
      const max_force = parseFloat(Math.max(...values).toFixed(2));
      
      let status = "steady";
      if (this.lastMaxForce !== null) {
        status = trendStatus(max_force - this.lastMaxForce, Math.max(max_force, this.lastMaxForce));
      }
      this.lastMaxForce = max_force;

      if (this.callback) {
        this.callback({ matrix: values, avg_force, max_force, status });
      }
    } catch (parseErr) {
      // Ignore invalid packet parses
    }
  }
}

class WiFiInterface extends HardwareInterface {
  constructor(ip, port) {
    super();
    this.ip = ip;
    this.port = parseInt(port) || 8080;
    this.client = null;
    this.reconnectTimer = null;
    this.isClosedIntentionally = false;
    this.lastMaxForce = null;
    this.buffer = "";
  }

  connect() {
    if (!this.ip) {
      this.status = "Disconnected";
      this.lastError = "No IP address configured.";
      console.log("[Wi-Fi] No IP address configured.");
      return;
    }

    // Warn if not on same subnet
    if (this.ip.startsWith("192.168.4.")) {
      const interfaces = os.networkInterfaces();
      let sameSubnet = false;
      for (const name of Object.keys(interfaces)) {
        for (const netInterface of interfaces[name]) {
          if (netInterface.family === "IPv4" && !netInterface.internal) {
            if (netInterface.address.startsWith("192.168.4.")) {
              sameSubnet = true;
              break;
            }
          }
        }
        if (sameSubnet) break;
      }
      if (!sameSubnet) {
        console.warn(`[Wi-Fi] ⚠️ WARNING: Your computer is NOT connected to the ESP32 Wi-Fi subnet. Please connect your Wi-Fi to the ESP32 Access Point (IP should start with 192.168.4.x).`);
      }
    }

    console.log(`[Wi-Fi] Connecting to ${this.ip}:${this.port}...`);
    this.status = "Connecting";
    this.lastError = null;
    this.buffer = "";
    this.isClosedIntentionally = false;

    this.client = new net.Socket();
    this.client.setTimeout(8000, () => {
      if (this.status !== "Connected") {
        this.lastError = `Connection to ${this.ip}:${this.port} timed out.`;
        this.client.destroy(new Error(this.lastError));
      }
    });

    this.client.connect(this.port, this.ip, () => {
      console.log(`[Wi-Fi] ✓ Connected to ${this.ip}:${this.port}`);
      this.status = "Connected";
      this.lastError = null;
    });

    this.client.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      let boundary = this.buffer.indexOf("\n");
      while (boundary !== -1) {
        const line = this.buffer.substring(0, boundary).trim();
        this.buffer = this.buffer.substring(boundary + 1);
        if (line) {
          this.parseAndEmit(line);
        }
        boundary = this.buffer.indexOf("\n");
      }
    });

    this.client.on("close", () => {
      console.log("[Wi-Fi] Connection closed.");
      this.status = "Disconnected";
      if (!this.isClosedIntentionally) {
        this.scheduleReconnect();
      }
    });

    this.client.on("error", (err) => {
      console.error("[Wi-Fi] Socket error:", err.message);
      this.status = "Failed";
      this.lastError = err.message;
      if (!this.isClosedIntentionally) {
        this.scheduleReconnect();
      }
    });
  }

  disconnect() {
    this.isClosedIntentionally = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.client) {
      this.client.destroy();
      this.client = null;
    }
    this.status = "Disconnected";
    console.log("[Wi-Fi] Disconnected.");
  }
  startReading() {

    if (this.client && !this.client.destroyed && this.status === "Connected") {

        this.client.write("START\n");
        console.log("[Wi-Fi] START command sent");

    }

}

stopReading() {

    if (this.client && !this.client.destroyed && this.status === "Connected") {

        this.client.write("STOP\n");
        console.log("[Wi-Fi] STOP command sent");

    }

}
  scheduleReconnect() {
    if (this.isClosedIntentionally) return;
    if (this.reconnectTimer) return;

    console.log("[Wi-Fi] Reconnecting in 5s...");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }

  parseAndEmit(line) {
    try {
      const parts = line.trim().split(",");
      const values = parts.map(Number);
      if (values.length !== 64 || values.some(isNaN)) {
        return;
      }

      const avg_force = parseFloat((values.reduce((a, b) => a + b, 0) / 64).toFixed(2));
      const max_force = parseFloat(Math.max(...values).toFixed(2));
      
      let status = "steady";
      if (this.lastMaxForce !== null) {
        status = trendStatus(max_force - this.lastMaxForce, Math.max(max_force, this.lastMaxForce));
      }
      this.lastMaxForce = max_force;

      if (this.callback) {
        this.callback({ matrix: values, avg_force, max_force, status });
      }
    } catch (parseErr) {
      // Ignore
    }
  }
}

class BLEInterface extends HardwareInterface {
  constructor(deviceName) {
    super();
    this.deviceName = deviceName || "Varmam_Therapy_BLE";
    this.pyProcess = null;
    this.reconnectTimer = null;
    this.isClosedIntentionally = false;
    this.lastMaxForce = null;
  }

  connect() {
    console.log(`[Bluetooth] Connecting to BLE device: ${this.deviceName}...`);
    this.status = "Connecting";
    this.lastError = null;
    this.isClosedIntentionally = false;

    const pythonPath = resolvePython();
    const scriptPath = path.join(__dirname, "ble_client.py");

    try {
      const proc = spawn(pythonPath, [scriptPath, this.deviceName]);
      this.pyProcess = proc;
      proc.on("error", (err) => {
        console.error("[Bluetooth] BLE helper error:", err.message);
        this.status = "Failed";
        this.lastError = `Cannot start Python (${pythonPath}): ${err.message}`;
      });

      const rl = readline.createInterface({
        input: proc.stdout,
        terminal: false
      });

      rl.on("line", (line) => {
        line = line.trim();
        if (line === "SCANNING" || line === "CONNECTING") {
          this.status = "Connecting";
        } else if (line === "CONNECTED") {
          console.log(`[Bluetooth] ✓ BLE Connected to ${this.deviceName}`);
          this.status = "Connected";
          this.lastError = null;
        } else if (line === "NOT_FOUND") {
          console.error(`[Bluetooth] BLE device ${this.deviceName} not found.`);
          this.status = "Failed";
          this.lastError = `BLE device "${this.deviceName}" not found.`;
        } else if (line.startsWith("DATA:")) {
          this.status = "Connected";
          const csvData = line.substring(5);
          this.parseAndEmit(csvData);
        }
      });

      proc.stderr.on("data", (data) => {
        const msg = data.toString().trim();
        console.error(`[Bluetooth BLE Helper stderr] ${msg}`);
        if (/ModuleNotFoundError|No module named/.test(msg)) {
          this.lastError = "Python 'bleak' module missing. Run: pip install bleak";
        }
      });

      proc.on("close", (code) => {
        console.log(`[Bluetooth] BLE Helper exited with code ${code}`);
        if (this.pyProcess === proc) this.pyProcess = null;
        if (this.status !== "Connected" && !this.isClosedIntentionally) {
          this.status = "Failed";
          if (!this.lastError) this.lastError = `BLE helper exited (code ${code}).`;
        } else {
          this.status = "Disconnected";
        }
        if (!this.isClosedIntentionally) {
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      console.error("[Bluetooth] Failed to spawn BLE helper:", err.message);
      this.status = "Failed";
      this.lastError = err.message;
      this.scheduleReconnect();
    }
  }

  disconnect() {
    this.isClosedIntentionally = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pyProcess) {
      this.pyProcess.kill();
      this.pyProcess = null;
    }
    this.status = "Disconnected";
    console.log("[Bluetooth] Disconnected.");
  }

  startReading() {
    if (this.pyProcess && this.pyProcess.stdin && this.pyProcess.stdin.writable) {
      this.pyProcess.stdin.write("START\n");
      console.log("[Bluetooth] START command sent");
    }
  }

  stopReading() {
    if (this.pyProcess && this.pyProcess.stdin && this.pyProcess.stdin.writable) {
      this.pyProcess.stdin.write("STOP\n");
      console.log("[Bluetooth] STOP command sent");
    }
  }

  scheduleReconnect() {
    if (this.isClosedIntentionally) return;
    if (this.reconnectTimer) return;

    console.log("[Bluetooth] Reconnecting in 5s...");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }

  parseAndEmit(line) {
    try {
      const parts = line.trim().split(",");
      const values = parts.map(Number);
      if (values.length !== 64 || values.some(isNaN)) {
        return;
      }

      const avg_force = parseFloat((values.reduce((a, b) => a + b, 0) / 64).toFixed(2));
      const max_force = parseFloat(Math.max(...values).toFixed(2));
      
      let status = "steady";
      if (this.lastMaxForce !== null) {
        status = trendStatus(max_force - this.lastMaxForce, Math.max(max_force, this.lastMaxForce));
      }
      this.lastMaxForce = max_force;

      if (this.callback) {
        this.callback({ matrix: values, avg_force, max_force, status });
      }
    } catch (parseErr) {
      // Ignore
    }
  }
}

// Run `ble_client.py --scan` and resolve with the list of nearby BLE devices.
function scanBleDevices(timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(__dirname, "ble_client.py");
    let proc;
    try {
      proc = spawn(resolvePython(), [scriptPath, "--scan"]);
    } catch (e) {
      return reject(e);
    }
    const devices = [];
    let errorMsg = null;
    let stderr = "";
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { proc.kill(); } catch (_) {}
      if (err) reject(err);
      else if (errorMsg) reject(new Error(errorMsg));
      else resolve(devices);
    };
    const timer = setTimeout(() => finish(new Error("BLE scan timed out.")), timeoutMs);
    readline.createInterface({ input: proc.stdout, terminal: false }).on("line", (line) => {
      line = line.trim();
      if (line === "SCAN_DONE") return finish();
      if (line.startsWith("ERROR:")) { errorMsg = line.substring(6); return; }
      try { devices.push(JSON.parse(line)); } catch (_) {}
    });
    proc.stderr.on("data", (d) => { stderr += d.toString(); });
    proc.on("error", (e) => finish(new Error(`Cannot start Python: ${e.message}`)));
    proc.on("close", () => {
      if (/No module named/.test(stderr)) errorMsg = "Python 'bleak' module missing. Run: pip install bleak";
      finish();
    });
  });
}

// Locate the Python interpreter for the BLE helper (project venv first, then system).
function resolvePython() {
  if (process.env.PYTHON_PATH) return process.env.PYTHON_PATH;
  const root = path.join(__dirname, "..");
  const candidates = [
    path.join(root, ".venv", "Scripts", "python.exe"),
    path.join(root, "venv", "Scripts", "python.exe"),
    path.join(__dirname, ".venv", "Scripts", "python.exe"),
    path.join(__dirname, "venv", "Scripts", "python.exe"),
    path.join(root, ".venv", "bin", "python"),
    path.join(root, "venv", "bin", "python"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.platform === "win32" ? "python" : "python3";
}

class HardwareManager {
  constructor(configPath) {
    this.configPath = configPath;
    this.config = this.loadConfig();
    this.currentInterface = null;
    this.sensorCallback = null;
    this.activeMode = this.config.activeMode;
  }

  static defaults() {
    return {
      activeMode: "USB",
      usb: { path: "" },
      bluetooth: { deviceName: "Varmam_Therapy_BLE" },
      wifi: { ip: "192.168.4.1", port: 8080 },
      thresholds: { low: 35, high: 75 },
    };
  }

  // Merge any (possibly partial / differently-cased) config onto defaults.
  static normalizeConfig(data) {
    const d = HardwareManager.defaults();
    data = data && typeof data === "object" ? data : {};
    return {
      activeMode: normalizeMode(data.activeMode) || d.activeMode,
      usb: { ...d.usb, ...(data.usb || {}) },
      bluetooth: { ...d.bluetooth, ...(data.bluetooth || {}) },
      wifi: { ...d.wifi, ...(data.wifi || {}) },
      thresholds: { ...d.thresholds, ...(data.thresholds || {}) },
    };
  }

  // Validate a partial config update. Returns { errors: string[], value }.
  static validateUpdate(body) {
    const errors = [];
    const value = {};
    body = body && typeof body === "object" ? body : {};

    if (body.activeMode !== undefined) {
      const m = normalizeMode(body.activeMode);
      if (!m) errors.push("activeMode must be USB, WiFi or Bluetooth.");
      else value.activeMode = m;
    }
    if (body.usb !== undefined) {
      const p = body.usb && body.usb.path;
      if (p !== undefined && p !== null && typeof p !== "string") errors.push("usb.path must be a string.");
      else if (typeof p === "string" && p.length > 200) errors.push("usb.path is too long.");
      else value.usb = { path: (p || "").trim() };
    }
    if (body.wifi !== undefined) {
      const ip = String((body.wifi && body.wifi.ip) ?? "").trim();
      const port = Number(body.wifi && body.wifi.port !== undefined && body.wifi.port !== "" ? body.wifi.port : 8080);
      // Accept IPv4 or a simple hostname (e.g. esp32.local)
      const ipv4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
      const host = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
      if (ip && !ipv4.test(ip) && !host.test(ip)) errors.push("Wi-Fi IP must be a valid IPv4 address or hostname.");
      else if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push("Wi-Fi port must be an integer between 1 and 65535.");
      else value.wifi = { ip, port };
    }
    if (body.bluetooth !== undefined) {
      const name = String((body.bluetooth && body.bluetooth.deviceName) ?? "").trim();
      if (name.length > 100) errors.push("Bluetooth device name is too long (max 100).");
      else value.bluetooth = { deviceName: name || "Varmam_Therapy_BLE" };
    }
    if (body.thresholds !== undefined) {
      const low = Number(body.thresholds && body.thresholds.low);
      const high = Number(body.thresholds && body.thresholds.high);
      if (!Number.isFinite(low) || !Number.isFinite(high)) errors.push("Force thresholds must be numbers.");
      else if (low < 0 || high < 0) errors.push("Force thresholds cannot be negative.");
      else if (low >= high) errors.push("Minimum force must be lower than maximum force.");
      else if (high > 1000) errors.push("Maximum force must be 1000 N or less.");
      else value.thresholds = { low, high };
    }
    return { errors, value };
  }

  loadConfig() {
    try {
      if (fs.existsSync(this.configPath)) {
        const data = JSON.parse(fs.readFileSync(this.configPath, "utf8"));
        return HardwareManager.normalizeConfig(data);
      }
    } catch (e) {
      console.error("Error loading hardware config, using defaults:", e);
    }
    return HardwareManager.defaults();
  }

  // Atomic write (temp file + rename) so a crash cannot leave a truncated JSON file.
  saveConfig() {
    const tmp = `${this.configPath}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2), "utf8");
      fs.renameSync(tmp, this.configPath);
      return true;
    } catch (e) {
      console.error("Error saving hardware config:", e);
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw new Error(`Could not write hardware_config.json: ${e.message}`);
    }
  }

  // Apply an already-validated partial config. Persists, then reconnects only if needed.
  applyConfig(partial, { forceReconnect = false } = {}) {
    const prev = JSON.stringify([this.config.activeMode, this.config.usb, this.config.wifi, this.config.bluetooth]);
    if (partial.activeMode) {
      this.config.activeMode = partial.activeMode;
      this.activeMode = partial.activeMode;
    }
    if (partial.usb) this.config.usb = partial.usb;
    if (partial.wifi) this.config.wifi = partial.wifi;
    if (partial.bluetooth) this.config.bluetooth = partial.bluetooth;
    if (partial.thresholds) this.config.thresholds = partial.thresholds;
    this.saveConfig();

    const next = JSON.stringify([this.config.activeMode, this.config.usb, this.config.wifi, this.config.bluetooth]);
    // Thresholds are read live by the server, so they never require a reconnect.
    if (forceReconnect || prev !== next) this.reconnect();
  }

  setActiveMode(mode) {
    const normalizedMode = normalizeMode(mode);
    if (!normalizedMode) {
      throw new Error(`Unknown mode "${mode}". Use USB, WiFi or Bluetooth.`);
    }
    console.log(`[HardwareManager] Setting active mode to ${normalizedMode}`);
    this.activeMode = normalizedMode;
    this.config.activeMode = normalizedMode;
    this.saveConfig();
    this.reconnect();
  }

  // Disconnect the current interface and stop auto-reconnecting (until connect/reconnect is called).
  disconnect() {
    if (this.currentInterface) {
      this.currentInterface.disconnect();
    }
  }

  // Identifier of the currently targeted device (COM port, IP:port or BLE name).
  getDeviceIdentifier() {
    if (this.activeMode === "USB") return this.config.usb.path || null;
    if (this.activeMode === "WiFi") return this.config.wifi.ip ? `${this.config.wifi.ip}:${this.config.wifi.port}` : null;
    if (this.activeMode === "Bluetooth") return this.config.bluetooth.deviceName || null;
    return null;
  }

  onSensorData(callback) {
    this.sensorCallback = callback;
    if (this.currentInterface) {
      this.currentInterface.onSensorData(callback);
    }
  }

  getStatus() {
    const iface = this.currentInterface;
    return {
      mode: this.activeMode,
      status: iface ? iface.status : "Disconnected",
      device: this.getDeviceIdentifier(),
      lastError: iface ? iface.lastError || null : null,
      config: this.config,
    };
  }

  isConnected() {
    return !!this.currentInterface && this.currentInterface.status === "Connected";
  }

  startMonitoring() {
    if (this.currentInterface && typeof this.currentInterface.startReading === "function") {
      this.currentInterface.startReading();
    }
  }

  stopMonitoring() {
    if (this.currentInterface && typeof this.currentInterface.stopReading === "function") {
      this.currentInterface.stopReading();
    }
  }

  reconnect() {
    if (this.currentInterface) {
      console.log(`[HardwareManager] Stopping previous interface...`);
      this.currentInterface.disconnect();
      this.currentInterface = null;
    }

    console.log(`[HardwareManager] Starting interface for mode: ${this.activeMode}...`);
    if (this.activeMode === "USB") {
      this.currentInterface = new USBSerialInterface(this.config.usb.path);
    } else if (this.activeMode === "WiFi") {
      this.currentInterface = new WiFiInterface(this.config.wifi.ip, this.config.wifi.port);
    } else if (this.activeMode === "Bluetooth") {
      this.currentInterface = new BLEInterface(this.config.bluetooth.deviceName);
    }

    if (this.currentInterface) {
      if (this.sensorCallback) {
        this.currentInterface.onSensorData(this.sensorCallback);
      }
      this.currentInterface.connect();
    }
  }
}

module.exports = {
  HardwareManager,
  scanBleDevices,
  normalizeMode,
  MODES,
  USBSerialInterface,
  WiFiInterface,
  BLEInterface
};
