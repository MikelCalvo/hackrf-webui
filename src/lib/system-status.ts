import type { RadioSessionModule, RadioSessionState } from "@/lib/radio-session";
import type { AdsbRuntimeState, AisRuntimeState, HardwareState, UsbLinkStatus } from "@/lib/types";

export type HostMetrics = {
  cpuPercent: number | null;
  totalBytes: number | null;
  availableBytes: number | null;
  temperatureC: number | null;
  uptimeSeconds: number | null;
  mainsOnline: boolean | null;
  battery: { percent: number | null; state: "charging" | "discharging" | "full" | "idle" | "unknown" } | null;
};

export type ReceiverActivity = {
  module: RadioSessionModule;
  state: RadioSessionState;
  startedAt: string;
  freqHz: number | null;
  lna: number | null;
  vga: number | null;
  audioGain: number | null;
  snrDb: number | null;
  levelDbfs: number | null;
  clipRate: number | null; // 0..1
  rds: "idle" | "listening" | "decoded" | "paused";
  scanning: boolean;
  recording: boolean;
};

export type StatusEvent = {
  atMs: number;
  module: RadioSessionModule | "usb" | "receiver" | "host" | "storage";
  severity: "info" | "warning" | "error";
  title: string;
  advice: string | null;
};

// Deliberately excludes identifiers, labels, coordinates, free text and file paths.
export type SystemStatus = {
  sampledAt: number; // Unix milliseconds
  version: string;
  node: string;
  platform: string;
  arch: string;
  release: string;
  cpus: number;
  host: HostMetrics;
  simulator: boolean;
  replay: boolean;
  hardware: { state: HardwareState; product: string; hardware: string; firmware: string; usbLink: UsbLinkStatus | null };
  sessions: ReceiverActivity[];
  clients: number; // open receiver event subscriptions, not unique people
  ais: AisRuntimeState;
  adsb: AdsbRuntimeState;
  alerts: StatusEvent[];
  events: StatusEvent[]; // newest first
  historyAvailable: boolean;
};
