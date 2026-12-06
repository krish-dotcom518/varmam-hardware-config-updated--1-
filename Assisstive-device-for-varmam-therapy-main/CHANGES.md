# Changes in this update

## Backend
- `hardware.js`: canonical mode normalisation (`usb`/`USB`/`Wi-Fi`/`ble`… all accepted, config file included); config merge + validation;
  atomic config writes; `applyConfig` (reconnects only when connection settings changed); `lastError` tracked per interface;
  null-safe USB close/start/stop; Wi-Fi connect timeout; BLE spawn errors surfaced; python resolved from `.venv`/`venv`/system; BLE scan helper.
- `server.js`: `/session-start` checks live hardware state *before* creating a session and rolls back on failure; `/end-session` always
  clears state; all MongoDB calls guarded by `readyState`; removed dead `hardwareConnected`/`serialPortInstance`/`/connect-hardware`
  (which reported a fake "Connected"); validated `/save-hardware-config`; richer `/device-status` + `/hardware/status`;
  new `/hardware/disconnect`, `/ble-scan`; `PORT`, `MONGODB_URI`, `CORS_ORIGINS` env vars.
- `ble_client.py`: `--scan` mode; START/STOP use write-without-response (with fallback). `bluetooth_ble.ino`: adds `PROPERTY_WRITE_NR`
  (**re-flash the ESP32 to benefit**).
- `ml_service.py`: finds models in `MODELS_DIR`, `backend/models`, `../models/models`, `../models`.
- `hardware_config.json`: neutral defaults (USB, no port) instead of COM9/Bluetooth.

## Frontend
- `src/lib/api.ts` (new): `VITE_BACKEND_URL` handling, typed API helpers, remote-hosting warnings.
- `src/components/HardwareSettings.tsx` (new) + **Hardware** tab in the dashboard (plus mobile tab strip).
- `therapy.tsx`, `patient.tsx`: removed hardcoded `http://localhost:5000`.
- Dashboard: single shared status poller; Connectivity card shows real mode/state; thresholds in alerts/reports come from config.

## Second pass
- **Firmware** (`usb_serial`, `wifi_tcp`, `bluetooth_ble`, and `firmware.zip` rebuilt): standardised on the CD4067 pinout
  (rows 13,14,33,16,17,19,2,4; SIG=32; S0–S2 = 27,26,25; S3 to GND; 20 kΩ pull-downs), 0.000–3.300 V CSV at 10 Hz, START/STOP in all
  three modes, BLE MTU 517 + write-no-response. Wi-Fi sketch now actually reads START/STOP from the TCP client and has placeholder
  credentials (the previous real SSID/password were removed from source).
- **Volts end to end:** backend loading/unloading detection is scale-aware (0.05 V on the volt scale); hardware packets carry `unit: "V"`
  (simulator `"N"`); dashboard heatmap and Avg/Max cards show volts for hardware; console logs say V, not N.
- **ml_service.py:** LSTM force converted kgf → N (× `KGF_TO_N`, default 9.81).
- **MongoDB:** credentials removed from `server.js`; set `MONGODB_URI` (without it the app runs, but sessions are not saved).
- **Docker:** `VITE_BACKEND_URL` build arg in `Dockerfile.frontend`/`docker-compose.yml`; `MONGODB_URI`/`CORS_ORIGINS` passed to backend.
- `frontend/` documented as an unused placeholder.

## Needs your attention
- **Rotate the old MongoDB password and Wi-Fi password** – they were in the repo history and in the files you uploaded.
- Set `MONGODB_URI` before expecting sessions to be saved.
- Re-flash all three firmware sketches; fill in Wi-Fi credentials in `wifi_tcp.ino`.
- Not run here: `npm run build`, the ESP32 firmware compile (only the scan logic was compiled against a mock), or any physical-hardware test.
