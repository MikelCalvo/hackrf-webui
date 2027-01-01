"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { apiFetch } from "@/lib/api-client";
import {
  STORAGE_BATCH_LIMIT, STORAGE_ENDPOINT, STORAGE_PAGE_SIZE,
  type CaptureStorage, type StorageAction, type StorageCapture, type StoragePreview, type StorageResult,
} from "@/lib/capture-storage";
import { DEFAULT_THRESHOLD_GIB, GIB, MAX_THRESHOLD_GIB, parseStorageThreshold, recordingHours } from "@/lib/capture-storage-presentation";
import "./capture-storage.css";

const modules = { pmr: "PMR", airband: "Airband", maritime: "Maritime", morse: "MORSE" } as const;
const filters = { all: "All captures", protected: "Protected", discarded: "Discarded", issues: "File issues" } as const;
type Query = { page: number; module: "" | StorageCapture["module"]; filter: keyof typeof filters };
const initialQuery: Query = { page: 1, module: "", filter: "all" };
const thresholdKey = "hackrf-webui.capture-storage.threshold-gib.v1";
const number = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });
const sizeNumber = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const reviewNames = { pending: "Pending", kept: "Kept", flagged: "Flagged", discarded: "Discarded" } as const;
const issueNames = { missing: "Missing", incomplete: "Incomplete", unsafe: "Unsafe" } as const;
const refreshInterval = 60_000;

function bytes(value: number | null): string {
  if (value == null) return "Unavailable";
  if (value === 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const scale = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(value) / Math.log(1024))));
  return `${(scale >= 3 ? number : sizeNumber).format(value / 1024 ** scale)} ${units[scale]}`;
}

const plural = (count: number, name: string, pluralName = `${name}s`) => `${number.format(count)} ${count === 1 ? name : pluralName}`;
const hours = (value: number | null) => value == null ? "Unavailable" : value > 0 && value < 0.01 ? "< 0.01 h" : `${number.format(value)} h`;
const frequency = (freq: number | null) => freq == null ? "Frequency unavailable" : `${(freq / 1e6).toFixed(3)} MHz`;
function time(value: number) {
  return <time dateTime={new Date(value).toISOString()}>{new Date(value).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" })}</time>;
}

function scope(query: Query) {
  const params = new URLSearchParams({ page: String(query.page), filter: query.filter });
  if (query.module) params.set("module", query.module);
  return params.toString();
}

function inventoryKey(data: CaptureStorage) {
  return JSON.stringify([data.totalCaptures, data.page, data.captures.map(row => [
    row.id, row.module, row.startedAtMs, row.freqHz, row.review, row.protected, row.bytes, row.files,
    row.issue, row.exportable, row.blockedReason,
  ])]);
}

async function checkResponse(response: Response, fallback: string) {
  if (response.ok) return response;
  const body = await response.json().catch(() => null);
  throw new Error(typeof body?.message === "string" && body.message ? body.message : `${fallback} (HTTP ${response.status}).`);
}

async function downloadArchive(response: Response) {
  if (response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/x-tar") {
    throw new Error("Storage did not return a capture archive.");
  }
  const href = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = href;
  link.download = "hackrf-captures.tar";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 30_000);
}

function StorageSummary({ data, threshold }: { data: CaptureStorage; threshold: number }) {
  const { freeBytes, totalBytes, usedBytes } = data;
  const estimate = recordingHours(freeBytes);
  const available = freeBytes != null && totalBytes != null;
  const low = freeBytes != null && threshold > 0 && freeBytes < threshold * GIB;
  const usedPercent = usedBytes != null && totalBytes != null && totalBytes > 0
    ? Math.max(0, Math.min(100, 100 * usedBytes / totalBytes)) : null;
  const warnings = [
    !available ? "Storage capacity unavailable. The capture volume may be missing or inaccessible." : null,
    !data.writable ? "Capture storage is not writable." : null,
    data.partial ? "Inventory is partial. Totals and file checks may be incomplete." : null,
    low ? `Low space: less than ${number.format(threshold)} GiB free.` : null,
  ].filter(warning => warning !== null);
  const usage = [
    ["WAV", data.usage.wav], ["IQ", data.usage.iq], ["Other media", data.usage.other],
    ["Maps", data.usage.maps], ["Database", data.usage.database],
  ] as const;
  const issues = [["Missing", data.issues.missing], ["Incomplete", data.issues.incomplete], ["Unsafe", data.issues.unsafe]] as const;
  return <>
    {warnings.length > 0 && <ul aria-label="Storage warnings" className="cs-warnings">{warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
    <div className="cs-summary">
      <div className="cs-card cs-capacity">
        <h3>Capture volume</h3>
        <dl className="cs-capacity-pair"><div><dt>Free</dt><dd>{bytes(data.freeBytes)}</dd></div><div><dt>Total</dt><dd>{bytes(data.totalBytes)}</dd></div></dl>
        {usedPercent != null && <div className="cs-meter">
          <meter className={low ? "cs-low" : ""} min={0} max={100} value={usedPercent} aria-label="Capture volume used" />
          <p>{number.format(usedPercent)}% used · whole volume</p>
        </div>}
      </div>
      <div className="cs-card cs-duration">
        <h3>Estimated continuous recording</h3>
        <dl className="cs-capacity-pair"><div><dt>WAV</dt><dd>{hours(estimate?.wav ?? null)}</dd></div><div><dt>WAV + IQ</dt><dd>{hours(estimate?.wavIq ?? null)}</dd></div></dl>
        <p>WAV: 50 kHz mono, 16-bit. IQ: 2 MS/s cs8 (8-bit I and 8-bit Q). Based on free space; excludes headers, reserve and other writes.</p>
      </div>
    </div>
    <div className="cs-breakdown">
      <div className="cs-card"><h3>Usage by type</h3><dl className="cs-metrics">{usage.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{bytes(value)}</dd></div>)}</dl></div>
      <div className="cs-card"><h3>Capture modules</h3>
        {data.modules.length ? <dl className="cs-metrics">{data.modules.map(row => <div key={row.module}><dt>{modules[row.module]}</dt><dd>{bytes(row.bytes)} <small>· {plural(row.captures, "capture")}</small></dd></div>)}</dl> : <p>No module usage reported.</p>}
      </div>
      <div className="cs-card"><h3>File issues</h3><dl className="cs-metrics">{issues.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{number.format(value)}</dd></div>)}</dl>
        <p>{plural(data.issues.orphanFiles, "unlinked file")} ({bytes(data.issues.orphanBytes)}) · never deleted here.</p>
      </div>
    </div>
  </>;
}

function CaptureRow({ capture, selected, disabled, select, protect }: {
  capture: StorageCapture; selected: boolean; disabled: boolean; select: () => void; protect: () => void;
}) {
  const identity = `${modules[capture.module]}, ${frequency(capture.freqHz)}, ${new Date(capture.startedAtMs).toLocaleString("en")}`;
  return <li className="cs-row">
    <label className="cs-check" title="Select capture"><input type="checkbox" checked={selected} disabled={disabled} onChange={select} aria-label={`Select ${identity}`} /></label>
    <div className="cs-identity"><strong>{modules[capture.module]} <span>{frequency(capture.freqHz)}</span></strong><div>{time(capture.startedAtMs)}</div></div>
    <div className="cs-row-state">
      <div className="cs-tags"><span>{reviewNames[capture.review]}</span>{capture.protected && <span className="cs-tag-lock">Locked</span>}{capture.issue && <span className="cs-tag-issue">{issueNames[capture.issue]}</span>}</div>
      {capture.blockedReason && <div className="cs-row-detail">Cleanup blocked: {capture.blockedReason}</div>}
    </div>
    <div className="cs-row-size">{bytes(capture.bytes)} <small>· {plural(capture.files, "file")}</small></div>
    <button className="cs-button cs-lock" type="button" disabled={disabled} onClick={protect} aria-label={`${capture.protected ? "Unlock" : "Lock"} capture: ${identity}`}>{capture.protected ? "Unlock" : "Lock"}</button>
  </li>;
}

type Confirmation = { deadline: number; preview: StoragePreview; ids: string[]; scope: string; inventory: string };

export function StoragePanel({ onWarning }: { onWarning: (message: string | null) => void }) {
  const labelId = useId();
  const [query, setQuery] = useState(initialQuery);
  const [snapshot, setSnapshot] = useState<{ data: CaptureStorage; scope: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [threshold, setThreshold] = useState(DEFAULT_THRESHOLD_GIB);
  const [thresholdDraft, setThresholdDraft] = useState(String(DEFAULT_THRESHOLD_GIB));
  const [pending, setPending] = useState<StorageAction["action"] | null>(null);
  const [actionError, setActionError] = useState("");
  const [status, setStatus] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [expired, setExpired] = useState(false);
  const read = useRef<AbortController | null>(null);
  const action = useRef<AbortController | null>(null);
  const accepted = useRef<{ scope: string; inventory: string } | null>(null);
  const ticket = useRef<Confirmation | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const inventoryHeading = useRef<HTMLHeadingElement>(null);
  const data = snapshot?.data;
  const queryScope = scope(query);
  useEffect(() => {
    const warning = readError ? "Storage check unavailable" : !data ? null
      : !data.writable ? "Capture storage is not writable"
      : data.freeBytes !== null && threshold > 0 && data.freeBytes < threshold * GIB ? "Low capture space"
      : data.partial ? "Storage inventory is partial"
      : data.issues.missing || data.issues.incomplete || data.issues.unsafe ? "Capture file issues" : null;
    onWarning(warning);
  }, [data, onWarning, readError, threshold]);
  const inventory = snapshot?.scope === queryScope ? data : undefined;
  const totalPages = Math.max(1, Math.ceil((inventory?.totalCaptures ?? 0) / STORAGE_PAGE_SIZE));
  const disabled = loading || !!readError || !!pending || !inventory;
  const picked = inventory?.captures.filter(row => selected.includes(row.id)) ?? [];
  const validSelection = picked.length > 0 && picked.length === selected.length && picked.length <= STORAGE_BATCH_LIMIT;
  const canExport = validSelection && picked.every(row => row.exportable);
  const canPreview = validSelection && inventory?.writable && picked.every(row => !row.protected && row.blockedReason === null);

  const refresh = useCallback(async (requested: Query, passive = false) => {
    if (passive && (document.hidden || action.current || ticket.current || read.current)) return;
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    const requestedScope = scope(requested);
    if (!passive) setLoading(true);
    try {
      const response = await checkResponse(await apiFetch(`${STORAGE_ENDPOINT}?${requestedScope}`, {
        cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      }), "Capture storage unavailable");
      const next = await response.json() as CaptureStorage;
      if (controller.signal.aborted) return;
      const lastPage = Math.max(1, Math.ceil(next.totalCaptures / STORAGE_PAGE_SIZE));
      setReadError("");
      if (requested.page > lastPage || next.page !== requested.page) {
        setSelected([]);
        setQuery({ ...requested, page: Math.min(lastPage, Math.max(1, next.page)) });
        return;
      }
      const key = inventoryKey(next);
      if (accepted.current?.scope !== requestedScope || accepted.current.inventory !== key) setSelected([]);
      accepted.current = { scope: requestedScope, inventory: key };
      setSnapshot({ data: next, scope: requestedScope });
    } catch (error) {
      if (!controller.signal.aborted) {
        setSelected([]);
        setReadError(error instanceof Error ? error.message : "Capture storage unavailable.");
      }
    } finally {
      if (read.current === controller) {
        read.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    try {
      const stored = parseStorageThreshold(window.localStorage.getItem(thresholdKey));
      if (stored != null) { setThreshold(stored); setThresholdDraft(String(stored)); }
    } catch { /* Default remains available for this browser session. */ }
  }, []);

  useEffect(() => {
    void refresh(query);
    const timer = window.setInterval(() => void refresh(query, true), refreshInterval);
    return () => { window.clearInterval(timer); read.current?.abort(); read.current = null; };
  }, [query, refresh]);

  useEffect(() => () => { action.current?.abort(); }, []);

  useEffect(() => {
    if (!confirmation) return;
    const element = dialog.current;
    element?.showModal();
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, confirmation.deadline - performance.now()));
    return () => { window.clearTimeout(timer); if (element?.open) element.close(); };
  }, [confirmation]);

  function updateThreshold(event: FormEvent) {
    event.preventDefault();
    const value = parseStorageThreshold(thresholdDraft);
    if (value == null) return;
    setThreshold(value);
    try { window.localStorage.setItem(thresholdKey, String(value)); } catch { /* The preference still works in memory. */ }
  }

  function changeQuery(next: Query) {
    if (action.current || ticket.current || scope(next) === queryScope) return;
    read.current?.abort();
    setSelected([]);
    setLoading(true);
    setActionError("");
    setStatus("");
    setQuery(next);
  }

  function closePreview(restoreFocus: boolean) {
    ticket.current = null;
    dialog.current?.close();
    setConfirmation(null);
    if (restoreFocus) previewButton.current?.focus({ preventScroll: true });
  }

  async function perform(operation: StorageAction) {
    if (action.current || !inventory || loading || readError || operation.ids.length === 0 || operation.ids.length > STORAGE_BATCH_LIMIT) return;
    if (ticket.current && operation.action !== "delete") return;
    const controller = new AbortController();
    action.current = controller;
    read.current?.abort();
    read.current = null;
    setPending(operation.action);
    setActionError("");
    setStatus("");
    let resync = operation.action !== "preview";
    // Bound the local countdown conservatively by the full round trip. Only
    // the issuing server decides whether the ticket is still valid.
    const requestedAt = performance.now();
    try {
      const response = await checkResponse(await apiFetch(STORAGE_ENDPOINT, {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(operation), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(operation.action === "export" ? 600_000 : 120_000)]),
      }), "Capture operation failed");
      if (operation.action === "export") {
        if (!controller.signal.aborted) await downloadArchive(response);
        setStatus(`Archive downloaded for ${plural(operation.ids.length, "capture")}.`);
      } else if (operation.action === "preview") {
        const preview = await response.json() as StoragePreview;
        if (controller.signal.aborted) return;
        const deadline = requestedAt + preview.validForMs;
        if (!preview.ticket || preview.count !== operation.ids.length || !Number.isFinite(deadline) || deadline <= performance.now()) {
          throw new Error("Cleanup preview is unavailable or has expired. Preview again.");
        }
        const next = { preview, deadline, ids: operation.ids, scope: queryScope, inventory: inventoryKey(inventory) };
        ticket.current = next;
        setExpired(false);
        setConfirmation(next);
      } else {
        const result = await response.json() as StorageResult;
        if (controller.signal.aborted) return;
        setSelected([]);
        setStatus(`${operation.action === "delete" ? "Deleted" : operation.protected ? "Locked" : "Unlocked"} ${plural(result.count, "capture")}.${result.warning ? ` ${result.warning}` : ""}`);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setActionError(error instanceof Error ? error.message : "Capture operation failed.");
        resync = true;
        if (operation.action !== "export") setSelected([]);
      }
    } finally {
      if (!controller.signal.aborted) {
        if (operation.action === "delete") {
          closePreview(false);
          inventoryHeading.current?.focus({ preventScroll: true });
        }
        if (resync) await refresh(query);
      }
      if (action.current === controller) {
        action.current = null;
        if (!controller.signal.aborted) setPending(null);
      }
    }
  }

  function confirmDelete() {
    const saved = ticket.current;
    if (!saved || !inventory || expired || performance.now() >= saved.deadline || saved.scope !== queryScope ||
      saved.inventory !== inventoryKey(inventory) || saved.ids.length !== picked.length ||
      !saved.ids.every(id => picked.some(row => row.id === id)) || !canPreview) return;
    void perform({ action: "delete", ids: saved.ids, ticket: saved.preview.ticket });
  }

  return <section className="capture-storage" id="capture-storage" aria-labelledby={labelId}>
    <header className="cs-header">
      <div><h2 id={labelId}>Capture storage</h2>{data && <p>Last sample: {time(data.sampledAt)}</p>}</div>
      <button className="cs-button" type="button" disabled={loading || !!pending || !!confirmation} onClick={() => void refresh(query)}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" width="17" height="17"><path d="M20 5v5h-5M4 19v-5h5m-4.2-4A8 8 0 0 1 19 7l1 3M4 14l1 3a8 8 0 0 0 14.2-3" /></svg>Refresh storage
      </button>
    </header>
    <form className="cs-threshold" onSubmit={updateThreshold}>
      <label htmlFor={`${labelId}-threshold`}>Low-space threshold (GiB)</label>
      <div><input id={`${labelId}-threshold`} type="number" min="0" max={MAX_THRESHOLD_GIB} step="any" required value={thresholdDraft} onChange={event => setThresholdDraft(event.target.value)} aria-describedby={`${labelId}-zero`} />
        <button className="cs-button" type="submit" disabled={parseStorageThreshold(thresholdDraft) == null}>Apply</button></div>
      <small id={`${labelId}-zero`}>0 disables the warning.</small>
    </form>
    {readError && <p className="cs-error" role="alert">{data ? "Refresh failed; showing the last sample. " : "Storage unavailable. "}{readError}</p>}
    {!data && loading && <p role="status" className="cs-empty">Loading capture storage…</p>}
    {data && <StorageSummary data={data} threshold={threshold} />}

    <section className="cs-inventory" aria-labelledby={`${labelId}-inventory`}>
      <div className="cs-inventory-header">
        <h3 id={`${labelId}-inventory`} ref={inventoryHeading} tabIndex={-1}>Capture inventory</h3>
        <div className="cs-filters">
          <label>Capture module<select value={query.module} disabled={!!pending || !!confirmation} onChange={event => changeQuery({ ...query, module: event.target.value as Query["module"], page: 1 })}>
            <option value="">All modules</option>{Object.entries(modules).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select></label>
          <label>Capture filter<select value={query.filter} disabled={!!pending || !!confirmation} onChange={event => changeQuery({ ...query, filter: event.target.value as Query["filter"], page: 1 })}>
            {Object.entries(filters).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select></label>
        </div>
      </div>
      {actionError && <p className="cs-error" role="alert">{actionError}</p>}
      <div role="status" className="cs-result">{pending ? { protect: "Updating capture lock…", preview: "Preparing cleanup preview…", export: "Preparing archive…", delete: "Deleting captures…" }[pending] : status}</div>
      {inventory && <>
        <div className="cs-selection">
          <div className="cs-selection-info"><span aria-live="polite">{picked.length} selected on this page</span>
            <button type="button" className="cs-button cs-small" disabled={disabled || inventory.captures.length === 0 || picked.length === inventory.captures.length} onClick={() => setSelected(inventory.captures.slice(0, STORAGE_BATCH_LIMIT).map(row => row.id))}>Select page</button>
            <button type="button" className="cs-button cs-small" disabled={disabled || !picked.length} onClick={() => setSelected([])}>Clear</button>
          </div>
          <div className="cs-actions">
            <button type="button" className="cs-button cs-export" disabled={disabled || !canExport} onClick={() => void perform({ action: "export", ids: picked.map(row => row.id) })}>Export selected</button>
            <button type="button" className="cs-button cs-preview" ref={previewButton} disabled={disabled || !canPreview} aria-haspopup="dialog" onClick={() => {
              previewButton.current?.focus({ preventScroll: true });
              void perform({ action: "preview", ids: picked.map(row => row.id) });
            }}>Preview cleanup</button>
          </div>
          {!!picked.length && <p>Export includes WAV, IQ and recording metadata (512 MiB per archive). {!canExport && "Export requires all selected captures to have exportable media. "}{!canPreview && "Cleanup requires writable storage and all selected captures to be eligible."}</p>}
        </div>
        {inventory.captures.length > 0 ? <ul className="cs-rows" aria-label="Captures on this page">
          {inventory.captures.map(capture => <CaptureRow key={capture.id} capture={capture} selected={selected.includes(capture.id)} disabled={disabled}
            select={() => setSelected(current => current.includes(capture.id) ? current.filter(id => id !== capture.id) : current.length < STORAGE_BATCH_LIMIT ? [...current, capture.id] : current)}
            protect={() => void perform({ action: "protect", ids: [capture.id], protected: !capture.protected })} />)}
        </ul> : <p className="cs-empty">No captures match the current filters.</p>}
        <nav className="cs-pagination" aria-label="Capture pages">
          <p>Page {query.page} of {totalPages} <span>· {plural(inventory.totalCaptures, "match", "matches")}</span></p>
          <div><button type="button" className="cs-button" disabled={disabled || query.page <= 1} onClick={() => changeQuery({ ...query, page: query.page - 1 })}>Previous page</button>
            <button type="button" className="cs-button" disabled={disabled || query.page >= totalPages} onClick={() => changeQuery({ ...query, page: query.page + 1 })}>Next page</button></div>
        </nav>
      </>}
      {!inventory && loading && !!data && <p className="cs-empty" role="status">Loading captures…</p>}
    </section>

    <dialog ref={dialog} className="cs-dialog" aria-labelledby={`${labelId}-confirm`} onCancel={event => {
      event.preventDefault();
      if (!action.current) closePreview(true);
    }}>
      <h3 id={`${labelId}-confirm`}>Confirm capture cleanup</h3>
      {confirmation && <>
        <dl className="cs-recovery"><div><dt>Estimated recovery</dt><dd>{bytes(confirmation.preview.bytes)}</dd></div>
          <div><dt>Selection</dt><dd>{plural(confirmation.preview.files, "file")} · {plural(confirmation.preview.count, "capture")}</dd></div></dl>
        <p>This permanently deletes the selected files, reviews, tags, transcripts and analysis. Unlinked files are not included.</p>
        {expired && <p role="alert" className="cs-error">Preview expired. Cancel and preview again.</p>}
        <div className="cs-dialog-actions">
          <button type="button" className="cs-button" autoFocus disabled={pending === "delete"} onClick={() => closePreview(true)}>Cancel</button>
          <button type="button" className="cs-button cs-delete" disabled={expired || pending === "delete"} onClick={confirmDelete}>{pending === "delete" ? "Deleting…" : `Delete ${plural(confirmation.preview.count, "capture")}`}</button>
        </div>
      </>}
    </dialog>
  </section>;
}
