import type { ObservedUsbLink } from "@/lib/types";

export const USB_TEST_INSUFFICIENT_BANDWIDTH = "Insufficient USB bandwidth for the RX throughput test. Reconnect at High-Speed and try again.";

const labels: Record<ObservedUsbLink["state"], string> = {
  "high-speed": "High-speed", degraded: "Degraded", disconnected: "Disconnected", unknown: "Unknown",
};

export function usbLinkStateLabel(state: ObservedUsbLink["state"]): string { return labels[state]; }

export function usbLinkLabel(link: ObservedUsbLink): string {
  return `${usbLinkStateLabel(link.state)}${link.speedMbps === null ? "" : ` · ${link.speedMbps} Mb/s`}`;
}

export function usbSourceLabel(source: ObservedUsbLink["source"]): string {
  return source === "simulator" ? "Simulator" : "USB";
}
