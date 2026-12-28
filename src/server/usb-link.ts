import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { UsbLinkState } from "@/lib/types";

const SYSFS_USB = "/sys/bus/usb/devices";
const USB_DEVICE_NAME = /^\d+-\d+(?:\.\d+)*$/;

export type UsbLinkObservation = {
  link: { state: UsbLinkState; speedMbps: number | null };
  // Private cache generation only — never put this in a response or history.
  identity: string | null;
};

type UsbSysfsReader = { list: (root: string) => string[]; read: (file: string) => string };
const sysfs: UsbSysfsReader = { list: (root) => readdirSync(root), read: (file) => readFileSync(file, "utf8") };

export function classifyUsbLink(speedMbps: number | null): UsbLinkState {
  if (speedMbps === 480) return "high-speed";
  if (speedMbps === 12 || speedMbps === 1.5) return "degraded";
  return "unknown";
}

export function getSimulatedUsbFixture(): string | undefined {
  const root = process.env.HACKRF_WEBUI_USB_SIM_SYSFS?.trim();
  // Without an opt-in fixture directory, simulation has no USB bus or speed.
  return root && existsSync(root) ? root : undefined;
}

export function readUsbLink(root = SYSFS_USB, io: UsbSysfsReader = sysfs): UsbLinkObservation {
  const unknown: UsbLinkObservation = { link: { state: "unknown", speedMbps: null }, identity: null };
  const read = (device: string, field: string) => io.read(path.join(/*turbopackIgnore: true*/ root, device, field)).trim();
  // Include other boards supported by libhackrf in ambiguity detection, but do
  // not classify them as a HackRF One or let the test open one by default.
  const candidates = () => io.list(root).filter((name) => {
    if (!USB_DEVICE_NAME.test(name) || read(name, "idVendor") !== "1d50") return false;
    return ["6089", "604b", "cc15"].includes(read(name, "idProduct"));
  });
  try {
    const devices = candidates();
    if (devices.length === 0) return { link: { state: "disconnected", speedMbps: null }, identity: null };
    if (devices.length !== 1) return unknown;
    const [device] = devices;
    if (read(device, "idProduct") !== "6089") return unknown;
    const devnum = read(device, "devnum");
    if (!/^[1-9]\d{0,2}$/.test(devnum)) return unknown;
    let rawSpeed = "";
    try { rawSpeed = read(device, "speed"); } catch { /* a present device can have an unreadable speed */ }
    const current = candidates();
    if (current.length !== 1 || current[0] !== device || read(device, "idProduct") !== "6089"
      || read(device, "devnum") !== devnum) return unknown;
    const speed = /^(1\.5|12|480)$/.test(rawSpeed) ? Number(rawSpeed) : null;
    return { link: { state: classifyUsbLink(speed), speedMbps: speed }, identity: `${device}/${devnum}` };
  } catch {
    // Missing sysfs, permission errors, or a hotplug race are not proof of absence.
    return unknown;
  }
}
