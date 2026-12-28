"use client";

import { useEffect, useId, useRef, useState } from "react";
import { appendApiToken } from "@/lib/api-client";
import type { FmRds } from "@/lib/fm-rds";
import type { FmSessionSnapshot, RadioSessionSnapshot } from "@/lib/radio-session";

type RdsSnapshot = FmSessionSnapshot & { rds?: FmRds | null };
type Reading = { target: string; searching: boolean; rds: FmRds | null };
const MAX_AGE_MS = 6_000;

function liveTarget(session: FmSessionSnapshot) {
  const station = session.activeStation;
  if (!station || !session.streamId || session.state !== "active" || session.pendingStation || session.seeking) return null;
  const freqHz = Math.round(station.freqMhz * 1e6);
  return { key: `${session.streamId}:${freqHz}`, freqHz };
}

// The receiver's shared snapshot can survive an SSE error via HTTP polling.
// Listen to the same read-only session feed here so RDS can fail closed on
// transport loss, without opening another audio stream or changing the receiver.
function useLiveRds(id: string) {
  const [reading, setReading] = useState<Reading | null>(null);
  useEffect(() => {
    const source = new EventSource(appendApiToken(`/api/radio/sessions/${encodeURIComponent(id)}/events`));
    let lastSnapshot = -Infinity;
    let lastSample = -Infinity;
    let disconnectedAt = -Infinity;
    let target: string | null = null;
    let searchUntil = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function clear() {
      clearTimeout(timer);
      setReading(null);
      target = null;
    }

    function accept(snapshot: RadioSessionSnapshot) {
      if (snapshot.id !== id || snapshot.kind !== "fm") return;
      const timestamp = Date.parse(snapshot.updatedAt);
      if (!Number.isFinite(timestamp) || timestamp < lastSnapshot) return;
      lastSnapshot = timestamp;
      const live = liveTarget(snapshot);
      if (!live) { clear(); return; }
      const now = performance.now();
      if (target !== live.key) {
        target = live.key;
        searchUntil = now + MAX_AGE_MS;
      }
      clearTimeout(timer);
      const rds = (snapshot as RdsSnapshot).rds;
      // Both timestamps use the server clock. Expire this reading locally if
      // the feed stalls, without treating a replay position as a timestamp.
      const sample = rds ? Date.parse(rds.updatedAt) : NaN;
      const age = Math.max(0, timestamp - sample);
      if (rds && rds.freqHz === live.freqHz && age < MAX_AGE_MS && sample > disconnectedAt) {
        lastSample = sample;
        searchUntil = now;
        setReading({ target, searching: false, rds });
        timer = setTimeout(() => setReading({ target: live.key, searching: false, rds: null }), MAX_AGE_MS - age);
      } else {
        const searching = rds === null && now < searchUntil;
        setReading({ target, searching, rds: null });
        if (searching) timer = setTimeout(() => setReading({ target: live.key, searching: false, rds: null }), searchUntil - now);
      }
    }

    source.addEventListener("snapshot", (event) => accept(JSON.parse(event.data)));
    source.addEventListener("session-error", (event) => accept(JSON.parse(event.data).snapshot));
    source.onerror = () => {
      // A reconnect may immediately resend the last snapshot: wait for a
      // sample captured after the last delivered one, not just a new frame.
      disconnectedAt = Math.max(disconnectedAt, lastSample);
      clear();
    };
    return () => { source.close(); clearTimeout(timer); };
  }, [id]);
  return reading;
}

function RdsDetails({ rds }: { rds: FmRds }) {
  const heading = useId();
  const identity = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const fields: [string, string | null][] = [
    ["PI · Programme ID", rds.pi],
    ["PS · Service name", rds.ps?.trim() || null],
    ["PTY · Programme type", `${rds.ptyLabel} (${rds.pty})`],
    ["RadioText", rds.radioText?.trim() || null],
    ["Artist", rds.artist?.trim() || null],
    ["Title", rds.title?.trim() || null],
  ];
  return <>
    <button type="button" className="fm-rds-trigger" aria-label="Live RDS details" aria-haspopup="dialog"
      aria-describedby={identity} onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        dialog.current?.showModal();
      }}>
      <span className="fm-rds-mark">RDS</span>
      <b id={identity}>{rds.ps?.trim() || rds.pi}</b>
      <svg aria-hidden="true" viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m4 2 4 4-4 4" /></svg>
    </button>
    <dialog ref={dialog} className="fm-rds-dialog" aria-labelledby={heading}>
      <header className="fm-rds-dialog-header">
        <div>
          <h2 id={heading}>Live RDS</h2>
          <p>{rds.freqHz / 1e6} MHz · Live broadcast, not replay</p>
        </div>
        <button type="button" autoFocus aria-label="Close live RDS details" onClick={() => dialog.current?.close()}>×</button>
      </header>
      <dl>
        {fields.map(([label, value]) => value && <div key={label}>
          <dt>{label}</dt><dd>{value}</dd>
        </div>)}
        {rds.alternativeFrequenciesHz.length > 0 && <div>
          <dt>AF · Alternative frequencies</dt>
          <dd className="fm-rds-frequencies">
            {rds.alternativeFrequenciesHz.map((hz) => <span key={hz}>{hz / 1e6} MHz</span>)}
          </dd>
        </div>}
      </dl>
    </dialog>
  </>;
}

export function FmRdsReadout({ session, suspended }: { session: FmSessionSnapshot; suspended: boolean }) {
  const reading = useLiveRds(session.id);
  const target = liveTarget(session);
  if (!target || suspended) return null;
  const current = reading?.target === target.key ? reading : null;
  return <div className="fm-rds-readout">
    <span role="status" aria-label="Live RDS status" className={current?.rds ? "sr-only" : "fm-rds-status"}>
      {current?.rds ? "RDS · Decoded" : current?.searching ? "RDS · Searching" : "No RDS"}
    </span>
    {current?.rds && <RdsDetails key={`${target.key}:${current.rds.pi}`} rds={current.rds} />}
  </div>;
}
