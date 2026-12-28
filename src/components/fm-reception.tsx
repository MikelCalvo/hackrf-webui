"use client";

import { useEffect, useState } from "react";
import { estimateFmQuality, validGainProfile, type FmQuality, type GainProfile } from "@/lib/reception-quality";
import type { AudioControls } from "@/lib/radio";
import type { FmSessionSnapshot } from "@/lib/radio-session";

const PROFILE_KEY = "hackrf-webui.fm-gains.v1";
function readProfiles(): GainProfile[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter(validGainProfile).slice(0, 20) : [];
  } catch { return []; }
}

// Snapshot age uses server time. A local watchdog expires the last reading
// even if no more SSE messages arrive or the browser clock differs.
export function useFmQuality(session: FmSessionSnapshot | null) {
  const [expired, setExpired] = useState<string>();
  const stamp = session?.updatedAt;
  useEffect(() => {
    if (!stamp) return;
    const timer = setTimeout(() => setExpired(stamp), 1500);
    return () => clearTimeout(timer);
  }, [stamp]);
  if (!session?.activeStation || session.state !== "active" || session.pendingStation || session.seeking || expired === stamp) return null;
  return estimateFmQuality(session.spectrum, session.telemetry, Math.round(session.activeStation.freqMhz * 1e6), Date.parse(session.updatedAt));
}

const db = (value: number | null, unit: string) => value === null ? "—" : `${value.toFixed(1)} ${unit}`;
export function FmMeter({ quality: q, simulated }: { quality: FmQuality | null; simulated: boolean }) {
  if (!q) return null;
  return <div className="fm-meter" role="group" aria-label="Live FM quality">
    {simulated && <span>SIM</span>}
    <span title="Filtered complex RMS relative to 128 ADC counts">RF <b>{db(q.levelDbfs, "dBFS")}</b></span>
    <span title="Median background bin relative to the strongest bin of this frame">Floor <b>{db(q.noiseDb, "dB rel")}</b></span>
    <span title="Approximate in-channel signal to background power ratio">Est. SNR <b>{db(q.snrDb, "dB")}</b></span>
    <span title="Share of raw I/Q pairs reaching either ADC rail"><b data-warning={!!q.clipRate}>
      {q.clipRate === null ? "Clipping n/a" : q.clipRate === 0 ? "No rail hits" : `Clipping ${(q.clipRate * 100).toPrecision(2)}% · lower gain`}
    </b></span>
  </div>;
}

type GainProps = {
  session: FmSessionSnapshot | null;
  quality: FmQuality | null;
  draft: AudioControls;
  onChange: (value: AudioControls) => void;
  onApply: () => Promise<FmSessionSnapshot>;
};

export function FmGains({ session, quality, draft, onChange, onApply }: GainProps) {
  const [profiles, setProfiles] = useState<GainProfile[]>(readProfiles);
  const [name, setName] = useState("");
  const [warning, setWarning] = useState("");
  const [applying, setApplying] = useState(false);
  const [baseline, setBaseline] = useState<{ stream: string | null; freq: number; level: number; gain: AudioControls }>();
  const active = session?.activeStation;
  const live = session?.controls;
  const changed = live && (draft.lna !== live.lna || draft.vga !== live.vga || draft.audioGain !== live.audioGain);
  const canApply = session?.state === "active" && !session.seeking && !session.pendingStation && changed && !applying;
  function store(next: GainProfile[]) {
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify(next));
      setProfiles(next);
      setName("");
      setWarning("");
    } catch { setWarning("Browser storage unavailable. Profile not saved."); }
  }
  async function apply() {
    if (!canApply || !active || !live) return;
    setApplying(true);
    setWarning("");
    setBaseline(undefined);
    try {
      const next = await onApply();
      if (quality?.levelDbfs != null && next.streamId !== session.streamId && next.activeStation?.freqMhz === active.freqMhz) {
        setBaseline({ stream: next.streamId, freq: active.freqMhz, level: quality.levelDbfs, gain: live });
      }
    } catch (e) { setWarning(e instanceof Error ? e.message : "Could not apply gains."); }
    finally { setApplying(false); }
  }
  return <div className="fm-gains">
    {live && active && <>
      <span>Live · {active.freqMhz} MHz · LNA {live.lna} / VGA {live.vga} dB</span>
      <button className="fm-apply" type="button" disabled={!canApply} onClick={() => void apply()}>Apply to live FM</button>
      {changed && <span>Applying restarts the FM stream and clears replay.</span>}
      {baseline && baseline.stream === session.streamId && baseline.freq === active.freqMhz && quality?.levelDbfs != null &&
        <div role="group" aria-label="Gain comparison">
          LNA / VGA {baseline.gain.lna} / {baseline.gain.vga} → {live.lna} / {live.vga} dB<br />
          RF {db(baseline.level, "dBFS")} → {db(quality.levelDbfs, "dBFS")}
        </div>}
    </>}
    <form className="flex gap-2" onSubmit={(e) => {
      e.preventDefault();
      const profile = { ...draft, name: name.trim() };
      if (!validGainProfile(profile)) return setWarning("Check the profile name and gain values.");
      const others = profiles.filter((p) => p.name !== profile.name);
      if (others.length >= 20) return setWarning("Remove a profile first (limit 20).");
      store([profile, ...others]);
    }}>
      <input placeholder="Profile name" aria-label="Profile name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
      <button disabled={!name.trim()}>Save profile</button>
    </form>
    {profiles.map((p) => <div key={p.name} className="flex gap-1">
      <button type="button" className="min-w-0 flex-1 break-all" aria-label={`Load ${p.name}`}
        onClick={() => onChange({ lna: p.lna, vga: p.vga, audioGain: p.audioGain })}>{p.name} · {p.lna}/{p.vga}</button>
      <button type="button" aria-label={`Remove ${p.name}`} onClick={() => store(profiles.filter((other) => other !== p))}>×</button>
    </div>)}
    {warning && <span role="alert" className="text-amber-200">{warning}</span>}
    <details><summary>Gain &amp; signal guide</summary>
      <p>LNA amplifies the input first. VGA adds gain later. If rail hits persist, reduce gain. A higher RF level alone does not mean clearer sound.</p>
      <p>RF uses digital full scale, not calibrated dBm. The floor is relative to each spectrum peak. Estimated SNR needs a distinguishable signal and a clear background.</p>
      <p>Squelch on voice scanners sets the activity threshold. Raise it to ignore noise; too high can hide weak calls. FM playback stays continuous.</p>
    </details>
  </div>;
}
