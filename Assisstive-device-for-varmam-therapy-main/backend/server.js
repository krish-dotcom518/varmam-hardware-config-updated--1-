const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const mongoose = require("mongoose");
const { SerialPort } = require("serialport");
const { ReadlineParser } = require("@serialport/parser-readline");
const path = require("path");
const { HardwareManager, normalizeMode, scanBleDevices } = require("./hardware");


// ======================================================
// APP SETUP
// ======================================================
const app = express();
// Allowed browser origins. Set CORS_ORIGINS="https://app.example.com,http://localhost:8080"
// to restrict; defaults to allow-all for local development.
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "")
  .split(",").map((o) => o.trim()).filter(Boolean);
const corsOptions = CORS_ORIGINS.length ? { origin: CORS_ORIGINS } : {};
app.use(cors(corsOptions));
app.use(express.json({ limit: "10mb" }));
const ML_SERVICE_URL =
  process.env.ML_SERVICE_URL || "http://localhost:5001";
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: CORS_ORIGINS.length ? CORS_ORIGINS : "*" }
});

// ======================================================
// MONGODB CONNECTION
// ======================================================
// Set MONGODB_URI in the environment (see backend/.env.example). Without it the backend still
// runs: live monitoring works, but sessions are not saved.
const MONGODB_URI = process.env.MONGODB_URI || "";

const dbReady = () => mongoose.connection.readyState === 1;

if (MONGODB_URI) {
  mongoose
    .connect(MONGODB_URI, { serverSelectionTimeoutMS: 8000 })
    .then(() => console.log("✓ MongoDB Connected"))
    .catch((err) => console.log("MongoDB connection error:", err.message));
} else {
  console.log("⚠️ MONGODB_URI not set – running without a database (sessions will not be saved).");
}

// ======================================================
// SCHEMA
// ======================================================
const sessionSchema = new mongoose.Schema({
  doctorName: String,
  doctorExp: String,
  designation: String,
  patientName: String,
  patientAge: Number,
  gender: String,
  diseaseWitnessed: String,
  varmamPoint: String,
  varmamTechnique: String,
  visitDate: String,
  sessionNumber: Number,
  startTime: Date,
  endTime: Date,
  readings: [
    {
      time: Date,
      avg_force: Number,
      max_force: Number,
      matrix: [Number],
      status: String,
      validation: String,
      mode: String,
      unit: String,
      predicted_weight: Number,
      predicted_force: Number
    }
  ]
});

const Session = mongoose.model("Session", sessionSchema);

// ======================================================
// STATE VARIABLES
// ======================================================
let currentSession = null;
let lastReadingTime = null;
let simulationMode = false;
let simulationInterval = null;
let simulatedBattery = 100;
let batteryDirection = -1;
const firmwareVersion = "v3.2.1";
const sensorCount = 64;

const hardwareManager = new HardwareManager(path.join(__dirname, "hardware_config.json"));

// Register hardware listener
hardwareManager.onSensorData(async (sensorData) => {
  if (!simulationMode) {
    await processSensorData(sensorData, hardwareManager.activeMode);
  }
});

// Auto connect at startup
if (process.env.DOCKER_ENV !== "true") {
  hardwareManager.reconnect();
}



// ======================================================
// HELPER FOR ML SERVICE PREDICTION
// ======================================================
async function getMLPredictions(matrix, status, sessionId) {
  const now = Date.now();
  let delta_t = 0.2; // default 200ms
  if (lastReadingTime) {
    delta_t = (now - lastReadingTime) / 1000;
  }
  lastReadingTime = now;

  try {
    const response = await fetch(`${ML_SERVICE_URL}/predict`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        matrix,
        delta_t,
        state_label: status || "steady",
        sessionId
      })
    });

    if (response.ok) {
      return await response.json();
    }
  } catch (err) {
    // Graceful degradation when the Python ML microservice isn't running
    console.log("⚠️ ML Service offline, using default calculations");
  }
  return null;
}

// ======================================================
// SENSOR DATA PROCESSOR
// ======================================================
async function processSensorData(data, mode) {
  try {
    if (!data.matrix || data.matrix.length !== 64) {
      console.log("Invalid matrix length received:", data.matrix ? data.matrix.length : 0);
      return;
    }

    const sessionId = currentSession ? `${currentSession.patientName}_${currentSession.sessionNumber}` : "live_preview";
    
    // Get predictions from the Python ML service
    const predictions = await getMLPredictions(data.matrix, data.status, sessionId);
    
    // Set predicted values or fallback to default raw values
    const predicted_weight = predictions ? predictions.predicted_weight : 0;
    
    // If the ML service is ready, we use the drift-compensated force;
    // otherwise we fallback to the raw maximum force.
    const predicted_force = predictions ? predictions.predicted_force : Number(data.max_force);

    // Get dynamic thresholds from hardware config
    const thresholds = hardwareManager.config.thresholds || { low: 35.0, high: 75.0 };

    // Perform clinical validation check (based on drift-compensated force if available)
    let validation = "Correct Pressure";
    if (predicted_force < thresholds.low) {
      validation = "Low Pressure";
    } else if (predicted_force > thresholds.high) {
      validation = "High Pressure";
    }

    const sensorPacket = {
      time: new Date(),
      avg_force: Number(data.avg_force),
      max_force: Number(data.max_force),
      matrix: data.matrix,
      status: data.status || "steady",
      validation,
      mode,
      // Raw matrix unit: real hardware reports volts, the simulator reports newtons.
      unit: mode === "Simulated" ? "N" : "V",
      predicted_weight,
      predicted_force,
    };
    const rawUnit = sensorPacket.unit;

    // Emit live packet to Socket.io frontend clients
    io.emit("sensorData", sensorPacket);

    // Save reading to MongoDB Atlas database session document if session is active
    if (currentSession) {
      if (dbReady()) {
        await Session.updateOne(
          {
            patientName: currentSession.patientName,
            sessionNumber: currentSession.sessionNumber
          },
          {
            $push: {
              readings: sensorPacket
            }
          }
        );
      }
      console.log(`[${mode}] Stored data | Peak Raw: ${data.max_force}${rawUnit} | ML Force: ${predicted_force.toFixed(2)}N | Weight: ${predicted_weight.toFixed(1)}g`);
    } else {
      // Just log preview occasionally to prevent log spam
      if (Math.random() < 0.05) {
        console.log(`[${mode} Preview] Peak Raw: ${data.max_force}${rawUnit} | ML Force: ${predicted_force.toFixed(2)}N | Weight: ${predicted_weight.toFixed(1)}g`);
      }
    }
  } catch (err) {
    console.log("Sensor Processing Error:", err);
  }
}

// ======================================================
// ESP32 SIMULATION SERVICE
// ======================================================
function startSimulator() {
  if (simulationInterval) clearInterval(simulationInterval);
  
  console.log("🔌 Simulator service started");
  simulationInterval = setInterval(async () => {
    if (!currentSession) return;

    // Generate a bell-shaped Gaussian pressure matrix centered around the middle (3.5, 3.5)
    // The peak amplitude oscillates slowly over time to simulate a therapist applying/releasing force.
    const tick = Date.now() / 1000;
    const baseOsc = Math.sin(tick / 4); // oscillates between -1 and 1
    const peakVal = 42 + baseOsc * 30 + (Math.random() - 0.5) * 6; // oscillates ~12 to ~72 N
    
    const matrix = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const dx = r - 3.5;
        const dy = c - 3.5;
        const dist = Math.sqrt(dx * dx + dy * dy);
        
        // Gaussian spread: force decreases with distance from center
        const rawVal = peakVal * Math.exp(-dist * dist / 7.5);
        const noise = (Math.random() - 0.5) * 3.5;
        const val = Math.max(0, Math.min(100, rawVal + noise));
        matrix.push(parseFloat(val.toFixed(1)));
      }
    }

    const avg_force = parseFloat((matrix.reduce((a, b) => a + b, 0) / 64).toFixed(2));
    const max_force = parseFloat(Math.max(...matrix).toFixed(2));
    
    // Force increasing = "loading", decreasing = "unloading", otherwise "steady"
    let status = "steady";
    if (baseOsc > 0.1) status = "loading";
    else if (baseOsc < -0.1) status = "unloading";

    await processSensorData({ matrix, avg_force, max_force, status, battery: Math.round(simulatedBattery),
        firmware: "v3.2.1" }, "Simulated");
  }, 350); // Emit sensor frame every 350ms (~3Hz)
}

function stopSimulator() {
  if (simulationInterval) {
    clearInterval(simulationInterval);
    simulationInterval = null;
    console.log("🔌 Simulator service stopped");
  }
}

// ======================================================
// REST ENDPOINTS
// ======================================================

// Health check endpoint
app.get("/", (req, res) => {
  res.send("Varmam Clinical Backend Running Successfully");
});
// List all sessions (excluding full readings array for efficiency)
app.get("/sessions", async (req, res) => {
  try {
    if (!dbReady()) return res.send([]);
    const list = await Session.find({}, { readings: 0 }).sort({ startTime: -1 });
    res.send(list);
  } catch (err) {
    console.log(err);
    res.status(500).send("Error fetching sessions");
  }
});

// Fetch detailed readings for a specific session
app.get("/sessions/:id", async (req, res) => {
  try {
    if (!dbReady()) return res.status(503).send("Database offline");
    const session = await Session.findById(req.params.id);
    if (!session) return res.status(404).send("Session not found");
    res.send(session);
  } catch (err) {
    console.log(err);
    res.status(500).send("Error fetching session details");
  }
});

// Fetch next session number for a patient
app.get("/next-session/:patientName", async (req, res) => {
  try {
    const patientName = decodeURIComponent(req.params.patientName);
    if (!dbReady()) return res.send({ nextSession: 1 });
    const latest = await Session.findOne({ patientName }).sort({ sessionNumber: -1 });
    const nextSession = latest ? latest.sessionNumber + 1 : 1;
    res.send({ nextSession });
  } catch (err) {
    console.log(err);
    res.status(500).send("Error fetching session number");
  }
});

// Start session
app.post("/session-start", async (req, res) => {
  try {
    // Check the *live* hardware state first so a failed start never leaves a stale session behind.
    const statusInfo = hardwareManager.getStatus();
    if (statusInfo.status !== "Connected" && !simulationMode) {
      return res.status(400).send({
        message: `Hardware not connected (${statusInfo.mode}: ${statusInfo.status}${statusInfo.lastError ? " – " + statusInfo.lastError : ""})`
      });
    }

    currentSession = {
      ...req.body,
      startTime: new Date(),
      readings: []
    };

    hardwareManager.startMonitoring();
    lastReadingTime = null;

    // Upsert session details in MongoDB Atlas (skipped when the DB is offline)
    if (dbReady()) {
      await Session.updateOne(
        {
          patientName: currentSession.patientName,
          sessionNumber: currentSession.sessionNumber
        },
        {
          $set: {
            doctorName: currentSession.doctorName,
            doctorExp: currentSession.doctorExp,
            designation: currentSession.designation,
            patientName: currentSession.patientName,
            patientAge: currentSession.patientAge,
            gender: currentSession.gender,
            diseaseWitnessed: currentSession.diseaseWitnessed,
            varmamPoint: currentSession.varmamPoint,
            varmamTechnique: currentSession.varmamTechnique,
            visitDate: currentSession.visitDate,
            startTime: currentSession.startTime
          }
        },
        { upsert: true }
      );
    } else {
      console.log("⚠️ MongoDB offline – session will stream live but will not be saved.");
    }

    console.log(`✓ Session Started for patient: ${currentSession.patientName}`);

    // Clear models sequence history
    try {
      const sessionId = `${currentSession.patientName}_${currentSession.sessionNumber}`;
      await fetch(`${ML_SERVICE_URL}/clear-session/${sessionId}`, { method: "POST" });
    } catch (e) {}

    // Auto-trigger simulation mode if configured
    if (simulationMode) {
      startSimulator();
    }

    res.send({ message: "Session started successfully", currentSession, persisted: dbReady() });
  } catch (err) {
    console.log(err);
    // Roll back so state is not stale after a failure
    currentSession = null;
    try { hardwareManager.stopMonitoring(); } catch (e) {}
    res.status(500).send("Session start failed");
  }
});

// End session
app.post("/end-session", async (req, res) => {
  if (!currentSession) {
    return res.status(400).send("No active session");
  }
  const ending = currentSession;
  // Always stop streaming and clear state first, even if the DB write fails.
  currentSession = null;
  stopSimulator();
  try { hardwareManager.stopMonitoring(); } catch (e) { console.log("stopMonitoring error:", e.message); }

  try {
    if (dbReady()) {
      await Session.updateOne(
        { patientName: ending.patientName, sessionNumber: ending.sessionNumber },
        { $set: { endTime: new Date() } }
      );
    }
    console.log(`✓ Session Ended for patient: ${ending.patientName}`);
    res.send({ message: "Session ended successfully", persisted: dbReady() });
  } catch (err) {
    console.log(err);
    res.status(500).send("Database update failed");
  }
});

// Toggle ESP32 simulation mode
app.post("/toggle-simulation", (req, res) => {
  simulationMode = req.body.enable;
  console.log(`Simulator setting updated: ${simulationMode}`);
  
  if (simulationMode && currentSession) {
    startSimulator();
  } else {
    stopSimulator();
  }
  res.send({ success: true, simulationMode });
});

// Build the status payload shared by /device-status and /hardware/status.
function buildHardwareStatus() {
  const info = hardwareManager.getStatus();
  return {
    mode: simulationMode ? "Simulated" : info.mode,
    status: simulationMode ? "Connected" : info.status,
    // Real hardware details are always reported, even while the simulator is on.
    selectedMode: info.mode,
    hardwareStatus: info.status,
    connected: simulationMode ? true : info.status === "Connected",
    device: info.device,
    lastError: info.lastError,
    simulation: simulationMode,
    sessionActive: !!currentSession,
    config: info.config
  };
}

// List available USB COM Ports
app.get("/com-ports", async (req, res) => {
  try {
    const list = await SerialPort.list();
    const ports = list.map((p) => ({
      path: p.path,
      manufacturer: p.manufacturer || null,
      friendlyName: p.friendlyName || null
    }));
    const info = hardwareManager.getStatus();
    const activePortPath =
      info.mode === "USB" && info.status === "Connected" ? info.config.usb.path : null;
    res.send({
      paths: ports.map((p) => p.path), // backwards compatible
      ports,
      activePortPath,
      configuredPath: info.config.usb.path || null
    });
  } catch (err) {
    console.log("COM Listing error:", err);
    res.status(500).send({ paths: [], ports: [], activePortPath: null, error: err.message });
  }
});

// Connect to / disconnect from a specific COM Port
app.post("/connect-usb", (req, res) => {
  const comPath = req.body && req.body.path;
  if (currentSession) {
    return res.status(409).send({ success: false, message: "End the active session before changing the USB connection." });
  }
  try {
    if (comPath !== undefined && comPath !== null && typeof comPath !== "string") {
      return res.status(400).send({ success: false, message: "path must be a string" });
    }
    if (comPath && comPath.trim()) {
      hardwareManager.applyConfig(
        { activeMode: "USB", usb: { path: comPath.trim() } },
        { forceReconnect: true }
      );
      res.send({ success: true, message: `Connecting to ${comPath.trim()}`, ...buildHardwareStatus() });
    } else {
      // Empty path = disconnect USB (keeps the saved path so the user can reconnect)
      if (hardwareManager.activeMode === "USB") hardwareManager.disconnect();
      res.send({ success: true, message: "Disconnected USB Serial", ...buildHardwareStatus() });
    }
  } catch (err) {
    console.log("USB connection error:", err);
    res.status(500).send({ success: false, message: err.message });
  }
});

// Set active mode route (accepts USB / WiFi / Bluetooth, any casing)
app.post("/set-active-mode", (req, res) => {
  const mode = req.body && req.body.mode;
  if (!normalizeMode(mode)) {
    return res.status(400).send({ success: false, error: `Unknown mode "${mode}". Use USB, WiFi or Bluetooth.` });
  }
  if (currentSession) {
    return res.status(409).send({ success: false, error: "End the active session before changing the connection mode." });
  }
  try {
    hardwareManager.setActiveMode(mode);
    res.send({ success: true, activeMode: hardwareManager.activeMode });
  } catch (err) {
    res.status(500).send({ success: false, error: err.message });
  }
});

// Explicitly connect (using saved config) or disconnect the active interface.
app.post("/hardware/connect", (req, res) => {
  try {
    const mode = req.body && req.body.mode;
    if (mode !== undefined && !normalizeMode(mode)) {
      return res.status(400).send({ success: false, error: `Unknown mode "${mode}".` });
    }
    if (mode) {
      hardwareManager.setActiveMode(mode); // persists and reconnects
    } else {
      hardwareManager.reconnect();
    }
    res.send({ success: true, ...buildHardwareStatus() });
  } catch (err) {
    res.status(500).send({ success: false, error: err.message });
  }
});

app.post("/hardware/disconnect", (req, res) => {
  try {
    if (currentSession) {
      return res.status(409).send({ success: false, error: "End the active session before disconnecting hardware." });
    }
    hardwareManager.disconnect();
    res.send({ success: true, ...buildHardwareStatus() });
  } catch (err) {
    res.status(500).send({ success: false, error: err.message });
  }
});

// Scan for nearby BLE devices (needs python + bleak on the machine running the backend)
let bleScanning = false;
app.get("/ble-scan", async (req, res) => {
  if (bleScanning) return res.status(429).send({ success: false, error: "A BLE scan is already running.", devices: [] });
  if (hardwareManager.activeMode === "Bluetooth" && hardwareManager.isConnected()) {
    return res.status(409).send({ success: false, error: "Disconnect Bluetooth before scanning.", devices: [] });
  }
  bleScanning = true;
  try {
    const devices = await scanBleDevices();
    const named = devices.filter((d) => d.name || d.matchesService);
    named.sort((a, b) => Number(b.matchesService) - Number(a.matchesService) || (b.rssi ?? -999) - (a.rssi ?? -999));
    res.send({ success: true, devices: named });
  } catch (err) {
    res.status(500).send({ success: false, error: err.message, devices: [] });
  } finally {
    bleScanning = false;
  }
});

// Get active hardware connectivity status (called by Therapy details polling)
app.get("/hardware/status", (req, res) => {
  res.json(buildHardwareStatus());
});

// Validate, persist and apply hardware config (called by the Hardware Settings panel).
app.post("/save-hardware-config", (req, res) => {
  try {
    const { errors, value } = HardwareManager.validateUpdate(req.body);
    if (errors.length) {
      return res.status(400).send({ success: false, error: errors.join(" "), errors });
    }
    if (Object.keys(value).length === 0) {
      return res.status(400).send({ success: false, error: "No configuration values supplied." });
    }
    // Changing connection settings mid-session would drop the stream.
    const touchesConnection = value.activeMode || value.usb || value.wifi || value.bluetooth;
    if (currentSession && touchesConnection) {
      return res.status(409).send({ success: false, error: "End the active session before changing connection settings." });
    }
    hardwareManager.applyConfig(value, { forceReconnect: !!(req.body && req.body.connect) });
    res.send({ success: true, config: hardwareManager.config, ...buildHardwareStatus() });
  } catch (err) {
    res.status(500).send({ success: false, error: err.message });
  }
});

// WiFi REST data ingestion endpoint (legacy compatibility)
app.post("/esp-data", async (req, res) => {
  try {
    await processSensorData(req.body, "WiFi");
    res.send({ success: true, message: "WiFi Data Received" });
  } catch (err) {
    console.log(err);
    res.status(500).send("WiFi Ingestion Error");
  }
});

// Bluetooth REST data ingestion endpoint (legacy compatibility)
app.post("/bluetooth-data", async (req, res) => {
  try {
    await processSensorData(req.body, "Bluetooth");
    res.send({ success: true, message: "Bluetooth Data Received" });
  } catch (err) {
    console.log(err);
    res.status(500).send("Bluetooth Ingestion Error");
  }
});

app.get("/device-status", (req, res) => {
  if (simulationMode) {
    simulatedBattery += batteryDirection * 0.2;

    if (simulatedBattery <= 20)
      batteryDirection = 1;

    if (simulatedBattery >= 100)
      batteryDirection = -1;
  }

  res.json({
    battery: Math.round(simulatedBattery),
    firmware: firmwareVersion,
    sensors: sensorCount,
    ...buildHardwareStatus()
  });
});

// ======================================================
// SERVER RUN
// ======================================================
const PORT = Number(process.env.PORT) || 5000;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`✓ Node.js Server running on http://localhost:${PORT}`);
});