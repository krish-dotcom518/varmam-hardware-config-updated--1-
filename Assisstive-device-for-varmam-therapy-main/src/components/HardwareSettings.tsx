import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Bluetooth, Cable, Loader2, PlugZap, RefreshCw, Save, Search, Unplug, Wifi } from "lucide-react";
import {
  ApiError, BACKEND_URL, apiGet, apiPost, getBackendWarning,
  type BleDevice, type ComPort, type ConnectionMode, type DeviceStatus,
} from "@/lib/api";

type Props = {
  /** Latest /device-status payload from the dashboard poller (null until the first response). */
  status: DeviceStatus | null;
  /** True when the last status poll failed. */
  backendOffline: boolean;
  /** Re-poll /device-status right now. */
  onRefresh: () => Promise<void> | void;
  /** Reuse the dashboard's toast + alert log. */
  notify: (text: string, ok: boolean) => void;
};

const MODE_OPTIONS: { id: ConnectionMode; label: string; sub: string; icon: typeof Cable }[] = [
  { id: "USB", label: "USB", sub: "Serial cable", icon: Cable },
  { id: "WiFi", label: "Wi-Fi", sub: "TCP socket", icon: Wifi },
  { id: "Bluetooth", label: "Bluetooth", sub: "BLE", icon: Bluetooth },
];

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HOSTNAME = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

const inputCls =
  "w-full rounded-xl border border-border bg-card/80 px-4 py-2.5 text-sm text-foreground outline-none transition-all placeholder:text-muted-foreground/60 focus:border-primary focus:ring-4 focus:ring-primary/15 disabled:opacity-50";
const labelCls = "mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground";

export function HardwareSettings({ status, backendOffline, onRefresh, notify }: Props) {
  // ── Draft form state (strings so users can type freely) ───────────────────
  const [mode, setMode] = useState<ConnectionMode>("USB");
  const [usbPath, setUsbPath] = useState("");
  const [wifiIp, setWifiIp] = useState("");
  const [wifiPort, setWifiPort] = useState("");
  const [bleName, setBleName] = useState("");
  const [low, setLow] = useState("");
  const [high, setHigh] = useState("");

  const [ports, setPorts] = useState<ComPort[]>([]);
  const [portsLoading, setPortsLoading] = useState(false);
  const [portsError, setPortsError] = useState<string | null>(null);
  const [bleDevices, setBleDevices] = useState<BleDevice[]>([]);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState<null | "connect" | "disconnect" | "thresholds" | "mode">(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [backendWarning, setBackendWarning] = useState<string | null>(null);

  const loaded = useRef(false);
  const prevState = useRef<string | null>(null);

  const sessionActive = !!status?.sessionActive;

  // Fill the form from the backend's saved configuration (never from hardcoded values).
  const syncFromConfig = useCallback((cfg: DeviceStatus["config"]) => {
    setMode(cfg.activeMode);
    setUsbPath(cfg.usb.path || "");
    setWifiIp(cfg.wifi.ip || "");
    setWifiPort(String(cfg.wifi.port ?? ""));
    setBleName(cfg.bluetooth.deviceName || "");
    setLow(String(cfg.thresholds.low));
    setHigh(String(cfg.thresholds.high));
  }, []);

  useEffect(() => {
    setBackendWarning(getBackendWarning());
  }, []);

  useEffect(() => {
    if (status?.config && !loaded.current) {
      loaded.current = true;
      syncFromConfig(status.config);
    }
  }, [status, syncFromConfig]);

  // Tell the user when the *real* connection state changes (e.g. cable unplugged, connect failed).
  useEffect(() => {
    if (!status) return;
    const cur = status.hardwareStatus;
    const prev = prevState.current;
    prevState.current = cur;
    if (prev === null || prev === cur) return;
    if (cur === "Connected") notify(`✅ ${status.selectedMode} connected${status.device ? ` (${status.device})` : ""}`, true);
    else if (cur === "Failed") notify(`❌ ${status.selectedMode} connection failed${status.lastError ? `: ${status.lastError}` : ""}`, false);
    else if (cur === "Disconnected" && prev === "Connected") notify(`⚠️ ${status.selectedMode} disconnected`, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.hardwareStatus]);

  // ── COM ports ─────────────────────────────────────────────────────────────
  const loadPorts = useCallback(async () => {
    setPortsLoading(true);
    setPortsError(null);
    try {
      const d = await apiGet<{ ports?: ComPort[]; paths: string[] }>("/com-ports");
      setPorts(d.ports ?? d.paths.map((p) => ({ path: p, manufacturer: null, friendlyName: null })));
    } catch (e) {
      setPorts([]);
      setPortsError(e instanceof Error ? e.message : "Could not list COM ports");
    } finally {
      setPortsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (mode === "USB") loadPorts();
  }, [mode, loadPorts]);

  // ── Helpers ───────────────────────────────────────────────────────────────
  const fail = (e: unknown, fallback: string) => {
    const msg = e instanceof ApiError || e instanceof Error ? e.message : fallback;
    notify(`❌ ${msg}`, false);
  };

  function validateConnection(): Record<string, string> {
    const e: Record<string, string> = {};
    if (mode === "USB" && !usbPath.trim()) e.usb = "Select a COM port.";
    if (mode === "WiFi") {
      const ip = wifiIp.trim();
      if (!ip) e.wifiIp = "Enter the ESP32 IP address.";
      else if (!IPV4.test(ip) && !HOSTNAME.test(ip)) e.wifiIp = "Enter a valid IPv4 address (e.g. 192.168.1.50) or hostname.";
      const port = Number(wifiPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) e.wifiPort = "Port must be 1–65535.";
    }
    if (mode === "Bluetooth" && !bleName.trim()) e.ble = "Enter the Bluetooth device name.";
    return e;
  }

  function validateThresholds(): Record<string, string> {
    const e: Record<string, string> = {};
    const l = Number(low), h = Number(high);
    if (low.trim() === "" || !Number.isFinite(l) || l < 0) e.low = "Enter a number ≥ 0.";
    if (high.trim() === "" || !Number.isFinite(h) || h <= 0) e.high = "Enter a number > 0.";
    else if (h > 1000) e.high = "Maximum is 1000 N.";
    if (!e.low && !e.high && l >= h) e.high = "Maximum must be greater than minimum.";
    return e;
  }

  // ── Actions ───────────────────────────────────────────────────────────────
  async function selectMode(next: ConnectionMode) {
    if (next === mode || busy) return;
    if (sessionActive) return notify("⚠️ End the active session before changing the connection mode.", false);
    setErrors({});
    setBusy("mode");
    try {
      await apiPost("/set-active-mode", { mode: next });
      setMode(next);
      setBleDevices([]);
      notify(`Mode switched to ${next}`, true);
    } catch (e) {
      fail(e, "Could not switch mode");
    } finally {
      setBusy(null);
      onRefresh();
    }
  }

  async function connect() {
    const e = validateConnection();
    setErrors(e);
    if (Object.keys(e).length) return;
    setBusy("connect");
    try {
      if (mode === "USB") {
        // Existing endpoint: saves the port to hardware_config.json, selects USB and reconnects.
        await apiPost("/connect-usb", { path: usbPath.trim() });
      } else {
        const body =
          mode === "WiFi"
            ? { activeMode: "WiFi", wifi: { ip: wifiIp.trim(), port: Number(wifiPort) } }
            : { activeMode: "Bluetooth", bluetooth: { deviceName: bleName.trim() } };
        await apiPost("/save-hardware-config", { ...body, connect: true });
      }
      notify(`Settings saved — connecting via ${mode}…`, true);
    } catch (err) {
      fail(err, "Could not save settings");
    } finally {
      setBusy(null);
      onRefresh();
    }
  }

  async function disconnect() {
    setBusy("disconnect");
    try {
      await apiPost("/hardware/disconnect");
      notify("Hardware disconnected", true);
    } catch (err) {
      fail(err, "Could not disconnect");
    } finally {
      setBusy(null);
      onRefresh();
    }
  }

  async function saveThresholds() {
    const e = validateThresholds();
    setErrors(e);
    if (Object.keys(e).length) return;
    setBusy("thresholds");
    try {
      const res = await apiPost<{ config: DeviceStatus["config"] }>("/save-hardware-config", {
        thresholds: { low: Number(low), high: Number(high) },
      });
      if (res.config) {
        setLow(String(res.config.thresholds.low));
        setHigh(String(res.config.thresholds.high));
      }
      notify("✅ Force thresholds saved", true);
    } catch (err) {
      fail(err, "Could not save thresholds");
    } finally {
      setBusy(null);
      onRefresh();
    }
  }

  async function scanBle() {
    setScanning(true);
    setBleDevices([]);
    try {
      const d = await apiGet<{ devices: BleDevice[] }>("/ble-scan", 30000);
      setBleDevices(d.devices);
      if (d.devices.length === 0) notify("No Bluetooth devices found. Is the ESP32 powered on?", false);
    } catch (err) {
      fail(err, "Bluetooth scan failed");
    } finally {
      setScanning(false);
    }
  }

  // ── Derived display ───────────────────────────────────────────────────────
  const live = status?.hardwareStatus ?? "Disconnected";
  const isSelectedLive = status?.selectedMode === mode;
  const stateTone =
    backendOffline || !status ? "bg-secondary text-muted-foreground"
    : live === "Connected" ? "bg-green-500/15 text-green-600"
    : live === "Connecting" ? "bg-amber-500/15 text-amber-600"
    : live === "Failed" ? "bg-red-500/15 text-red-600"
    : "bg-secondary text-muted-foreground";
  const stateLabel = backendOffline ? "Backend offline" : !status ? "Loading…" : live;
  const connectedOrConnecting = live === "Connected" || live === "Connecting";
  const locked = busy !== null || sessionActive;

  const portKnown = ports.some((p) => p.path === usbPath);

  return (
    <div className="space-y-6">
      {backendWarning && (
        <div className="flex items-start gap-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-700">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>{backendWarning}</p>
        </div>
      )}

      {/* Status */}
      <section className="glass-card rounded-3xl p-6">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b pb-3">
          <div>
            <h3 className="font-display text-base font-semibold text-foreground">Hardware Connection</h3>
            <p className="text-xs text-muted-foreground">Live status reported by the backend at {BACKEND_URL}</p>
          </div>
          <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold ${stateTone}`}>
            <span className={`h-2 w-2 rounded-full bg-current ${live === "Connecting" && !backendOffline ? "animate-pulse" : ""}`} />
            {stateLabel}
          </span>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <StatusItem label="Selected mode" value={status ? (status.selectedMode === "WiFi" ? "Wi-Fi" : status.selectedMode) : "—"} />
          <StatusItem label="Device" value={status?.device || "Not configured"} mono />
          <StatusItem label="Sensors" value={status ? `${status.sensors} taxels` : "—"} />
        </div>
        {status?.lastError && live !== "Connected" && (
          <p className="mt-3 rounded-xl border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-600">
            Last error: {status.lastError}
          </p>
        )}
        {status?.simulation && (
          <p className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-700">
            Simulator is enabled on the backend, so the dashboard shows simulated data. The status above still reflects the
            real hardware connection.
          </p>
        )}
        {sessionActive && (
          <p className="mt-3 text-xs text-muted-foreground">A session is running — connection settings are locked until it ends.</p>
        )}
      </section>

      {/* Connection settings */}
      <section className="glass-card rounded-3xl p-6">
        <div className="mb-4 border-b pb-3">
          <h3 className="font-display text-base font-semibold text-foreground">Connection Mode</h3>
          <p className="text-xs text-muted-foreground">Choose how the ESP32 talks to this backend. Selecting a mode saves it.</p>
        </div>

        <div className="grid gap-3 sm:grid-cols-3" role="radiogroup" aria-label="Connection mode">
          {MODE_OPTIONS.map((m) => {
            const Icon = m.icon;
            const active = mode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={locked}
                onClick={() => selectMode(m.id)}
                className={`flex items-center gap-3 rounded-2xl border p-4 text-left transition disabled:cursor-not-allowed disabled:opacity-60 ${
                  active ? "border-primary bg-primary/5 shadow-glow" : "border-border bg-card/70 hover:border-primary/40"
                }`}
              >
                <span className={`grid h-9 w-9 place-items-center rounded-xl ${active ? "gradient-primary text-primary-foreground" : "bg-primary/10 text-primary"}`}>
                  <Icon className="h-4 w-4" />
                </span>
                <span>
                  <span className="block font-display text-sm font-semibold text-foreground">{m.label}</span>
                  <span className="block text-[11px] text-muted-foreground">{m.sub}</span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="mt-6 space-y-4">
          {mode === "USB" && (
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label htmlFor="hw-com" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">COM port</label>
                <button type="button" onClick={loadPorts} disabled={portsLoading} className="inline-flex items-center gap-1 text-[11px] font-semibold text-primary hover:underline disabled:opacity-50">
                  <RefreshCw className={`h-3 w-3 ${portsLoading ? "animate-spin" : ""}`} /> Refresh ports
                </button>
              </div>
              <select id="hw-com" className={inputCls} value={usbPath} disabled={locked} onChange={(e) => setUsbPath(e.target.value)}>
                <option value="">{portsLoading ? "Scanning…" : ports.length ? "Select a COM port" : "No COM ports detected"}</option>
                {usbPath && !portKnown && <option value={usbPath}>{usbPath} (saved, not detected)</option>}
                {ports.map((p) => (
                  <option key={p.path} value={p.path}>
                    {p.path}{p.friendlyName || p.manufacturer ? ` — ${p.friendlyName || p.manufacturer}` : ""}
                  </option>
                ))}
              </select>
              <FieldMsg error={errors.usb || portsError || undefined} hint="Ports are listed by the computer running the backend, i.e. the one the ESP32 is plugged into." />
            </div>
          )}

          {mode === "WiFi" && (
            <div className="grid gap-4 sm:grid-cols-[2fr_1fr]">
              <div>
                <label htmlFor="hw-ip" className={labelCls}>ESP32 IP address</label>
                <input id="hw-ip" className={inputCls} value={wifiIp} disabled={locked} inputMode="decimal" placeholder="e.g. 192.168.1.50" onChange={(e) => setWifiIp(e.target.value)} />
                <FieldMsg error={errors.wifiIp} hint="Shown in the ESP32 serial monitor after it joins Wi-Fi." />
              </div>
              <div>
                <label htmlFor="hw-port" className={labelCls}>TCP port</label>
                <input id="hw-port" className={inputCls} value={wifiPort} disabled={locked} inputMode="numeric" onChange={(e) => setWifiPort(e.target.value)} />
                <FieldMsg error={errors.wifiPort} />
              </div>
            </div>
          )}

          {mode === "Bluetooth" && (
            <div>
              <label htmlFor="hw-ble" className={labelCls}>Bluetooth device name</label>
              <div className="flex gap-2">
                <input id="hw-ble" className={inputCls} value={bleName} disabled={locked} placeholder="Device name from the ESP32 firmware" onChange={(e) => setBleName(e.target.value)} />
                <button type="button" onClick={scanBle} disabled={scanning || locked || connectedOrConnecting} className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-border bg-card px-3 text-xs font-semibold hover:bg-secondary/40 disabled:opacity-50">
                  {scanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />} Scan
                </button>
              </div>
              <FieldMsg error={errors.ble} hint={connectedOrConnecting ? "Disconnect Bluetooth before scanning." : "Scanning takes about 5 seconds and needs Python + bleak on the backend computer."} />
              {bleDevices.length > 0 && (
                <ul className="mt-2 divide-y rounded-xl border border-border bg-card/60 text-sm">
                  {bleDevices.map((d) => (
                    <li key={d.address}>
                      <button type="button" onClick={() => d.name && setBleName(d.name)} disabled={!d.name} className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-secondary/40 disabled:opacity-60">
                        <span className="truncate">{d.name || "(unnamed)"} <span className="font-mono text-[10px] text-muted-foreground">{d.address}</span></span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {d.matchesService && <span className="mr-2 rounded-full bg-primary/10 px-2 py-0.5 font-semibold text-primary">Varmam</span>}
                          {d.rssi != null ? `${d.rssi} dBm` : ""}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <div className="mt-6 flex flex-wrap gap-3">
          <button type="button" onClick={connect} disabled={locked || backendOffline} className="inline-flex items-center gap-2 rounded-xl gradient-primary px-4 py-2.5 text-xs font-bold text-primary-foreground shadow-glow hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">
            {busy === "connect" ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlugZap className="h-4 w-4" />} Save &amp; Connect
          </button>
          <button type="button" onClick={disconnect} disabled={locked || backendOffline || !(isSelectedLive && connectedOrConnecting)} className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-2.5 text-xs font-bold text-foreground hover:bg-secondary/40 disabled:cursor-not-allowed disabled:opacity-50">
            {busy === "disconnect" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Unplug className="h-4 w-4" />} Disconnect
          </button>
        </div>
      </section>

      {/* Thresholds */}
      <section className="glass-card rounded-3xl p-6">
        <div className="mb-4 border-b pb-3">
          <h3 className="font-display text-base font-semibold text-foreground">Pressure Sensor Thresholds</h3>
          <p className="text-xs text-muted-foreground">Force band treated as correct Varmam pressure. Applies immediately, no reconnect needed.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="hw-low" className={labelCls}>Minimum force (N)</label>
            <input id="hw-low" className={inputCls} value={low} disabled={busy !== null} inputMode="decimal" onChange={(e) => setLow(e.target.value)} />
            <FieldMsg error={errors.low} />
          </div>
          <div>
            <label htmlFor="hw-high" className={labelCls}>Maximum force (N)</label>
            <input id="hw-high" className={inputCls} value={high} disabled={busy !== null} inputMode="decimal" onChange={(e) => setHigh(e.target.value)} />
            <FieldMsg error={errors.high} />
          </div>
        </div>
        <div className="mt-5">
          <button type="button" onClick={saveThresholds} disabled={busy !== null || backendOffline} className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-2.5 text-xs font-bold text-foreground hover:bg-secondary/40 disabled:cursor-not-allowed disabled:opacity-50">
            {busy === "thresholds" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save thresholds
          </button>
        </div>
      </section>
    </div>
  );
}

function StatusItem({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="rounded-2xl border border-border/70 bg-secondary/40 p-3">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={`mt-0.5 truncate text-sm font-semibold text-foreground ${mono ? "font-mono" : "font-display"}`}>{value}</div>
    </div>
  );
}

function FieldMsg({ error, hint }: { error?: string; hint?: string }) {
  if (error) return <span className="mt-1 block text-xs text-destructive" role="alert">{error}</span>;
  if (hint) return <span className="mt-1 block text-xs text-muted-foreground">{hint}</span>;
  return null;
}
