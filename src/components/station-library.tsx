"use client";

import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type FormEvent, type ReactNode,
} from "react";
import { CLS_BTN_GHOST, CLS_BTN_PRIMARY, CLS_INPUT, cx } from "@/components/module-ui";
import { apiFetch } from "@/lib/api-client";
import { matchPaletteEntries, type PaletteTuneAction } from "@/lib/command-palette";
import {
  LIBRARY_FILE_MAX_BYTES, STATION_COLORS, libraryPaletteEntry, stationKey, stationToTune,
  type FavoriteDetails, type FavoriteStation, type LibraryMutationResult, type LibraryOperation, type LibraryStation,
  type StationFolder, type StationLibrary,
} from "@/lib/station-library";

const ENDPOINT = "/api/library";
const DIALOG_ID = "station-library";
const EMPTY: StationLibrary = { folders: [], favorites: [], recents: [] };
const FOCUS = "focus-visible:outline-2 focus-visible:outline-[var(--accent)]";
const BUTTON = cx(CLS_BTN_GHOST, "min-h-11 px-2.5", FOCUS);
const PRIMARY = cx(CLS_BTN_PRIMARY, "min-h-11", FOCUS);
const ICON = cx("inline-flex min-h-10 min-w-10 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.03] px-2.5 text-xs text-[var(--muted-strong)] transition hover:border-white/20 hover:text-white disabled:opacity-40", FOCUS);
const COLORS = {
  none: "bg-[var(--muted)]", cyan: "bg-[var(--accent)]", green: "bg-[var(--highlight)]",
  amber: "bg-amber-300", violet: "bg-violet-300", rose: "bg-rose-300",
};

async function libraryRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, { cache: "no-store", ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.message === "string" ? body.message : "Station library unavailable. Try again.");
  }
  return response.json();
}

const messageFor = (error: unknown) => error instanceof Error ? error.message : "Station library unavailable. Try again.";
type LibraryContextValue = {
  data: StationLibrary;
  loaded: boolean;
  busy: boolean;
  readError: string;
  actionError: string;
  setActionError: (message: string) => void;
  status: string;
  change: (operation: LibraryOperation, success?: string) => Promise<boolean>;
  show: () => void;
  close: () => HTMLElement | null;
  open: boolean;
};
const Library = createContext<LibraryContextValue | null>(null);

export function useLibraryData() { return useContext(Library)?.data ?? EMPTY; }
export function useShowStationLibrary() { return useContext(Library)?.show; }

export function useFavoriteFrequencies(): number[] {
  const { favorites } = useLibraryData();
  return useMemo(() => favorites.filter(({ module }) => module === "fm").map(({ freqHz }) => freqHz), [favorites]);
}

export function StationLibraryProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [status, setStatus] = useState("");
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const requestId = useRef(0);
  const writing = useRef(false);

  const accept = useCallback((next: StationLibrary) => {
    setData((prev) => {
      // Preserve list identities between unchanged polls (including the FM dial markers).
      const favorites = JSON.stringify(prev.favorites) === JSON.stringify(next.favorites) ? prev.favorites : next.favorites;
      const folders = JSON.stringify(prev.folders) === JSON.stringify(next.folders) ? prev.folders : next.folders;
      const recents = JSON.stringify(prev.recents) === JSON.stringify(next.recents) ? prev.recents : next.recents;
      return favorites === prev.favorites && folders === prev.folders && recents === prev.recents ? prev : { favorites, folders, recents };
    });
    setLoaded(true);
    setReadError("");
  }, []);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (writing.current) return;
    const id = ++requestId.current;
    try {
      const next = await libraryRequest<StationLibrary>(ENDPOINT, { signal });
      if (id === requestId.current && !signal?.aborted) accept(next);
    } catch (error) {
      if (id === requestId.current && !signal?.aborted) setReadError(messageFor(error));
    }
  }, [accept]);
  useEffect(() => {
    let timer: number;
    const controller = new AbortController();
    const poll = async () => {
      await refresh(controller.signal);
      if (!controller.signal.aborted) timer = window.setTimeout(poll, document.hidden ? 8000 : 1500);
    };
    const onVisible = () => { if (!document.hidden) void refresh(controller.signal); };
    void poll();
    document.addEventListener("visibilitychange", onVisible);
    return () => { controller.abort(); window.clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [refresh]);

  const change = useCallback(async (operation: LibraryOperation, success?: string) => {
    if (writing.current) return false;
    writing.current = true;
    requestId.current++;
    setBusy(true);
    setStatus("");
    setActionError("");
    try {
      const result = await libraryRequest<LibraryMutationResult>(ENDPOINT, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(operation),
      });
      accept(result);
      const imported = result.imported;
      setStatus(imported ? `${imported.favorites} favorites added · ${imported.folders} folders added.` : success ?? "Library updated.");
      return true;
    } catch (error) {
      setActionError(messageFor(error));
      return false;
    } finally { writing.current = false; setBusy(false); }
  }, [accept]);

  const show = useCallback(() => {
    const dialog = document.getElementById(DIALOG_ID) as HTMLDialogElement | null;
    if (!dialog || document.querySelector('dialog:modal, [role="alertdialog"][aria-modal="true"]')) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setActionError("");
    setStatus("");
    dialog.showModal();
    setOpen(true);
    void refresh();
  }, [refresh]);
  const close = useCallback(() => {
    const element = opener.current;
    (document.getElementById(DIALOG_ID) as HTMLDialogElement | null)?.close();
    setOpen(false);
    opener.current = null;
    element?.focus({ preventScroll: true });
    return element;
  }, []);
  return <Library.Provider value={{ data, loaded, busy, readError, actionError, setActionError, status, change, show, close, open }}>
    {children}
  </Library.Provider>;
}

function Star({ filled }: { filled?: boolean }) {
  return <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" fill={filled ? "currentColor" : "none"}>
    <path d="m12 2.8 2.8 5.7 6.3.92-4.55 4.44 1.07 6.28L12 17.17l-5.62 2.97 1.07-6.28-4.55-4.44 6.3-.92L12 2.8Z" />
  </svg>;
}

export function StationLibraryTrigger() {
  const library = useContext(Library);
  return <button type="button" className={ICON} aria-label="Open station library" title="Open station library"
    aria-haspopup="dialog" aria-controls={DIALOG_ID} aria-expanded={library?.open ?? false} disabled={!library} onClick={library?.show}>
    <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" fill="none">
      <path d="M4 4v16M9 4v16M14 4l5 16M3 7h7m5 1 3-1" />
    </svg>
  </button>;
}

export function StationFavoriteButton({ station, current = false }: { station: LibraryStation; current?: boolean }) {
  const library = useContext(Library);
  if (!library) return null;
  const saved = library.data.favorites.some((favorite) => stationKey(favorite) === stationKey(station));
  const target = current ? `current station ${station.label}` : station.label;
  const label = saved ? `Remove ${target} from favorites` : `Add ${target} to favorites`;
  return <button type="button" aria-label={label} aria-pressed={saved} title={label}
    className={cx(ICON, saved && "border-[var(--accent)]/40 text-[var(--accent)]")}
    disabled={!library.loaded} aria-disabled={library.busy || undefined} onClick={() => {
      const { module, freqHz } = station;
      void library.change(saved ? { op: "remove", module, freqHz } : { op: "add", station }, saved ? "Removed from favorites." : "Added to favorites.");
    }}>
    <Star filled={saved} />
  </button>;
}

export function StationLibraryFeedback() {
  const library = useContext(Library);
  if (!library || library.open) return null;
  return <>
    <span aria-live="polite" className="sr-only">{library.status}</span>
    {library.actionError && <div role="alert" className="fixed bottom-4 right-4 z-50 flex max-w-[90vw] gap-3 rounded-lg bg-rose-950 p-3 text-sm text-rose-100">
      {library.actionError}<button type="button" className="underline" onClick={() => library.setActionError("")}>Dismiss</button>
    </div>}
  </>;
}

function FavoriteEditor({ row, folders, close }: { row: FavoriteStation; folders: StationFolder[]; close: () => void }) {
  const library = useContext(Library)!;
  const [draft, setDraft] = useState<FavoriteDetails>({ folderId: row.folderId, color: row.color, notes: row.notes });
  return <form className="mt-2 grid gap-2 rounded-lg border border-white/10 p-2" onSubmit={async (event) => {
    event.preventDefault();
    if (await library.change({ op: "edit", module: row.module, freqHz: row.freqHz, ...draft }, "Favorite saved.")) close();
  }}>
    <div className="grid grid-cols-2 gap-2">
      <label className="text-xs">Folder<select className={CLS_INPUT} value={draft.folderId ?? ""} onChange={(event) => setDraft({ ...draft, folderId: event.target.value || null })}>
        <option value="">Unfiled</option>
        {folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
      </select></label>
      <label className="text-xs">Color<select className={CLS_INPUT} value={draft.color} onChange={(event) => setDraft({ ...draft, color: event.target.value as FavoriteDetails["color"] })}>
        {STATION_COLORS.map((color) => <option key={color} value={color}>{color[0].toUpperCase() + color.slice(1)}</option>)}
      </select></label>
    </div>
    <label className="text-xs">Notes<textarea className={CLS_INPUT} value={draft.notes} rows={2} maxLength={512}
      onChange={(event) => setDraft({ ...draft, notes: event.target.value })} /></label>
    <div className="flex flex-wrap gap-2">
      <button className={PRIMARY} disabled={library.busy} type="submit">Save favorite</button>
      <button className={BUTTON} type="button" onClick={close}>Cancel</button>
    </div>
  </form>;
}

function StationTitle({ row }: { row: LibraryStation }) {
  return <>
    <span className="block break-words font-medium">{row.label}</span>
    <span className="block break-words font-mono text-[11px] text-[var(--muted-strong)]">{row.freqHz / 1e6} MHz · {row.module.toUpperCase()}</span>
  </>;
}

function FavoriteList({ group, rows, tune, ordered, editing, setEditing }: { group: string; rows: FavoriteStation[];
  tune: (row: LibraryStation) => void; ordered: boolean; editing: string | null; setEditing: (key: string | null) => void }) {
  const library = useContext(Library)!;
  const dragging = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const editButton = useRef<HTMLButtonElement | null>(null);
  const move = (station: FavoriteStation, target: FavoriteStation, after: boolean) =>
    void library.change({ op: "move", station, target, after }, `${station.label} moved.`);
  return <ul aria-label={`${group} favorites`} className="space-y-1.5">
    {rows.map((row, i) => {
      const key = stationKey(row);
      return <li key={key} className={cx("rounded-lg border border-white/10 bg-white/[0.025] p-1.5", dropTarget === key && "border-[var(--accent)]/65")}
        onDragOver={(event) => {
          if (!ordered || !dragging.current || dragging.current === key) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDropTarget(key);
        }} onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null);
        }} onDrop={(event) => {
          if (!ordered || !dragging.current) return;
          event.preventDefault();
          const from = rows.findIndex((entry) => stationKey(entry) === dragging.current);
          if (from >= 0 && from !== i) move(rows[from], row, from < i);
          dragging.current = null;
          setDropTarget(null);
        }}>
        <div className="flex flex-wrap items-center gap-1.5">
          {ordered && rows.length > 1 && <span aria-label={`Drag ${row.label}`} title={`Drag ${row.label}`} draggable
            className="flex h-10 w-6 cursor-grab select-none items-center justify-center text-[var(--muted)]"
            onDragStart={(event) => {
              if (library.busy) { event.preventDefault(); return; }
              dragging.current = key;
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", key);
            }} onDragEnd={() => { dragging.current = null; setDropTarget(null); }}>⠿</span>}
          {row.color !== "none" && <span role="img" aria-label={`${row.color} favorite`} className={cx("size-2 shrink-0 rounded-full", COLORS[row.color])} />}
          <button type="button" aria-label={`Tune ${row.label} · ${row.freqHz / 1e6} MHz · ${row.module.toUpperCase()}`}
            className={cx("min-h-11 min-w-28 grow basis-32 rounded px-2 text-left text-sm hover:bg-white/8", FOCUS)} onClick={() => tune(row)}>
            <StationTitle row={row} />
          </button>
          {ordered && rows.length > 1 && <div role="group" aria-label={`Reorder ${row.label}`} className="flex gap-1">
            <button type="button" className={ICON} aria-label={`Move ${row.label} up`} title="Move up"
              aria-disabled={library.busy || i === 0} onClick={() => { if (i > 0) move(row, rows[i - 1], false); }}>↑</button>
            <button type="button" className={ICON} aria-label={`Move ${row.label} down`} title="Move down"
              aria-disabled={library.busy || i === rows.length - 1} onClick={() => { if (i + 1 < rows.length) move(row, rows[i + 1], true); }}>↓</button>
          </div>}
          <button type="button" aria-label={`Edit ${row.label}`} aria-expanded={editing === key} className={ICON}
            onClick={(event) => { editButton.current = event.currentTarget; setEditing(editing === key ? null : key); }}>Edit</button>
          <StationFavoriteButton station={row} />
        </div>
        {row.notes && <p className="whitespace-pre-wrap break-words px-2 pb-1 text-xs text-[var(--muted-strong)]">{row.notes}</p>}
        {editing === key && <FavoriteEditor row={row} folders={library.data.folders} close={() => { setEditing(null); editButton.current?.focus(); }} />}
      </li>;
    })}
  </ul>;
}

function FolderControls({ folder }: { folder: StationFolder }) {
  const library = useContext(Library)!;
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [name, setName] = useState(folder.name);
  if (editing) return <form className="flex flex-wrap items-end gap-2" onSubmit={async (event) => {
    event.preventDefault();
    if (await library.change({ op: "rename-folder", id: folder.id, name }, "Folder renamed.")) setEditing(false);
  }}>
    <label className="min-w-36 grow text-xs">New folder name<input required maxLength={80} className={CLS_INPUT} value={name} onChange={(event) => setName(event.target.value)} /></label>
    <button className={BUTTON} type="submit" disabled={library.busy}>Save name</button>
    <button className={BUTTON} type="button" onClick={() => setEditing(false)}>Cancel</button>
  </form>;
  if (removing) return <div role="group" aria-label={`Delete ${folder.name}?`} className="flex flex-wrap items-center gap-2 text-sm">
    <p>Delete this folder? Its favorites move to Unfiled.</p>
    <button className={BUTTON} type="button" disabled={library.busy} onClick={() => void library.change({ op: "delete-folder", id: folder.id }, "Folder deleted.")}>Delete folder</button>
    <button className={BUTTON} type="button" onClick={() => setRemoving(false)}>Cancel</button>
  </div>;
  return <div className="flex gap-1.5">
    <button className={ICON} type="button" aria-label={`Rename folder ${folder.name}`} onClick={() => { setName(folder.name); setEditing(true); }}>Rename</button>
    <button className={ICON} type="button" aria-label={`Delete folder ${folder.name}`} onClick={() => setRemoving(true)}>Delete</button>
  </div>;
}

export function StationLibraryDialog({ onTune }: { onTune: (action: PaletteTuneAction, restore: HTMLElement | null) => void }) {
  const library = useContext(Library)!;
  const { data, loaded, busy, readError, actionError, status, open } = library;
  const [tab, setTab] = useState<"favorites" | "recents">("favorites");
  const [filter, setFilter] = useState("");
  const [name, setName] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const initial = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) initial.current?.focus({ preventScroll: true }); }, [open]);
  function close() {
    setEditing(null);
    setFilter("");
    return library.close();
  }
  function tune(row: LibraryStation) { onTune(stationToTune(row), close()); }
  const term = filter.trim();
  function filtered<T extends LibraryStation>(rows: T[], category: "Favorite" | "Recent", keywords?: (row: T) => string) {
    if (!term) return rows;
    const matches = matchPaletteEntries(rows.map((row) => libraryPaletteEntry(row, category, keywords?.(row))), term, rows.length);
    const ids = new Set(matches.map(({ id }) => id));
    return rows.filter((row) => ids.has(`${category}:${stationKey(row)}`));
  }
  const favorites = filtered(data.favorites, "Favorite", (row) => `${row.notes} ${data.folders.find(({ id }) => id === row.folderId)?.name ?? ""}`);
  const recents = filtered(data.recents, "Recent");
  async function addFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (await library.change({ op: "create-folder", name }, "Folder created.")) setName("");
  }
  async function download() {
    library.setActionError("");
    try {
      const payload = await libraryRequest(`${ENDPOINT}?export=1`);
      const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "station-library.json";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { library.setActionError(messageFor(error)); }
  }
  async function upload(file?: File) {
    if (!file) return;
    if (file.size > LIBRARY_FILE_MAX_BYTES) return library.setActionError("Station library file must be 1 MiB or smaller.");
    let value: unknown;
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      value = JSON.parse(decoder.decode(await file.arrayBuffer()));
    }
    catch { return library.setActionError("Invalid station library JSON file."); }
    await library.change({ op: "import", data: value });
  }
  return <dialog id={DIALOG_ID} aria-labelledby="station-library-title" aria-modal="true"
    className="fixed inset-0 m-auto max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-2xl overflow-hidden rounded-2xl border border-white/15 bg-[#080f1c] text-[var(--foreground)] shadow-2xl backdrop:bg-black/75 backdrop:backdrop-blur-sm open:flex open:flex-col sm:max-h-[min(44rem,calc(100dvh-2rem))]"
    onCancel={(event) => { event.preventDefault(); close(); }}>
    {open && <>
      <header className="flex items-center justify-between border-b border-white/10 px-4 py-2">
        <h2 id="station-library-title" className="text-base font-semibold">Station library</h2>
        <button type="button" className={ICON} aria-label="Close station library" onClick={close}>×</button>
      </header>
      <div className="min-h-0 overflow-y-auto overscroll-contain p-3 sm:p-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Station library view" className="flex gap-1.5">
            {(["favorites", "recents"] as const).map((id) => <button key={id} type="button" aria-pressed={tab === id}
              className={tab === id ? PRIMARY : BUTTON} onClick={() => { setEditing(null); setTab(id); }}>
              {id === "favorites" ? "Favorites" : "Recents"}
            </button>)}
          </div>
          <input ref={initial} aria-label="Search station library" className={cx(CLS_INPUT, "min-h-11 min-w-40 grow basis-40")}
            maxLength={96} placeholder="Search name or frequency…" value={filter} onChange={(event) => setFilter(event.target.value)} />
        </div>
        {!loaded && !readError && <p role="status" className="text-sm text-[var(--muted)]">Loading station library…</p>}
        {loaded && tab === "favorites" && <div className="space-y-3">
          {!term && <form className="flex flex-wrap items-end gap-2" onSubmit={addFolder}>
            <label className="min-w-36 grow text-xs">Folder name<input required maxLength={80} className={cx(CLS_INPUT, "min-h-11")} value={name} onChange={(event) => setName(event.target.value)} /></label>
            <button className={BUTTON} type="submit" disabled={busy}>Create folder</button>
          </form>}
          {!favorites.length && <p className="text-sm text-[var(--muted)]">{term ? "No matching favorites." : "No favorites yet. Star a station to save it."}</p>}
          {[...data.folders, { id: null, name: "Unfiled" }].map((folder) => {
            const rows = favorites.filter(({ folderId }) => folderId === folder.id);
            if (!rows.length && (term || folder.id === null)) return null;
            return <section key={folder.id ?? "unfiled"} className="space-y-1.5 border-t border-white/10 pt-2">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <h3 className="break-all text-sm font-medium">{folder.name}</h3>
                {folder.id !== null && !term && <FolderControls folder={{ id: folder.id, name: folder.name }} />}
              </div>
              {rows.length ? <FavoriteList group={folder.name} rows={rows} tune={tune} ordered={!term} editing={editing} setEditing={setEditing} />
                : <p className="text-xs text-[var(--muted)]">Empty folder</p>}
            </section>;
          })}
        </div>}
        {loaded && tab === "recents" && (recents.length ? <ul aria-label="Recent tunes" className="space-y-1.5">
          {recents.map((row) => <li key={stationKey(row)} className="flex flex-wrap items-center gap-2 rounded-lg border border-white/10 bg-white/[0.025] p-1.5">
            <button type="button" aria-label={`Tune ${row.label} · ${row.freqHz / 1e6} MHz · ${row.module.toUpperCase()}`}
              className={cx("min-h-11 min-w-28 grow basis-32 rounded px-2 text-left text-sm hover:bg-white/8", FOCUS)} onClick={() => tune(row)}><StationTitle row={row} /></button>
            <time className="text-xs text-[var(--muted)]" dateTime={new Date(row.tunedAtMs).toISOString()}>{new Date(row.tunedAtMs).toLocaleString()}</time>
            <StationFavoriteButton station={row} />
          </li>)}
        </ul> : <p className="text-sm text-[var(--muted)]">{term ? "No matching recent tunes." : "No recent tunes yet."}</p>)}
      </div>
      <footer className="shrink-0 space-y-1.5 border-t border-white/10 px-3 py-2 sm:px-4">
        {status && <p role="status" className="text-xs text-[var(--muted-strong)]">{status}</p>}
        {(actionError || readError) && <p role="alert" className="text-sm text-rose-200">{actionError || readError}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={BUTTON} disabled={!loaded || busy} onClick={() => void download()}>Export JSON</button>
          <label className={cx(BUTTON, "relative cursor-pointer focus-within:outline-2 focus-within:outline-[var(--accent)]", busy && "opacity-40")}>
            Import JSON<input type="file" accept=".json,application/json" disabled={busy} className="sr-only"
              onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; void upload(file); }} />
          </label>
        </div>
      </footer>
    </>}
  </dialog>;
}
