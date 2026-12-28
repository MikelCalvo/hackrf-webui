"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void> };
type OutputDevices = MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> };

export function useReceiverSink(audio: RefObject<HTMLAudioElement | null>, context: AudioContext | null, playerKey: string) {
  const [device, setDevice] = useState<MediaDeviceInfo | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const [supported, setSupported] = useState(false);
  const [picker, setPicker] = useState(false);
  const target = useRef<HTMLAudioElement | SinkContext | null>(null);
  const applied = useRef<{ target: object; id: string } | null>(null);
  const desired = useRef<MediaDeviceInfo | null>(null);
  const refresh = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices?.enumerateDevices?.();
      setOutputs((devices ?? []).filter((item) => item.kind === "audiooutput" && item.deviceId && item.deviceId !== "default"));
    } catch { setOutputs([]); }
  }, []);
  useEffect(() => {
    void refresh();
    navigator.mediaDevices?.addEventListener?.("devicechange", refresh);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", refresh);
  }, [refresh]);
  useEffect(() => {
    const active: SinkContext | HTMLAudioElement | null = context ?? audio.current;
    target.current = active;
    setSupported(typeof active?.setSinkId === "function");
    setPicker(typeof (navigator.mediaDevices as OutputDevices | undefined)?.selectAudioOutput === "function");
    const id = desired.current?.deviceId;
    if (!active?.setSinkId || !id || (applied.current?.target === active && applied.current.id === id)) return;
    let live = true;
    void active.setSinkId(id).then(() => {
      if (live) { applied.current = { target: active, id }; setError(""); }
    }, () => { if (live) setError("Could not switch audio output. Using the system default."); });
    return () => { live = false; };
  }, [audio, context, playerKey]);

  const choose = async (choice: MediaDeviceInfo | null | "picker") => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const selected = choice === "picker" ? await (navigator.mediaDevices as OutputDevices).selectAudioOutput!() : choice;
      const id = selected?.deviceId ?? "";
      let active = target.current;
      if (!active?.setSinkId) throw new DOMException("Output switching is unavailable", "NotSupportedError");
      await active.setSinkId(id);
      // A retune can replace the playback graph while the device dialog is open.
      if (target.current !== active) {
        active = target.current;
        if (!active?.setSinkId) throw new DOMException("Output switching is unavailable", "NotSupportedError");
        await active.setSinkId(id);
      }
      applied.current = { target: active, id };
      desired.current = selected;
      setDevice(selected);
      void refresh();
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === "AbortError")) setError("Could not switch audio output.");
    } finally { setBusy(false); }
  };
  const outputOptions = device && !outputs.some((item) => item.deviceId === device.deviceId) ? [...outputs, device] : outputs;
  return { device, error, busy, supported, picker, outputs: outputOptions, choose };
}
