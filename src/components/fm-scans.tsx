"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import { compareFmScans } from "@/lib/fm-comparison";
import { dialText, FM_HIGH } from "@/lib/fm-tuner";
import { stationFromTune } from "@/lib/station-library";
import type { FmHistory, FmObservation, FmScan, FmScanProgress, FmSite } from "@/lib/fm-survey";
import type { FmSessionSnapshot } from "@/lib/radio-session";
import type { FmStation } from "@/lib/types";
import { StationFavoriteButton } from "./station-library";
import "./fm-scans.css";

const EMPTY_HISTORY: FmHistory = { scans: [], stations: [], simulated: false };
const HISTORY_INTERVAL_MS = 6_000;

export function useFmHistory(enabled: boolean, site: FmSite, session: FmSessionSnapshot | null): {
  history: FmHistory;
  historyError: string;
} {
  const [stored, setStored] = useState<{ key: string; history: FmHistory; error: string }>();
  const key = site.key;
  const matching = session?.site?.key === key ? session : null;
  const sessionId = matching?.id;
  const scanId = matching?.scan?.id;
  const scanMessage = matching?.scanMessage;
  const listeningHz = matching?.state === "active" && matching.streamId && !matching.pendingStation && !matching.seeking
    && matching.activeStation ? Math.round(matching.activeStation.freqMhz * 1e6) : null;

  // Ordinary progress/RDS frames do not restart the effect. Each scope or
  // transition cancels its predecessor, including reads still decoding JSON.
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const response = await apiFetch(`/api/fm/history?site=${encodeURIComponent(key)}`, { cache: "no-store", signal });
        if (!response.ok) throw new Error("History request failed");
        const history = (await response.json()) as FmHistory;
        if (!history || !Array.isArray(history.scans) || !Array.isArray(history.stations) || typeof history.simulated !== "boolean") {
          throw new Error("Invalid history response");
        }
        if (!signal.aborted) setStored({ key, history, error: "" });
      } catch {
        if (!signal.aborted) setStored((previous) => ({ key,
          history: previous?.key === key ? previous.history : EMPTY_HISTORY,
          error: "FM history unavailable. Previously loaded results may be out of date.",
        }));
      } finally {
        if (!signal.aborted && (listeningHz !== null || scanId)) timer = setTimeout(read, HISTORY_INTERVAL_MS);
      }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled, key, sessionId, listeningHz, scanId, scanMessage]);

  const current = enabled && stored?.key === key ? stored : null;
  return { history: current?.history ?? EMPTY_HISTORY, historyError: current?.error ?? "" };
}

const dateFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });
const frequency = (hz: number) => `${dialText(hz)} MHz`;
const timestamp = (at: number) => `${dateFormat.format(at)} UTC`;
const statusText = { complete: "Complete", cancelled: "Partial · Cancelled", failed: "Partial · Failed" };
const surveyLabel = (scan: FmScan) => `${timestamp(scan.endedAt)} · ${statusText[scan.status]}`;

function ScanIcon({ stop = false }: { stop?: boolean }) {
  return <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    {stop ? <rect x="4" y="4" width="8" height="8" rx="1" /> : <path d="M1 12.5h14M3 11V8m3 3V4m4 7V2m3 9V6" />}
  </svg>;
}

function scanStage(scan: FmScanProgress) {
  if (scan.stage === "restore") return `Restoring ${frequency(scan.originHz)}`;
  if (scan.cancelling) return "Cancelling survey";
  return scan.stage === "sweep" ? "Sweeping band" : "Verifying stations";
}

function ScanProgress({ scan }: { scan: FmScanProgress }) {
  const label = scanStage(scan);
  return <div className="fm-scan-progress">
    <p><strong>{label}</strong>{scan.stage !== "restore" && <> · {frequency(scan.freqHz)}</>}</p>
    <progress aria-label="Survey progress" aria-valuetext={`${label} · ${scan.index} of ${scan.total}`} max={Math.max(1, scan.total)} value={scan.index} />
    <p>{scan.index} / {scan.total} · {scan.found} confirmed</p>
  </div>;
}

const SCAN_LOW = 87_500_000;
const TICKS = [SCAN_LOW, 92_500_000, 97_500_000, 102_500_000, FM_HIGH];

function FrequencyPlot({ results }: { results: FmObservation[] }) {
  const known = results.flatMap(({ snrDb }) => snrDb === null ? [] : [snrDb]);
  const min = Math.min(0, ...known);
  const max = Math.max(10, ...known);
  const pct = (hz: number) => (hz - SCAN_LOW) * 100 / (FM_HIGH - SCAN_LOW);
  return <figure className="fm-scan-figure">
    <figcaption>Confirmed frequencies · SNR {min} to {max} dB</figcaption>
    <div role="img" aria-label="Survey frequency plot" className="fm-scan-plot">
      <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
        {TICKS.map((hz) => <line key={hz} className="fm-scan-grid-line" x1={pct(hz) * 10} x2={pct(hz) * 10} y1="0" y2="100" />)}
        {results.map(({ freqHz, snrDb }) => <line key={freqHz} className={snrDb == null ? "fm-scan-peak-unknown" : "fm-scan-peak"}
          x1={pct(freqHz) * 10} x2={pct(freqHz) * 10} y1={snrDb == null ? 92 : 94 - (snrDb - min) * 88 / (max - min)} y2="99" />)}
      </svg>
      <div className="fm-scan-axis" aria-hidden="true">{TICKS.map((hz) => <span key={hz} style={{ left: `${pct(hz)}%` }}>{hz / 1e6}</span>)}</div>
    </div>
    <p className="fm-scan-caption">MHz · Dashed marks: SNR unavailable. Data below.</p>
  </figure>;
}

function ScanResults({ scan, catalog, blocked, tune }: {
  scan: FmScan;
  catalog: Map<number, string[]>;
  blocked: boolean;
  tune: (freqHz: number) => void;
}) {
  if (!scan.results.length) return <p>No frequencies confirmed in this survey.</p>;
  const results = [...scan.results].sort((a, b) => a.freqHz - b.freqHz);
  return <>
    <FrequencyPlot results={results} />
    <ul className="fm-scan-results" role="list" aria-label="Confirmed results">
      {results.map(({ freqHz, snrDb, pi, ps, alternativeFrequenciesHz, at }) => {
        const names = catalog.get(freqHz);
        const dial = dialText(freqHz);
        const label = frequency(freqHz);
        return <li key={freqHz}>
          <div className="fm-scan-result-heading">
            <div className="fm-scan-frequency"><strong>{label}</strong><span>{snrDb == null ? "SNR unavailable" : `${snrDb} dB SNR`}</span></div>
            <div className="fm-scan-result-actions">
              <StationFavoriteButton station={stationFromTune({ kind: "fm", station: { id: `dial:${freqHz}`, name: `FM ${dial}`, freqMhz: freqHz / 1e6 } })} />
              <button type="button" className="fm-scan-button" disabled={blocked} aria-label={`Listen to ${label}`} onClick={() => tune(freqHz)}>Listen</button>
            </div>
          </div>
          <dl className="fm-scan-evidence">
            {names && <div><dt>Catalog candidates <span>(frequency match only)</span></dt><dd>{names.join(" · ")}</dd></div>}
            <div><dt>Observed PI</dt><dd>{pi ?? "Not decoded"}</dd></div>
            {pi && ps && <div><dt>Observed PS</dt><dd>{ps}</dd></div>}
            {pi && alternativeFrequenciesHz.length > 0 && <div><dt>Observed AF</dt><dd>{alternativeFrequenciesHz.map(frequency).join(" · ")}</dd></div>}
            <div><dt>Observed at</dt><dd><time dateTime={new Date(at).toISOString()}>{timestamp(at)}</time></dd></div>
          </dl>
        </li>;
      })}
    </ul>
  </>;
}

function SurveySelect({ label, surveys, value, onChange }: { label: string; surveys: FmScan[]; value: string; onChange: (id: string) => void }) {
  return <label className="fm-scan-select">
    <span>{label}</span>
    <select value={value} onChange={(event) => onChange(event.target.value)}>
      {surveys.map((saved) => <option value={saved.id} key={saved.id}>{surveyLabel(saved)}</option>)}
    </select>
  </label>;
}

function Delta({ db }: { db: number }) {
  const value = Number(Math.abs(db).toFixed(1));
  return <span>{value === 0 ? "0" : `${db > 0 ? "+" : "−"}${value}`} dB</span>;
}

function SampleCell({ sample }: { sample: FmObservation | null }) {
  return <td>{sample ? <>
    <span>{sample.snrDb == null ? "No SNR" : `${sample.snrDb} dB`}</span>
    <span>{sample.pi ?? "No PI"}</span>
  </> : "Not found"}</td>;
}

function ScanComparison({ complete }: { complete: FmScan[] }) {
  const [pair, setPair] = useState<{ before: string; after: string }>();
  const after = complete.find((scan) => scan.id === pair?.after) ?? complete[0];
  const before = complete.find((scan) => scan.id === pair?.before && scan !== after) ?? complete.find((scan) => scan !== after);
  if (!before || !after) return null;
  const rows = compareFmScans(before, after);
  return <>
    <div className="fm-scan-pair">
      <SurveySelect label="Baseline survey" surveys={complete} value={before.id}
        onChange={(id) => setPair({ before: id, after: id === after.id ? before.id : after.id })} />
      <SurveySelect label="Compared survey" surveys={complete} value={after.id}
        onChange={(id) => setPair({ before: id === before.id ? after.id : before.id, after: id })} />
    </div>
    {rows?.length ? <>
      <p className="fm-scan-caption">Missing means not confirmed in the compared survey. Δ is compared minus baseline.</p>
      <table className="fm-scan-table" aria-label="Survey comparison by frequency">
        <thead><tr><th scope="col">MHz</th><th scope="col">Baseline</th><th scope="col">Compared</th><th scope="col">Change</th></tr></thead>
        <tbody>{rows.map((row) => <tr key={row.freqHz}>
          <th scope="row">{frequency(row.freqHz)}</th><SampleCell sample={row.before}/><SampleCell sample={row.after}/>
          <td>{row.presence !== "both" ? <span data-presence={row.presence}>{row.presence === "added" ? "Added" : "Missing"}</span> : <>
            {row.piChanged && <strong>PI changed</strong>}
            {row.snrDeltaDb !== null ? <Delta db={row.snrDeltaDb} /> : <span>Δ unavailable</span>}
          </>}</td>
        </tr>)}</tbody>
      </table>
    </> : <p>No frequencies confirmed in either survey.</p>}
  </>;
}

type PanelProps = {
  site: FmSite;
  history: FmHistory;
  historyError: string;
  session: FmSessionSnapshot | null;
  catalog: FmStation[];
  onScan: (command: "start" | "cancel") => Promise<void>;
  onTune: (hz: number) => Promise<void>;
};

function SavedSurveys({ surveys, catalog, blocked, tune, emptyLabel }: {
  surveys: FmScan[];
  catalog: Map<number, string[]>;
  blocked: boolean;
  tune: (freqHz: number) => void;
  emptyLabel: string;
}) {
  const [id, setId] = useState<string>();
  const [compare, setCompare] = useState(false);
  const [pairContent, setPairContent] = useState(false);
  const selected = surveys.find((scan) => scan.id === id) ?? surveys[0];
  const complete = surveys.filter((scan) => scan.status === "complete");
  const showCompare = compare && complete.length > 1;
  return <section className="fm-scan-saved" aria-label="Survey history">
    <div className="fm-scan-modes">
      <button type="button" className="fm-scan-button" aria-pressed={!showCompare} onClick={() => setCompare(false)}>Survey results</button>
      <button type="button" className="fm-scan-button" disabled={complete.length < 2} aria-pressed={showCompare}
        onClick={() => { setPairContent(true); setCompare(true); }}>Compare surveys</button>
    </div>
    {pairContent && <div className="fm-scan-view" hidden={!showCompare}><ScanComparison complete={complete} /></div>}
    {!showCompare && <div className="fm-scan-view">
      {selected ? <>
        <SurveySelect label="Saved survey" surveys={surveys} value={selected.id} onChange={setId} />
        <p className="fm-scan-caption" data-status={selected.status}>{statusText[selected.status]} · {selected.results.length} confirmed · {" "}
          <time dateTime={new Date(selected.endedAt).toISOString()}>{timestamp(selected.endedAt)}</time>
        </p>
        {selected.status !== "complete" && <p className="fm-scan-notice">Only confirmations collected before the survey stopped are shown.</p>}
        <ScanResults scan={selected} catalog={catalog} blocked={blocked} tune={tune}/>
      </> : <p>{emptyLabel}</p>}
    </div>}
  </section>;
}

export function FmScanPanel({ site, history, historyError, session, catalog, onScan, onTune }: PanelProps) {
  const titleId = useId();
  const dialogId = useId();
  const statusId = useId();
  const launcher = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<{ key: string; message: string }>();
  const busy = useRef(false);
  const matches = session?.site?.key === site.key;
  const scan = session?.scan;
  const startAllowed = matches && session.state === "active" && !!session.activeStation && !!session.streamId
    && !session.pendingStation && !session.seeking && !scan;
  const tuneBlocked = !!scan || pending || !!session?.seeking || !!session?.pendingStation;
  const surveys = useMemo(() => history.scans.filter((saved) => saved.site.key === site.key), [history.scans, site.key]);
  const candidates = useMemo(() => {
    const byFrequency = new Map<number, Set<string>>();
    for (const station of catalog) {
      const hz = Math.round(station.freqMhz * 1e6);
      const names = byFrequency.get(hz) ?? new Set<string>();
      names.add(station.name);
      byFrequency.set(hz, names);
    }
    return new Map([...byFrequency].map(([hz, names]) => [hz, [...names]]));
  }, [catalog]);

  async function act(action: () => Promise<void>, fallback: string, closeOnSuccess = false) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setProblem(undefined);
    try {
      await action();
      if (closeOnSuccess) dialog.current?.close();
    } catch (error) {
      setProblem({ key: site.key, message: error instanceof Error && error.message ? error.message : fallback });
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  const cancel = () => {
    if (scan && !scan.cancelling) void act(() => onScan("cancel"), "Could not cancel the FM survey.");
  };
  const error = problem?.key === site.key ? problem.message : "";

  return <>
    <div className="fm-scan-launcher-row" data-scanning={!!scan}>
      <div className="fm-scan-launcher-actions">
        <button type="button" className="fm-scan-launcher fm-scan-button" aria-label="FM band explorer" title="FM band explorer"
          aria-haspopup="dialog" aria-controls={dialogId} aria-describedby={scan ? statusId : undefined}
          ref={launcher} onClick={() => {
            if (!dialog.current || dialog.current.open || document.querySelector("dialog:modal")) return;
            launcher.current?.focus({ preventScroll: true });
            dialog.current.showModal();
            setOpen(true);
          }}><ScanIcon /><span>Band explorer</span></button>
        {scan && <button type="button" className="fm-scan-button" aria-label="Cancel FM survey" title="Cancel FM survey"
          disabled={pending || scan.cancelling} onClick={cancel}><ScanIcon stop /><span>Cancel survey</span></button>}
      </div>
      {scan && <p id={statusId} className="fm-scan-launcher-status">{scanStage(scan)} · {scan.found} confirmed</p>}
      {error && !open && <span role="alert" className="fm-scan-launcher-error">{error}</span>}
    </div>
    <dialog id={dialogId} ref={dialog} className="fm-scan-dialog" aria-labelledby={titleId}
      onClose={() => { setOpen(false); launcher.current?.focus({ preventScroll: true }); }}>
      <header className="fm-scan-header">
        <div><h2 id={titleId}>FM band explorer</h2><p>{site.label}{history.simulated ? " · Simulated" : ""}</p></div>
        <button type="button" autoFocus className="fm-scan-button fm-scan-close" aria-label="Close FM band explorer" onClick={() => dialog.current?.close()}>×</button>
      </header>
      {open && <>
        <div className="fm-scan-control">
          {scan ? <>
            {!matches && <p>Survey running at {session?.site?.label ?? "another site"}, not at {site.label}.</p>}
            <ScanProgress scan={scan} />
            <button type="button" className="fm-scan-button" disabled={pending || scan.cancelling} onClick={cancel}>Cancel FM survey</button>
          </> : <>
            <button type="button" className="fm-scan-button fm-scan-primary" disabled={!startAllowed || pending}
              onClick={() => { if (startAllowed) void act(() => onScan("start"), "Could not start the FM survey."); }}>Start FM survey</button>
            <p>{!matches || !session.activeStation ? "Tune an FM station at this site to start a survey."
              : session.seeking ? "Stop the current seek before starting a survey."
                : !startAllowed ? "Wait for the FM receiver to finish tuning."
                  : "The survey pauses live audio and returns to your tuned frequency."}</p>
          </>}
          {matches && !scan && session.scanMessage && <p role="status">{session.scanMessage}</p>}
          {error && <p role="alert" className="fm-scan-error">{error}</p>}
        </div>
        {historyError && <p role="alert" className="fm-scan-error">{historyError}</p>}
        <SavedSurveys key={site.key} surveys={surveys} catalog={candidates} blocked={tuneBlocked}
          tune={(freqHz) => { if (!tuneBlocked) void act(() => onTune(freqHz), "Could not tune to this frequency.", true); }}
          emptyLabel={historyError ? "No saved results available." : history === EMPTY_HISTORY ? "Loading FM history…" : "No saved surveys yet."} />
      </>}
    </dialog>
  </>;
}
