"use client";

import {
  createContext, useContext, useId, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode,
} from "react";
import "./radio-workspace.css";

type Side = "left" | "right";
type Panel = { label: string; width: number };
type Prefs = {
  leftWidth: number;
  rightWidth: number;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  focusMode: boolean;
};
type WorkspaceProps = {
  moduleId: string;
  left: Panel;
  right: Panel;
  children: ReactNode;
  modalSuspended?: boolean;
};

const SIDES = ["left", "right"] as const;
const DRAWER_QUERY = "(width < 900px)";
const MIN_PANEL = 184;
const MAX_PANEL = 480;
const MIN_CENTER = 400;
const HANDLE_WIDTH = 8;
const STORAGE_PREFIX = "hackrf-webui.radio-workspace.v1";
const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function clamp(value: number, min: number, max: number) {
  return Math.round(Math.max(min, Math.min(value, max)));
}

function readPrefs(key: string, initial: Prefs): Prefs {
  try {
    const stored = JSON.parse(window.localStorage.getItem(key) ?? "null");
    const width = (field: "leftWidth" | "rightWidth") =>
      typeof stored?.[field] === "number" && Number.isFinite(stored[field])
        ? clamp(stored[field], MIN_PANEL, MAX_PANEL)
        : initial[field];
    return {
      leftWidth: width("leftWidth"),
      rightWidth: width("rightWidth"),
      leftCollapsed: stored?.leftCollapsed === true,
      rightCollapsed: stored?.rightCollapsed === true,
      focusMode: stored?.focusMode === true,
    };
  } catch {
    return initial;
  }
}

function subscribeToCompact(notify: () => void) {
  const query = window.matchMedia(DRAWER_QUERY);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

const compactSnapshot = () => window.matchMedia(DRAWER_QUERY).matches;
const serverCompactSnapshot = () => false;

type WorkspaceContext = {
  panels: Record<Side, Panel>;
  compact: boolean;
  expanded: Record<Side, boolean>;
  id: string;
  prefs: Prefs;
  limit: number;
  setWidth: (side: Side, width: number, save: boolean) => void;
  resetWidth: (side: Side) => void;
  closeDrawer: () => void;
};
const Workspace = createContext<WorkspaceContext | null>(null);

export function RadioWorkspace(props: WorkspaceProps) {
  return <WorkspaceLayout key={props.moduleId} {...props} />;
}

function WorkspaceLayout({ moduleId, left, right, children, modalSuspended }: WorkspaceProps) {
  const id = useId();
  const key = `${STORAGE_PREFIX}.${moduleId}`;
  const rootRef = useRef<HTMLDivElement>(null);
  const openerRefs = useRef<Partial<Record<Side, HTMLButtonElement | null>>>({});
  const previousDrawer = useRef<Side | null>(null);
  const initialPrefs: Prefs = {
    leftWidth: left.width, rightWidth: right.width,
    leftCollapsed: false, rightCollapsed: false, focusMode: false,
  };
  const [prefs, setPrefs] = useState(initialPrefs);
  const prefsRef = useRef(prefs);
  const [drawer, setDrawer] = useState<Side | null>(null);
  const [limit, setLimit] = useState(MAX_PANEL);
  const compact = useSyncExternalStore(subscribeToCompact, compactSnapshot, serverCompactSnapshot);
  const activeDrawer = compact ? drawer : null;

  useLayoutEffect(() => {
    const saved = readPrefs(key, {
      leftWidth: left.width, rightWidth: right.width,
      leftCollapsed: false, rightCollapsed: false, focusMode: false,
    });
    prefsRef.current = saved;
    setPrefs(saved);
  }, [key, left.width, right.width]);

  useLayoutEffect(() => {
    const root = rootRef.current!;
    const measure = () => {
      setLimit(clamp(Math.floor((root.clientWidth - MIN_CENTER - 2 * HANDLE_WIDTH) / 2), 0, MAX_PANEL));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!compact && drawer) setDrawer(null);
  }, [compact, drawer]);

  useLayoutEffect(() => {
    const wasOpen = previousDrawer.current;
    previousDrawer.current = activeDrawer;
    if (!activeDrawer) {
      if (wasOpen) openerRefs.current[wasOpen]?.focus({ preventScroll: true });
      return;
    }
    if (modalSuspended) return;

    const panel = document.getElementById(`${id}-${activeDrawer}`);
    if (!panel) return;
    const close = panel.querySelector<HTMLButtonElement>("[data-close-drawer]");
    close?.focus({ preventScroll: true });
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (document.querySelector("dialog:modal")) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        setDrawer(null);
      } else if (event.key === "Tab") {
        const stops = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
          .filter((node) => !node.matches(":disabled") && node.getClientRects().length > 0);
        const first = stops[0];
        const last = stops.at(-1);
        const current = document.activeElement;
        if (event.shiftKey && (current === first || !panel.contains(current))) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && (current === last || !panel.contains(current))) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (document.querySelector("dialog:modal")) return;
      if (!panel.contains(event.target as Node)) close?.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [activeDrawer, id, modalSuspended]);

  function update(patch: Partial<Prefs>, save = true) {
    const next = { ...prefsRef.current, ...patch };
    prefsRef.current = next;
    setPrefs(next);
    if (save) {
      try { window.localStorage.setItem(key, JSON.stringify(next)); } catch { /* Optional storage. */ }
    }
  }

  const panels = { left, right };
  const expanded = {
    left: compact ? activeDrawer === "left" : !prefs.focusMode && !prefs.leftCollapsed,
    right: compact ? activeDrawer === "right" : !prefs.focusMode && !prefs.rightCollapsed,
  };
  const preferredWidth = (side: Side) => Math.min(prefs[`${side}Width`], limit);
  const separatorWidth = (side: Side) => expanded[side] ? HANDLE_WIDTH : 0;
  const css = {
    "--rw-left": `${expanded.left ? preferredWidth("left") : 0}px`,
    "--rw-right": `${expanded.right ? preferredWidth("right") : 0}px`,
    "--rw-left-handle": `${separatorWidth("left")}px`,
    "--rw-right-handle": `${separatorWidth("right")}px`,
  } as CSSProperties;

  function toggle(side: Side) {
    if (compact) {
      if (prefs.focusMode) update({ focusMode: false });
      setDrawer(activeDrawer === side ? null : side);
      return;
    }
    update({ focusMode: false, [`${side}Collapsed`]: expanded[side] });
  }

  return (
    <Workspace.Provider value={{
      panels, compact, expanded, id, prefs, limit,
      setWidth: (side, width, save) => update({ [`${side}Width`]: clamp(width, MIN_PANEL, MAX_PANEL) }, save),
      resetWidth: (side) => update({ [`${side}Width`]: panels[side].width }),
      closeDrawer: () => setDrawer(null),
    }}>
      <div className="radio-workspace" data-drawer={activeDrawer ?? undefined} ref={rootRef} style={css}>
        <div aria-label="Workspace panels" className="radio-workspace__toolbar" inert={!!activeDrawer} role="group">
          {SIDES.map((side) => {
            const label = panels[side].label;
            const action = `${expanded[side] ? "Hide" : "Show"} ${label}`;
            return (
              <button
                aria-controls={`${id}-${side}`}
                aria-expanded={expanded[side]}
                aria-label={action}
                className={`radio-workspace__toggle radio-workspace__toggle--${side}`}
                key={side}
                onClick={() => toggle(side)}
                ref={(node) => { openerRefs.current[side] = node; }}
                title={action}
                type="button"
              >
                <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25">
                  <rect x="1.75" y="3" width="12.5" height="10" rx="1.5" />
                  <path d={side === "left" ? "M6 3v10" : "M10 3v10"} />
                </svg>
                {label}
              </button>
            );
          })}
          <button
            aria-label="Focus mode"
            aria-pressed={prefs.focusMode}
            className="radio-workspace__toggle radio-workspace__focus"
            onClick={() => { setDrawer(null); update({ focusMode: !prefs.focusMode }); }}
            title={prefs.focusMode ? "Exit focus mode" : "Focus mode"}
            type="button"
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 5V2h3m6 0h3v3m0 6v3h-3m-6 0H2v-3" />
              <rect x="5.5" y="5.5" width="5" height="5" rx=".75" />
            </svg>
            <span>Focus</span>
          </button>
        </div>
        {children}
        {activeDrawer && <div aria-hidden="true" className="radio-workspace__backdrop" onClick={() => setDrawer(null)} />}
      </div>
    </Workspace.Provider>
  );
}

export function RadioWorkspaceMain({ children }: { children: ReactNode }) {
  const { compact, expanded } = useContext(Workspace)!;
  return <main className="radio-workspace__main" inert={compact && (expanded.left || expanded.right)}>{children}</main>;
}

export function RadioWorkspacePanel({ side, children }: { side: Side; children: ReactNode }) {
  const { panels, compact, expanded, id, prefs, limit, setWidth, resetWidth, closeDrawer } = useContext(Workspace)!;
  const panelId = `${id}-${side}`;
  const panelRef = useRef<HTMLElement>(null);
  const drag = useRef<{ pointer: number; x: number; original: number; width: number; moved: boolean } | null>(null);
  const { label } = panels[side];
  const direction = side === "left" ? 1 : -1;
  const currentWidth = Math.min(prefs[`${side}Width`], limit);
  const min = Math.min(MIN_PANEL, limit);
  const fit = (width: number) => clamp(width, min, limit);

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary || !panelRef.current) return;
    const width = panelRef.current.offsetWidth;
    drag.current = { pointer: event.pointerId, x: event.clientX, original: width, width, moved: false };
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || event.pointerId !== gesture.pointer) return;
    const delta = event.clientX - gesture.x;
    if (!gesture.moved && Math.abs(delta) < 3) return;
    gesture.moved = true;
    gesture.width = fit(gesture.original + direction * delta);
    setWidth(side, gesture.width, false);
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || event.pointerId !== gesture.pointer) return;
    drag.current = null;
    if (gesture.moved) setWidth(side, gesture.width, true);
  }

  function onResizeKey(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 40 : 16;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      setWidth(side, fit(currentWidth + direction * (event.key === "ArrowRight" ? step : -step)), true);
    } else if (event.key === "Home" || event.key === "End") {
      setWidth(side, event.key === "Home" ? min : limit, true);
    } else if (event.key === "Enter") {
      resetWidth(side);
    } else {
      return;
    }
    event.preventDefault();
  }

  return (
    <>
      <aside
        aria-label={label}
        aria-modal={compact && expanded[side] ? true : undefined}
        className={`radio-workspace__panel radio-workspace__panel--${side}`}
        hidden={!expanded[side]}
        id={panelId}
        ref={panelRef}
        role={compact && expanded[side] ? "dialog" : "complementary"}
      >
        <div className="radio-workspace__drawer-header">
          <span>{label}</span>
          <button aria-label={`Close ${label}`} data-close-drawer onClick={closeDrawer} type="button">
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><path d="m4 4 8 8m0-8-8 8" /></svg>
          </button>
        </div>
        <div className="radio-workspace__panel-body">{children}</div>
      </aside>
      <div
        aria-controls={panelId}
        aria-label={`Resize ${label}`}
        aria-orientation="vertical"
        aria-valuemax={limit}
        aria-valuemin={min}
        aria-valuenow={currentWidth}
        className={`radio-workspace__handle radio-workspace__handle--${side}`}
        hidden={compact || !expanded[side]}
        onDoubleClick={() => resetWidth(side)}
        onKeyDown={onResizeKey}
        onLostPointerCapture={finishDrag}
        onPointerCancel={finishDrag}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishDrag}
        role="separator"
        tabIndex={0}
        title={`Resize ${label} · Double-click or Enter to reset`}
      />
    </>
  );
}
