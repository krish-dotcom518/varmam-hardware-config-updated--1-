// Single place that knows where the backend lives.
//
// Set VITE_BACKEND_URL in `.env` (see `.env.example`). When it is not set we fall back to
// http://localhost:5000, which is only correct when the browser runs on the *same computer*
// as the Node backend (and therefore the same computer the ESP32 is plugged into).

const RAW_URL = (import.meta.env.VITE_BACKEND_URL as string | undefined) || "http://localhost:5000";

/** Backend base URL without a trailing slash. */
export const BACKEND_URL = RAW_URL.replace(/\/+$/, "");

export type ConnectionMode = "USB" | "WiFi" | "Bluetooth";
export type ConnectionState = "Connected" | "Connecting" | "Disconnected" | "Failed";

export type HardwareConfig = {
  activeMode: ConnectionMode;
  usb: { path: string };
  wifi: { ip: string; port: number };
  bluetooth: { deviceName: string };
  thresholds: { low: number; high: number };
};

export type DeviceStatus = {
  battery: number;
  firmware: string;
  sensors: number;
  /** "Simulated" while the simulator is on, otherwise the selected mode. */
  mode: string;
  status: string;
  selectedMode: ConnectionMode;
  /** Real state of the physical connection (never faked by the simulator). */
  hardwareStatus: ConnectionState;
  connected: boolean;
  device: string | null;
  lastError: string | null;
  simulation: boolean;
  sessionActive: boolean;
  config: HardwareConfig;
};

export type ComPort = { path: string; manufacturer: string | null; friendlyName: string | null };
export type BleDevice = { address: string; name: string | null; rssi: number | null; matchesService: boolean };

export class ApiError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit, timeoutMs = 10000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${BACKEND_URL}${path}`, { ...init, signal: ctrl.signal });
  } catch (e: any) {
    throw new ApiError(
      e?.name === "AbortError"
        ? "The backend did not respond in time."
        : `Could not reach the backend at ${BACKEND_URL}. Is it running?`,
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* plain-text response */
  }
  if (!res.ok) {
    const msg =
      (body && typeof body === "object" && (body.error || body.message)) ||
      (typeof body === "string" && body) ||
      `Server error (${res.status})`;
    throw new ApiError(String(msg), res.status);
  }
  return body as T;
}

export const apiGet = <T = any>(path: string, timeoutMs?: number) => request<T>(path, undefined, timeoutMs);

export const apiPost = <T = any>(path: string, body: object = {}, timeoutMs?: number) =>
  request<T>(
    path,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    timeoutMs,
  );

/**
 * Returns a human-readable warning when the configured backend URL cannot work from this
 * browser (e.g. a hosted site that still points at localhost), otherwise null.
 */
export function getBackendWarning(): string | null {
  if (typeof window === "undefined") return null;
  const pageHost = window.location.hostname;
  const pageIsLocal = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(pageHost);
  let backend: URL;
  try {
    backend = new URL(BACKEND_URL);
  } catch {
    return `VITE_BACKEND_URL ("${BACKEND_URL}") is not a valid URL.`;
  }
  const backendIsLocal = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(backend.hostname);

  if (backendIsLocal && !pageIsLocal) {
    return (
      "This page is hosted remotely but the backend URL is " +
      BACKEND_URL +
      ". 'localhost' here means the computer running your browser, not the computer with the ESP32. " +
      "Set VITE_BACKEND_URL to an HTTPS tunnel (Cloudflare Tunnel / ngrok) that points to the ESP32 computer."
    );
  }
  if (window.location.protocol === "https:" && backend.protocol === "http:" && !backendIsLocal) {
    return "This page uses HTTPS but the backend URL is plain HTTP; browsers block that (mixed content). Use an HTTPS URL for VITE_BACKEND_URL.";
  }
  return null;
}
