"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { DIAL_RADIUS, FM_HIGH, FM_LOW, dialHz, dialMarks, dialMove, dialText } from "@/lib/fm-tuner";
import type { FmSessionSnapshot } from "@/lib/radio-session";
import type { FmStation } from "@/lib/types";
import { FmRdsReadout } from "./fm-rds";
import "./fm-dial.css";

type DialProps = {
  session: FmSessionSnapshot | null;
  selected: FmStation | null;
  catalog: FmStation[];
  favorites: number[];
  changingStation?: boolean;
  onTune: (hz: number) => Promise<void>;
  onSeek: (direction: 1 | -1 | 0) => Promise<void>;
  error: string;
};

function Arrow({ up, seek }: { up: boolean; seek?: boolean }) {
  return <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
    <g transform={up ? undefined : "translate(18 0) scale(-1 1)"}>
      <path d={seek ? "M3 4l5 5-5 5 M10 4l5 5-5 5" : "M6 3l6 6-6 6"} />
    </g>
  </svg>;
}

const percent = (delta: number) => `${50 + (delta / DIAL_RADIUS) * 50}%`;

export function FmDial({ session, selected, catalog, favorites, changingStation, onTune, onSeek, error }: DialProps) {
  const active = session?.activeStation;
  const pending = session?.pendingStation;
  const searching = !!session?.seeking;
  const [step, setStep] = useState(100_000);
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [sending, setSending] = useState(false);
  const [startingSeek, setStartingSeek] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  const drag = useRef<{ id: number; x: number; start: number; width: number } | null>(null);
  const busy = sending || (!!pending && session?.state !== "error");
  const locked = busy || searching || !!session?.scan;
  const hz = Math.round(((session?.state !== "error" && pending || active || selected)?.freqMhz ?? 87.5) * 1e6);
  const center = preview ?? hz;
  const marks = useMemo(() => dialMarks(center, catalog, favorites), [catalog, center, favorites]);
  const scale = useRef<HTMLDivElement>(null);
  const ticks = Array.from({ length: 41 }, (_, i) => Math.round(center / 50_000) * 50_000 + (i - 20) * 50_000);
  const changed = useRef(false);

  async function submit(target: number | null) {
    if (locked) return;
    if (target === null) { setInvalid(true); return; }
    setInvalid(false);
    setDraft(null);
    setSending(true);
    try { await onTune(target); } finally { setSending(false); }
  }

  const tuneWheel = useEffectEvent((target: number) => submit(target));

  async function seek(direction: 1 | -1) {
    setStartingSeek(true);
    try { await onSeek(direction); } finally { setStartingSeek(false); }
  }

  // Aggregate a burst of wheel events and tune once. Ignore scrolling the
  // surrounding station list and never claim browser zoom gestures.
  useEffect(() => {
    const node = scale.current!;
    let target = hz;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function wheel(event: WheelEvent) {
      if (locked || event.ctrlKey || event.metaKey || !event.deltaY || drag.current) return;
      event.preventDefault();
      target = dialMove(target, step, -Math.sign(event.deltaY));
      setPreview(target);
      setDraft(null);
      clearTimeout(timer);
      timer = setTimeout(() => {
        setPreview(null);
        if (target !== hz) void tuneWheel(target);
      }, 180);
    }
    node.addEventListener("wheel", wheel, { passive: false });
    return () => { node.removeEventListener("wheel", wheel); clearTimeout(timer); };
  }, [hz, locked, step]);

  const tuningAllowed = !!session && session.state === "active" && !locked;
  const message = invalid ? "Enter 64 to 108 MHz." : error || session?.seekMessage;
  const readout = draft ?? dialText(center);
  const station = active ?? selected;
  return (
    <section className="fm-dial" aria-label="FM tuner">
      <div className="fm-dial-heading">
        <span>FM Broadcast</span>
        <strong>{searching ? "Searching…" : pending && session?.state !== "error" ? "Tuning…" : station?.name}</strong>
        {session && <FmRdsReadout key={session.id} session={session}
          suspended={locked || startingSeek || !!changingStation || preview !== null} />}
        <select aria-label="FM tuning step" disabled={locked} value={step} onChange={(e) => setStep(+e.target.value)}>
          {[50, 100, 200].map((n) => <option value={n * 1000} key={n}>{n} kHz</option>)}
        </select>
      </div>
      <form className="fm-dial-controls" onSubmit={(e) => { e.preventDefault(); void submit(dialHz(readout)); }}>
        <button type="button" title="Seek lower signal" aria-label="Seek lower signal" disabled={!tuningAllowed} onClick={() => void seek(-1)}><Arrow up={false} seek /></button>
        <button type="button" title="Step down" aria-label="Step down" disabled={locked || hz <= FM_LOW} onClick={() => void submit(dialMove(hz, step, -1))}><Arrow up={false} /></button>
        <div className="fm-readout">
          <input aria-label="Dial frequency in MHz" autoComplete="off" inputMode="decimal" maxLength={10} value={readout} disabled={locked}
            onChange={(e) => { setInvalid(false); setDraft(e.target.value); }} onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === "Escape") { setInvalid(false); setDraft(null); }
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault(); void submit(dialMove(dialHz(readout) ?? hz, step, e.key === "ArrowUp" ? 1 : -1));
              }
            }} />
          <span>MHz</span>
        </div>
        <button type="button" title="Step up" aria-label="Step up" disabled={locked || hz >= FM_HIGH} onClick={() => void submit(dialMove(hz, step, 1))}><Arrow up /></button>
        <button type="button" title="Seek higher signal" aria-label="Seek higher signal" disabled={!tuningAllowed} onClick={() => void seek(1)}><Arrow up seek /></button>
        {searching ? <button className="fm-tune" type="button" aria-label="Cancel seek" onClick={() => void onSeek(0)}>Stop</button>
          : <button className="fm-tune" type="submit" disabled={locked} aria-label="Tune dial">Tune</button>}
      </form>
      <div role="slider" tabIndex={0} aria-label="FM dial" aria-valuemin={64} aria-valuemax={108} aria-valuenow={center / 1e6}
        aria-valuetext={`${dialText(center)} MHz`} aria-disabled={locked} className="fm-scale" ref={scale}
        onKeyDown={(e) => {
          const direction = ({ ArrowLeft: -1, ArrowRight: 1, ArrowDown: -1, ArrowUp: 1, PageUp: 5, PageDown: -5 })[e.key];
          if (direction || e.key === "Home" || e.key === "End") {
            e.preventDefault(); void submit(direction ? dialMove(hz, step, direction) : e.key === "Home" ? FM_LOW : FM_HIGH);
          }
        }}
        onPointerDown={(e) => {
          if (locked || e.button !== 0 || !e.isPrimary) return;
          changed.current = false;
          drag.current = { id: e.pointerId, x: e.clientX, start: hz, width: e.currentTarget.clientWidth };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d || d.id !== e.pointerId || Math.abs(d.x - e.clientX) < 3 && !changed.current) return;
          changed.current = true;
          setDraft(null);
          setPreview(dialMove(d.start, step, (d.x - e.clientX) / d.width * DIAL_RADIUS * 2 / step));
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          if (!d || d.id !== e.pointerId) return;
          drag.current = null;
          setPreview(null);
          if (hz !== d.start) return;
          const pixels = changed.current ? d.x - e.clientX : e.clientX - e.currentTarget.getBoundingClientRect().left - d.width / 2;
          void submit(dialMove(d.start, step, pixels / d.width * DIAL_RADIUS * 2 / step));
        }}
        onLostPointerCapture={() => { drag.current = null; setPreview(null); }}>
        {ticks.filter((f) => f >= FM_LOW && f <= FM_HIGH).map((f) =>
          <i key={f} style={{ left: percent(f - center) }} data-major={f % 500_000 === 0} data-medium={f % 100_000 === 0}>
            {f % 500_000 === 0 && Math.abs(center - f) < 910_000 && <span>{(f / 1e6).toFixed(1)}</span>}
          </i>)}
        {marks.map((m) => <b key={m.hz} data-favorite={m.favorite} style={{ left: percent(m.hz - center) }} />)}
        <em />
      </div>
      {message && <div role="status" className="fm-dial-note">{message}</div>}
    </section>
  );
}
