import sys
import asyncio
import logging
from bleak import BleakScanner, BleakClient

# ======================================================
# BLE UUIDs (Must match ESP32 firmware)
# ======================================================

SERVICE_UUID = "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
CHARACTERISTIC_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8"

logging.basicConfig(level=logging.ERROR)

client = None


async def write_command(payload: bytes):
    """Write a command to the ESP32. Prefer write-without-response (it is not dropped while
    notifications are streaming on Windows); fall back to write-with-response for firmware
    that only exposes the plain WRITE property."""
    try:
        await client.write_gatt_char(CHARACTERISTIC_UUID, payload, response=False)
    except Exception:
        await client.write_gatt_char(CHARACTERISTIC_UUID, payload, response=True)


# ======================================================
# Scan mode:  python ble_client.py --scan
# Prints one JSON line per device, then SCAN_DONE
# ======================================================

async def scan_only():
    import json
    try:
        devices = await BleakScanner.discover(timeout=5.0, return_adv=True)
        for addr, (d, adv) in devices.items():
            name = d.name or adv.local_name
            uuids = [u.lower() for u in (adv.service_uuids or [])]
            print(json.dumps({
                "address": addr,
                "name": name,
                "rssi": getattr(adv, "rssi", None),
                "matchesService": SERVICE_UUID.lower() in uuids,
            }), flush=True)
    except Exception as e:
        print(f"ERROR:Scan failed - {e}", flush=True)
    print("SCAN_DONE", flush=True)


# ======================================================
# Listen for commands from Node.js
# ======================================================

async def command_listener():

    global client

    while True:

        command = await asyncio.to_thread(sys.stdin.readline)

        if not command:
            continue

        command = command.strip().upper()

        if client is None:
            continue

        if not client.is_connected:
            continue

        try:

            if command == "START":

                await write_command(b"START")

                print("START_SENT", flush=True)

            elif command == "STOP":

                await write_command(b"STOP")

                print("STOP_SENT", flush=True)

        except Exception as e:

            print(f"ERROR:{e}", flush=True)


# ======================================================
# Main
# ======================================================

async def main():

    global client

    target_name = (
        sys.argv[1]
        if len(sys.argv) > 1
        else "Varmam_Therapy_BLE"
    )

    print("SCANNING", flush=True)

    device = None

    try:

        devices_dict = await BleakScanner.discover(timeout=5.0, return_adv=True)
        
        print(f"[BLE Scan Debug] Scanned {len(devices_dict)} devices:", file=sys.stderr, flush=True)
        for addr, (d, adv) in devices_dict.items():
            print(f"  - Address: {addr} | Name: {d.name} | LocalName: {adv.local_name} | UUIDs: {adv.service_uuids}", file=sys.stderr, flush=True)
            
            name_match = False
            if d.name and target_name.lower() in d.name.lower():
                name_match = True
            elif adv.local_name and target_name.lower() in adv.local_name.lower():
                name_match = True
                
            uuid_match = False
            if adv.service_uuids:
                uuids = [u.lower() for u in adv.service_uuids]
                if SERVICE_UUID.lower() in uuids:
                    uuid_match = True
                    
            if name_match or uuid_match:
                device = d

    except Exception as e:

        print(f"ERROR:Scan failed - {e}", flush=True)
        return

    if device is None:

        print("NOT_FOUND", flush=True)
        return

    print("CONNECTING", flush=True)

    try:

        client = BleakClient(device.address)

        await client.connect()

        if not client.is_connected:

            print("DISCONNECTED", flush=True)
            return

        print("CONNECTED", flush=True)

        def notification_handler(sender, data):

            try:

                text = data.decode("utf-8").strip()

                print(f"DATA:{text}", flush=True)

            except:

                pass

        await client.start_notify(
            CHARACTERISTIC_UUID,
            notification_handler
        )

        asyncio.create_task(command_listener())

        while client.is_connected:

            await asyncio.sleep(1)

        print("DISCONNECTED", flush=True)

    except Exception as e:

        print(f"ERROR:Connection failed - {e}", flush=True)


if __name__ == "__main__":

    try:

        if len(sys.argv) > 1 and sys.argv[1] == "--scan":
            asyncio.run(scan_only())
        else:
            asyncio.run(main())

    except KeyboardInterrupt:

        pass