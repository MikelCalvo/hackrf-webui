"use client";

import { parseFrequencyMhz } from "@/lib/frequency-input";

import Link from "next/link";
import dynamic from "next/dynamic";
import {
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import {
  buildCustomStation,
  compareText,
  hydrateCountryShard,
  sortStations,
} from "@/lib/catalog";
import { apiFetch, appendApiToken } from "@/lib/api-client";
import { deriveRuntimeSummary, type RuntimeDiagnostics, type RuntimeSummary } from "@/lib/runtime-diagnostics";
import { LocationModal } from "@/components/location-modal";
import { SpectrumDock } from "@/components/spectrum-dock";
import { SettingsModule } from "@/components/settings";
import {
  CLS_BTN_GHOST,
  CLS_BTN_PRIMARY,
  CLS_INPUT,
  Spinner,
  cx,
} from "@/components/module-ui";
import {
  buildCatalogScopeFilters,
  buildCatalogScopeLabel,
  buildSourceModeLabel,
  createEmptyStoredAppLocation,
  readStoredAppLocation,
  resolveAppLocation,
  writeStoredAppLocation,
} from "@/lib/location";
import {
  APP_MODULES,
  getCookieHeaderForModule,
  isAppModuleId,
  LAST_MODULE_STORAGE_KEY,
  type AppModuleId,
  type AppViewId,
} from "@/lib/modules";
import { DEFAULT_APP_SETTINGS, type AppSettings } from "@/lib/settings";
import type {
  CatalogCountryShard,
  CatalogData,
  CatalogManifest,
  CustomStationDraft,
  FmStation,
  GpsdSnapshot,
  HardwareStatus,
  StoredAppLocation,
} from "@/lib/types";

const STORAGE_KEY = "hackrf-webui.custom-stations.v1";
const STATION_ROW_HEIGHT = 76;
const STATION_LIST_OVERSCAN = 10;
type LocationOption = { id: string; label: string; count: number };
type CountryOption = LocationOption & { regionId: string };

type LoadedCountryCatalog = {
  catalog: CatalogData;
  shard: CatalogCountryShard;
};

const DEFAULT_DRAFT: CustomStationDraft = {
  name: "",
  freqMhz: "",
  country: "",
  city: "",
  description: "",
};

const numberFormatter = new Intl.NumberFormat("en");

function ModulePanelLoading({ label }: { label: string }) {
  return (
    <div className="flex flex-1 items-center justify-center p-8 text-center">
      <div className="space-y-3">
        <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-white/10 bg-white/[0.03]">
          <Spinner />
        </div>
        <p className="text-sm text-[var(--muted)]">Loading {label}...</p>
      </div>
    </div>
  );
}

const PmrModule = dynamic(
  () => import("@/components/pmr").then((mod) => mod.PmrModule),
  {
    ssr: false,
    loading: () => <ModulePanelLoading label="PMR" />,
  },
);

const AisModule = dynamic(
  () => import("@/components/ais").then((mod) => mod.AisModule),
  {
    ssr: false,
    loading: () => <ModulePanelLoading label="AIS" />,
  },
);

const AdsbModule = dynamic(
  () => import("@/components/adsb").then((mod) => mod.AdsbModule),
  {
    ssr: false,
    loading: () => <ModulePanelLoading label="ADS-B" />,
  },
);

const AirbandModule = dynamic(
  () => import("@/components/airband").then((mod) => mod.AirbandModule),
  {
    ssr: false,
    loading: () => <ModulePanelLoading label="AIRBAND" />,
  },
);

const MaritimeModule = dynamic(
  () => import("@/components/maritime").then((mod) => mod.MaritimeModule),
  {
    ssr: false,
    loading: () => <ModulePanelLoading label="MARITIME" />,
  },
);

const SigintModule = dynamic(
  () => import("@/components/sigint").then((mod) => mod.SigintModule),
  {
    ssr: false,
    loading: () => <ModulePanelLoading label="SIGINT" />,
  },
);

const MorseModule = dynamic(
  () => import("@/components/morse").then((mod) => mod.MorseModule),
  {
    ssr: false,
    loading: () => <ModulePanelLoading label="MORSE" />,
  },
);

function formatCount(value: number): string {
  return numberFormatter.format(value);
}

function formatGeoPoint(
  point: { latitude: number; longitude: number } | null,
  digits = 5,
): string | null {
  if (!point) {
    return null;
  }

  return `${point.latitude.toFixed(digits)}, ${point.longitude.toFixed(digits)}`;
}

function buildStreamUrl(
  station: FmStation,
  controls: { lna: number; vga: number; audioGain: number },
): string {
  const params = new URLSearchParams({
    stationId: station.id,
    label: station.name,
    freqMHz: String(station.freqMhz),
    lna: String(controls.lna),
    vga: String(controls.vga),
    audioGain: String(controls.audioGain),
    t: String(Date.now()),
  });

  return appendApiToken(`/api/stream?${params.toString()}`);
}

function buildRetuneUrl(station: FmStation): string {
  const params = new URLSearchParams({
    stationId: station.id,
    label: station.name,
    freqMHz: String(station.freqMhz),
  });
  return appendApiToken(`/api/stream?${params.toString()}`);
}

function normalizeStationLabel(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .toLowerCase();
}

function resolvePlayingStationId(
  stations: FmStation[],
  activeStream: HardwareStatus["activeStream"],
): string | null {
  if (!activeStream || activeStream.demodMode !== "wfm" || activeStream.phase !== "running") {
    return null;
  }

  return resolveStationId(stations, activeStream.label, activeStream.freqHz);
}

function resolvePendingStationId(
  stations: FmStation[],
  activeStream: HardwareStatus["activeStream"],
): string | null {
  if (
    !activeStream
    || activeStream.demodMode !== "wfm"
    || activeStream.phase !== "retuning"
    || activeStream.pendingLabel === null
    || activeStream.pendingFreqHz === null
  ) {
    return null;
  }

  return resolveStationId(stations, activeStream.pendingLabel, activeStream.pendingFreqHz);
}

function resolveStationId(
  stations: FmStation[],
  label: string,
  freqHz: number,
): string | null {
  if (!label) {
    return null;
  }

  const normalizedLabel = normalizeStationLabel(label);

  const exact = stations.find(
    (station) =>
      Math.round(station.freqMhz * 1_000_000) === freqHz
      && station.name === label,
  );
  if (exact) {
    return exact.id;
  }

  const normalizedExact = stations.find(
    (station) =>
      Math.round(station.freqMhz * 1_000_000) === freqHz
      && normalizeStationLabel(station.name) === normalizedLabel,
  );
  if (normalizedExact) {
    return normalizedExact.id;
  }

  const labelMatch = stations.find(
    (station) =>
      station.name === label
      && Math.abs(Math.round(station.freqMhz * 1_000_000) - freqHz) <= 5_000,
  );
  if (labelMatch) {
    return labelMatch.id;
  }

  const normalizedLabelMatch = stations.find(
    (station) =>
      normalizeStationLabel(station.name) === normalizedLabel
      && Math.abs(Math.round(station.freqMhz * 1_000_000) - freqHz) <= 5_000,
  );
  if (normalizedLabelMatch) {
    return normalizedLabelMatch.id;
  }

  const frequencyMatch = stations.find(
    (station) => Math.abs(Math.round(station.freqMhz * 1_000_000) - freqHz) <= 5_000,
  );
  return frequencyMatch?.id ?? null;
}

function buildFmSpectrumMarkers(
  stations: FmStation[],
  centerFreqHz: number | null,
  playingStationId: string | null,
): Array<{ freqHz: number; label: string; tone?: "accent" | "muted" | "danger" }> {
  if (centerFreqHz === null) {
    return [];
  }

  const nearby = stations
    .filter((station) => Math.abs(Math.round(station.freqMhz * 1_000_000) - centerFreqHz) <= 1_600_000)
    .sort((left, right) => {
      const leftDistance = Math.abs(Math.round(left.freqMhz * 1_000_000) - centerFreqHz);
      const rightDistance = Math.abs(Math.round(right.freqMhz * 1_000_000) - centerFreqHz);
      if (leftDistance !== rightDistance) {
        return leftDistance - rightDistance;
      }
      return left.freqMhz - right.freqMhz;
    });

  const unique = new Map<number, { freqHz: number; label: string; tone?: "accent" | "muted" | "danger" }>();
  for (const station of nearby) {
    const freqHz = Math.round(station.freqMhz * 1_000_000);
    if (unique.has(freqHz)) {
      continue;
    }
    unique.set(freqHz, {
      freqHz,
      label: station.name,
      tone: station.id === playingStationId ? "accent" : "muted",
    });
  }

  return Array.from(unique.values()).sort((left, right) => left.freqHz - right.freqHz);
}

function downloadCustomStations(stations: FmStation[]): void {
  const blob = new Blob([JSON.stringify(stations, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "hackrf-webui-custom-stations.json";
  anchor.click();
  URL.revokeObjectURL(url);
}

function hwTone(state: HardwareStatus["state"] | "unknown") {
  if (state === "connected") {
    return {
      badge: "border-emerald-400/30 bg-emerald-400/10 text-emerald-300",
      dot: "bg-emerald-400",
      pulse: true,
    };
  }

  if (state === "disconnected") {
    return {
      badge: "border-amber-400/30 bg-amber-400/10 text-amber-300",
      dot: "bg-amber-400",
      pulse: false,
    };
  }

  if (state !== "unknown") {
    return {
      badge: "border-rose-400/30 bg-rose-400/10 text-rose-300",
      dot: "bg-rose-400",
      pulse: false,
    };
  }

  return {
    badge: "border-white/10 bg-white/[0.04] text-[var(--muted-strong)]",
    dot: "bg-slate-500",
    pulse: false,
  };
}

function mergeLocationOption(
  map: Map<string, LocationOption>,
  option: LocationOption,
): void {
  const existing = map.get(option.id);
  if (existing) {
    existing.count += option.count;
    return;
  }

  map.set(option.id, { ...option });
}

function buildRegionOptions(
  manifest: CatalogManifest,
  customStations: FmStation[],
): LocationOption[] {
  const regionsById = new Map(manifest.regions.map((region) => [region.id, region]));
  const options = new Map<string, LocationOption>();

  for (const country of manifest.countries) {
    const region = regionsById.get(country.regionId);
    if (!region) {
      continue;
    }

    mergeLocationOption(options, {
      id: region.id,
      label: region.name,
      count: country.stationCount,
    });
  }

  for (const station of customStations) {
    mergeLocationOption(options, {
      id: station.location.regionId,
      label: station.location.regionName,
      count: 1,
    });
  }

  return [...options.values()].sort((left, right) => compareText(left.label, right.label));
}

function buildCountryOptions(
  manifest: CatalogManifest,
  activeRegion: string,
  customStations: FmStation[],
): CountryOption[] {
  const options = new Map<string, CountryOption>();

  for (const country of manifest.countries) {
    if (activeRegion !== "all" && country.regionId !== activeRegion) {
      continue;
    }

    options.set(country.id, {
      id: country.id,
      label: country.name,
      count: country.stationCount,
      regionId: country.regionId,
    });
  }

  for (const station of customStations) {
    if (activeRegion !== "all" && station.location.regionId !== activeRegion) {
      continue;
    }

    const existing = options.get(station.location.countryId);
    if (existing) {
      existing.count += 1;
      continue;
    }

    options.set(station.location.countryId, {
      id: station.location.countryId,
      label: station.location.countryName,
      count: 1,
      regionId: station.location.regionId,
    });
  }

  return [...options.values()].sort((left, right) => compareText(left.label, right.label));
}

function buildCityOptions(
  shard: CatalogCountryShard | null,
  activeCountry: string,
  customStations: FmStation[],
): LocationOption[] {
  const options = new Map<string, LocationOption>();

  if (shard) {
    for (const city of shard.cities) {
      options.set(city.id, {
        id: city.id,
        label: city.name,
        count: city.stationCount,
      });
    }
  }

  if (activeCountry === "all") {
    return [...options.values()].sort((left, right) => compareText(left.label, right.label));
  }

  for (const station of customStations) {
    if (station.location.countryId !== activeCountry) {
      continue;
    }

    mergeLocationOption(options, {
      id: station.location.cityId,
      label: station.location.cityName,
      count: 1,
    });
  }

  return [...options.values()].sort((left, right) => compareText(left.label, right.label));
}

function matchesStationSearch(station: FmStation, query: string): boolean {
  if (!query) {
    return true;
  }

  if (parseFrequencyMhz(query.replace(/\s*mhz$/i, "")) === station.freqMhz) return true;

  return [
    station.name,
    station.location.cityName,
    station.location.countryName,
    station.location.regionName,
    station.description,
    ...station.tags,
  ]
    .join(" ")
    .toLowerCase()
    .includes(query);
}

async function fetchHardwareStatus(): Promise<HardwareStatus> {
  const res = await apiFetch("/api/hardware", { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  return (await res.json()) as HardwareStatus;
}

async function fetchGpsdStatus(): Promise<GpsdSnapshot> {
  const res = await apiFetch("/api/location/gpsd", { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  return (await res.json()) as GpsdSnapshot;
}

async function fetchRuntimeDiagnostics(signal?: AbortSignal): Promise<RuntimeDiagnostics> {
  const response = await apiFetch("/api/runtime/diagnostics", { cache: "no-store", signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as RuntimeDiagnostics;
}

function SpeakerIcon({ volume }: { volume: number }) {
  if (volume === 0) {
    return (
      <svg
        fill="none"
        height="14"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2"
        viewBox="0 0 24 24"
        width="14"
      >
        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
        <line x1="23" x2="17" y1="9" y2="15" />
        <line x1="17" x2="23" y1="9" y2="15" />
      </svg>
    );
  }

  if (volume < 0.5) {
    return (
      <svg
        fill="none"
        height="14"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2"
        viewBox="0 0 24 24"
        width="14"
      >
        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
        <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
      </svg>
    );
  }

  return (
    <svg
      fill="none"
      height="14"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
      width="14"
    >
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07" />
    </svg>
  );
}

function VolumeControl({
  volume,
  onChange,
}: {
  volume: number;
  onChange: (value: number) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div
      className="flex items-center gap-2"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/8 text-[var(--muted)] transition hover:border-white/16 hover:text-[var(--foreground)]"
        onClick={() => onChange(volume === 0 ? 1 : 0)}
        title={volume === 0 ? "Unmute" : "Mute"}
        type="button"
      >
        <SpeakerIcon volume={volume} />
      </button>

      <div
        style={{
          width: open ? "5rem" : 0,
          height: "20px",
          overflow: "hidden",
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          opacity: open ? 1 : 0,
          transition: "width 0.2s ease-out, opacity 0.15s ease-out",
          pointerEvents: open ? "auto" : "none",
        }}
      >
        <input
          className="rf-slider"
          max={1}
          min={0}
          step={0.02}
          style={{ width: "5rem", flexShrink: 0 }}
          type="range"
          value={volume}
          onChange={(event) => onChange(Number.parseFloat(event.target.value))}
        />
      </div>
    </div>
  );
}

function ModuleIcon({ id }: { id: string }) {
  if (id === "sigint") {
    return (
      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4" viewBox="0 0 16 16">
        <circle cx="8" cy="8" r="5.5" />
        <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
        <path d="M8 1.5V4" />
        <path d="M8 12V14.5" />
        <path d="M1.5 8H4" />
        <path d="M12 8H14.5" />
      </svg>
    );
  }
  if (id === "morse") {
    return (
      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 16 16">
        <circle cx="3" cy="8" fill="currentColor" r="1.2" stroke="none" />
        <circle cx="7" cy="8" fill="currentColor" r="1.2" stroke="none" />
        <path d="M10.5 8h3" />
        <path d="M10.5 5.5h3" opacity=".55" />
        <path d="M10.5 10.5h3" opacity=".55" />
      </svg>
    );
  }
  if (id === "fm") {
    // Classic radio receiver
    return (
      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4" viewBox="0 0 16 16">
        <rect height="8" rx="1" width="13" x="1.5" y="6" />
        <line x1="5" x2="12" y1="3.5" y2="6" />
        <circle cx="11.5" cy="10" r="1.8" />
        <rect height="3.5" rx="0.5" width="4.5" x="2.5" y="7.5" />
      </svg>
    );
  }
  if (id === "pmr") {
    // Walkie-talkie
    return (
      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4" viewBox="0 0 16 16">
        <rect height="10" rx="1" width="6" x="5" y="4" />
        <line x1="8" x2="8" y1="1.5" y2="4" />
        <line x1="6.5" x2="9.5" y1="8" y2="8" />
        <circle cx="8" cy="11.5" fill="currentColor" r="1.1" stroke="none" />
      </svg>
    );
  }
  if (id === "adsb") {
    // Airplane (top-down)
    return (
      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4" viewBox="0 0 16 16">
        <line x1="8" x2="8" y1="2.5" y2="13.5" />
        <path d="M3.5 7.5L8 6l4.5 1.5" />
        <path d="M5.5 11.5L8 10.5l2.5 1" />
      </svg>
    );
  }
  if (id === "ais") {
    // Sailboat side view: mast, triangular sail, curved hull
    return (
      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4" viewBox="0 0 16 16">
        <line x1="7" x2="7" y1="2" y2="11" />
        <path d="M7 2.5L13 11H7Z" />
        <path d="M1.5 11L14 11L12.5 13.5Q8 16 3.5 13.5Z" />
      </svg>
    );
  }
  if (id === "airband") {
    // ATC control tower
    return (
      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4" viewBox="0 0 16 16">
        <line x1="8" x2="8" y1="1" y2="5" />
        <rect height="4" rx="1" width="7" x="4.5" y="5" />
        <path d="M5.5 9l-2 5h9l-2-5" />
        <line x1="4" x2="12" y1="11.5" y2="11.5" />
      </svg>
    );
  }
  if (id === "maritime") {
    // Anchor
    return (
      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4" viewBox="0 0 16 16">
        <circle cx="8" cy="2.75" r="1.25" />
        <line x1="8" x2="8" y1="4" y2="11.5" />
        <path d="M4 7.5H12" />
        <path d="M4 8C4 11 5.75 13.75 8 13.75C10.25 13.75 12 11 12 8" />
        <path d="M6 11.75L3.5 9.5" />
        <path d="M10 11.75L12.5 9.5" />
      </svg>
    );
  }
  return null;
}

export function Dashboard({
  activeModule,
  manifest,
}: {
  activeModule: AppViewId;
  manifest: CatalogManifest;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const cacheRef = useRef<Record<string, LoadedCountryCatalog>>({});
  const pendingLoadsRef = useRef<Map<string, Promise<LoadedCountryCatalog | null>>>(
    new Map(),
  );

  const [customStations, setCustomStations] = useState<FmStation[]>(() => {
    if (activeModule !== "fm") {
      return [];
    }

    if (typeof window === "undefined") {
      return [];
    }

    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return [];
    }

    try {
      const parsed = JSON.parse(raw) as FmStation[];
      return Array.isArray(parsed) ? sortStations(parsed) : [];
    } catch {
      return [];
    }
  });
  const [loadedCountries, setLoadedCountries] = useState<Record<string, LoadedCountryCatalog>>(
    {},
  );
  const [appLocation, setAppLocation] = useState<StoredAppLocation>(
    () => createEmptyStoredAppLocation(),
  );
  const [locationReady, setLocationReady] = useState(false);
  const [locationModalOpen, setLocationModalOpen] = useState(false);
  const [gpsd, setGpsd] = useState<GpsdSnapshot | null>(null);
  const [gpsdLoading, setGpsdLoading] = useState(false);
  const [gpsdError, setGpsdError] = useState("");
  const gpsdRequestInFlightRef = useRef<Promise<GpsdSnapshot | null> | null>(null);
  const hardwareRequestInFlightRef = useRef<Promise<HardwareStatus | null> | null>(null);
  const activeModuleRef = useRef<AppModuleId>(isAppModuleId(activeModule) ? activeModule : "fm");
  const fmRequestSeqRef = useRef(0);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query.trim().toLowerCase());
  const [regionFilter, setRegionFilter] = useState("all");
  const [countryFilter, setCountryFilter] = useState("all");
  const [cityFilter, setCityFilter] = useState("all");
  const [selectedId, setSelectedId] = useState("");
  const [transientStation, setTransientStation] = useState<FmStation | null>(null);
  const [pendingScrollId, setPendingScrollId] = useState<string | null>(null);
  const [hardware, setHardware] = useState<HardwareStatus | null>(null);
  const [hardwareError, setHardwareError] = useState("");
  const [runtimeSummary, setRuntimeSummary] = useState<RuntimeSummary | null>(null);
  const [runtimeSummaryError, setRuntimeSummaryError] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [streamError, setStreamError] = useState("");
  const [draft, setDraft] = useState<CustomStationDraft>(DEFAULT_DRAFT);
  const [showAdd, setShowAdd] = useState(false);
  const [controls, setControls] = useState({ lna: 24, vga: 20, audioGain: 1.0 });
  const [volume, setVolume] = useState(1);
  const [startingStationId, setStartingStationId] = useState<string | null>(null);
  const [loadingCountryId, setLoadingCountryId] = useState<string | null>(null);
  const [listHeight, setListHeight] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [receiverSettings, setReceiverSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const sidebarSettings = receiverSettings.sidebar;
  const isFmModule = activeModule === "fm";

  useEffect(() => {
    if (isAppModuleId(activeModule)) activeModuleRef.current = activeModule;
  }, [activeModule]);

  useEffect(() => {
    let cancelled = false;
    apiFetch("/api/settings", { cache: "no-store" })
      .then(async (response) => response.ok ? await response.json() as { snapshot: { values: AppSettings } } : null)
      .then((payload) => {
        if (!cancelled && payload) setReceiverSettings(payload.snapshot.values);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const diagnostics = await fetchRuntimeDiagnostics();
        if (cancelled) return;
        setRuntimeSummary(deriveRuntimeSummary(diagnostics));
        setRuntimeSummaryError(false);
      } catch {
        if (!cancelled) setRuntimeSummaryError(true);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const countriesById = useMemo(
    () => new Map(manifest.countries.map((country) => [country.id, country])),
    [manifest.countries],
  );

  const lookupCatalog = useMemo(
    () => ({ regions: manifest.regions, countries: manifest.countries }),
    [manifest.countries, manifest.regions],
  );
  const resolvedLocation = useMemo(
    () => resolveAppLocation(locationReady ? appLocation : null, gpsd),
    [appLocation, gpsd, locationReady],
  );

  function applyCatalogScopeToFilters(location: StoredAppLocation): void {
    const nextFilters = buildCatalogScopeFilters(location.catalogScope);
    startTransition(() => {
      setRegionFilter(nextFilters.regionFilter);
      setCountryFilter(nextFilters.countryFilter);
      setCityFilter(nextFilters.cityFilter);
      setQuery("");
    });
  }

  useEffect(() => {
    if (!isAppModuleId(activeModule)) return;
    try {
      window.localStorage.setItem(LAST_MODULE_STORAGE_KEY, activeModule);
    } catch {
      // Ignore local persistence failures.
    }

    document.cookie = getCookieHeaderForModule(activeModule);
  }, [activeModule]);

  useEffect(() => {
    const stored = readStoredAppLocation();
    if (stored) {
      setAppLocation(stored);
      if (stored.configured) {
        applyCatalogScopeToFilters(stored);
      }
      setLocationModalOpen(false);
    } else {
      setAppLocation(createEmptyStoredAppLocation());
      setLocationModalOpen(true);
    }

    setLocationReady(true);
  }, []);

  useEffect(() => {
    if (!locationReady || appLocation.sourceMode !== "gpsd" || locationModalOpen) {
      return;
    }

    let cancelled = false;

    const pollGpsd = async (showLoading: boolean) => {
      if (showLoading) {
        setGpsdLoading(true);
      }

      if (gpsdRequestInFlightRef.current) {
        if (showLoading) {
          setGpsdLoading(false);
        }
        return;
      }

      const task = (async () => {
        try {
          const snapshot = await fetchGpsdStatus();
          if (cancelled) {
            return null;
          }

          setGpsd(snapshot);
          setGpsdError("");
          return snapshot;
        } catch (error) {
          if (!cancelled) {
            setGpsdError(
              error instanceof Error ? error.message : "Could not read GPSD status.",
            );
          }
          return null;
        } finally {
          gpsdRequestInFlightRef.current = null;
          if (!cancelled && showLoading) {
            setGpsdLoading(false);
          }
        }
      })();

      gpsdRequestInFlightRef.current = task;
      await task;
    };

    void pollGpsd(true);
    const timer = window.setInterval(() => void pollGpsd(false), 5_000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [appLocation.sourceMode, locationModalOpen, locationReady]);

  useEffect(() => {
    if (isFmModule) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(customStations));
  }, [customStations, isFmModule]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = volume;
    }
  }, [volume]);

  const refreshHardware = useCallback(async (): Promise<void> => {
    if (hardwareRequestInFlightRef.current) {
      await hardwareRequestInFlightRef.current;
      return;
    }

    const task = (async () => {
      try {
        const snapshot = await fetchHardwareStatus();
        setHardware(snapshot);
        setHardwareError("");
        return snapshot;
      } catch (error) {
        setHardwareError(
          error instanceof Error ? error.message : "Could not read HackRF status.",
        );
        return null;
      } finally {
        hardwareRequestInFlightRef.current = null;
      }
    })();

    hardwareRequestInFlightRef.current = task;
    await task;
  }, []);

  const refreshGpsd = useCallback(async (): Promise<void> => {
    if (gpsdRequestInFlightRef.current) {
      await gpsdRequestInFlightRef.current;
      return;
    }

    setGpsdLoading(true);
    const task = (async () => {
      try {
        const snapshot = await fetchGpsdStatus();
        setGpsd(snapshot);
        setGpsdError("");
        return snapshot;
      } catch (error) {
        setGpsdError(
          error instanceof Error ? error.message : "Could not read GPSD status.",
        );
        return null;
      } finally {
        gpsdRequestInFlightRef.current = null;
        setGpsdLoading(false);
      }
    })();

    gpsdRequestInFlightRef.current = task;
    await task;
  }, []);

  function stopListening(): void {
    const audio = audioRef.current;
    if (!audio) {
      return;
    }

    fmRequestSeqRef.current += 1;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    setStartingStationId(null);
    void apiFetch(appendApiToken("/api/stream"), {
      method: "DELETE",
      keepalive: true,
      cache: "no-store",
    }).finally(() => void refreshHardware());
  }

  function resetFilters(): void {
    startTransition(() => {
      setQuery("");
      setCityFilter("all");
      if (countryFilter === "all") {
        setRegionFilter("all");
      }
    });
  }

  const loadCountryCatalog = useCallback(async (countryId: string): Promise<LoadedCountryCatalog | null> => {
    if (cacheRef.current[countryId]) {
      return cacheRef.current[countryId];
    }

    const pending = pendingLoadsRef.current.get(countryId);
    if (pending) {
      return pending;
    }

    const task = (async () => {
      setLoadingCountryId(countryId);
      setCatalogError("");

      try {
        const response = await fetch(`/catalog/countries/${countryId}.json`, {
          cache: "force-cache",
        });
        if (!response.ok) {
          throw new Error(`Failed to load ${countryId} catalog shard (${response.status}).`);
        }

        const shard = (await response.json()) as CatalogCountryShard;
        const loaded = {
          catalog: hydrateCountryShard(manifest, shard),
          shard,
        };

        cacheRef.current[countryId] = loaded;
        setLoadedCountries((current) => ({ ...current, [countryId]: loaded }));
        return loaded;
      } catch (error) {
        setCatalogError(
          error instanceof Error
            ? error.message
            : "Could not load the selected country catalog.",
        );
        return null;
      } finally {
        pendingLoadsRef.current.delete(countryId);
        setLoadingCountryId((current) => (current === countryId ? null : current));
      }
    })();

    pendingLoadsRef.current.set(countryId, task);
    return task;
  }, [manifest]);

  const ensureCountryLoaded = useEffectEvent(
    async (countryId: string): Promise<LoadedCountryCatalog | null> =>
      loadCountryCatalog(countryId),
  );

  const loadCountryShard = useCallback(
    async (countryId: string): Promise<CatalogCountryShard | null> => {
      const loaded = await loadCountryCatalog(countryId);
      return loaded?.shard ?? null;
    },
    [loadCountryCatalog],
  );

  useEffect(() => {
    if (!isFmModule) {
      return;
    }

    if (countryFilter === "all") {
      return;
    }

    void ensureCountryLoaded(countryFilter);
  }, [countryFilter, isFmModule]);

  useEffect(() => {
    let dead = false;
    let timer: number | null = null;
    const audio = audioRef.current;

    const nextPollDelayMs = (): number => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return 30_000;
      }

      const moduleId = activeModuleRef.current;
      if (moduleId === "fm") {
        return 4_000;
      }
      if (moduleId === "pmr" || moduleId === "airband" || moduleId === "maritime") {
        return 30_000;
      }
      return 10_000;
    };

    const poll = async () => {
      try {
        await refreshHardware();
      } finally {
        if (!dead) {
          timer = window.setTimeout(() => void poll(), nextPollDelayMs());
        }
      }
    };

    void poll();

    return () => {
      dead = true;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      if (audio) {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      }
    };
  }, [refreshHardware]);

  useEffect(() => {
    if (!isFmModule) {
      return;
    }

    const listNode = listRef.current;
    if (!listNode) {
      return;
    }

    const syncMetrics = () => {
      setScrollTop(listNode.scrollTop);
      setListHeight(listNode.clientHeight);
    };

    syncMetrics();
    listNode.addEventListener("scroll", syncMetrics, { passive: true });

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => syncMetrics())
        : null;
    resizeObserver?.observe(listNode);
    window.addEventListener("resize", syncMetrics);

    return () => {
      listNode.removeEventListener("scroll", syncMetrics);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", syncMetrics);
    };
  }, [isFmModule]);

  const regionOptions = useMemo(
    () => (isFmModule ? buildRegionOptions(manifest, customStations) : []),
    [customStations, isFmModule, manifest],
  );
  const activeRegion =
    regionFilter === "all" || regionOptions.some((region) => region.id === regionFilter)
      ? regionFilter
      : "all";

  const countryOptions = useMemo(
    () => (isFmModule ? buildCountryOptions(manifest, activeRegion, customStations) : []),
    [activeRegion, customStations, isFmModule, manifest],
  );
  const activeCountry =
    countryFilter === "all" || countryOptions.some((country) => country.id === countryFilter)
      ? countryFilter
      : "all";

  const activeCountrySummary =
    activeCountry === "all" ? null : countriesById.get(activeCountry) ?? null;
  const activeCountryData =
    activeCountry === "all" ? null : loadedCountries[activeCountry] ?? null;
  const cityOptions = useMemo(
    () => (isFmModule ? buildCityOptions(activeCountryData?.shard ?? null, activeCountry, customStations) : []),
    [activeCountry, activeCountryData, customStations, isFmModule],
  );
  const activeCity =
    cityFilter === "all" || cityOptions.some((city) => city.id === cityFilter)
      ? cityFilter
      : "all";

  const allStations = useMemo(() => {
    if (!isFmModule) {
      return [];
    }

    const scopedCustomStations =
      activeCountry === "all"
        ? customStations
        : customStations.filter((station) => station.location.countryId === activeCountry);
    const loadedStations = activeCountryData?.catalog.stations ?? [];
    const transientStations =
      transientStation && (activeCountry === "all" || transientStation.location.countryId === activeCountry)
        ? [transientStation]
        : [];

    return sortStations([...scopedCustomStations, ...loadedStations, ...transientStations]);
  }, [activeCountry, activeCountryData, customStations, isFmModule, transientStation]);

  const knownStations = useMemo(() => {
    if (!isFmModule) {
      return [];
    }

    return [
      ...customStations,
      ...Object.values(loadedCountries).flatMap((country) => country.catalog.stations),
      ...(transientStation ? [transientStation] : []),
    ];
  }, [customStations, isFmModule, loadedCountries, transientStation]);
  const visible = useMemo(() => {
    if (!isFmModule) {
      return [];
    }

    return allStations.filter((station) => {
      if (activeRegion !== "all" && station.location.regionId !== activeRegion) {
        return false;
      }
      if (activeCountry !== "all" && station.location.countryId !== activeCountry) {
        return false;
      }
      if (activeCity !== "all" && station.location.cityId !== activeCity) {
        return false;
      }

      return matchesStationSearch(station, deferredQuery);
    });
  }, [activeCity, activeCountry, activeRegion, allStations, deferredQuery, isFmModule]);

  const actualPlayingId = useMemo(
    () =>
      !isFmModule
        ? null
        :
      resolvePlayingStationId(visible, hardware?.activeStream ?? null)
      ?? resolvePlayingStationId(allStations, hardware?.activeStream ?? null)
      ?? resolvePlayingStationId(knownStations, hardware?.activeStream ?? null),
    [allStations, hardware?.activeStream, isFmModule, knownStations, visible],
  );
  const pendingPlayingId = useMemo(
    () =>
      !isFmModule
        ? null
        :
      resolvePendingStationId(visible, hardware?.activeStream ?? null)
      ?? resolvePendingStationId(allStations, hardware?.activeStream ?? null)
      ?? resolvePendingStationId(knownStations, hardware?.activeStream ?? null),
    [allStations, hardware?.activeStream, isFmModule, knownStations, visible],
  );

  const selected = !isFmModule
    ? null
    : visible.find((station) => station.id === selectedId) ||
      visible[0] ||
      allStations.find((station) => station.id === selectedId) ||
      knownStations.find((station) => station.id === selectedId) ||
      allStations[0] ||
      null;

  useEffect(() => {
    if (!isFmModule) {
      return;
    }

    if (selectedId && knownStations.some((station) => station.id === selectedId)) {
      return;
    }

    const fallback = visible[0] ?? allStations[0] ?? knownStations[0] ?? null;
    if (fallback) {
      setSelectedId(fallback.id);
      return;
    }

    if (selectedId) {
      setSelectedId("");
    }
  }, [allStations, isFmModule, knownStations, selectedId, visible]);

  useEffect(() => {
    if (!isFmModule) {
      return;
    }

    if (pendingScrollId) {
      return;
    }

    const listNode = listRef.current;
    if (!listNode) {
      return;
    }

    listNode.scrollTo({ top: 0, behavior: "auto" });
    setScrollTop(0);
  }, [activeCity, activeCountry, activeRegion, deferredQuery, isFmModule, pendingScrollId]);

  useEffect(() => {
    if (!isFmModule) {
      return;
    }

    if (!pendingScrollId) {
      return;
    }

    const index = visible.findIndex((station) => station.id === pendingScrollId);
    if (index < 0) {
      return;
    }

    const listNode = listRef.current;
    if (listNode) {
      listNode.scrollTo({
        top: index * STATION_ROW_HEIGHT,
        behavior: "smooth",
      });
    }

    setSelectedId(pendingScrollId);
    setPendingScrollId(null);
  }, [isFmModule, pendingScrollId, visible]);

  const windowedRange = useMemo(() => {
    if (visible.length === 0) {
      return { start: 0, end: 0 };
    }

    const viewportHeight = listHeight || 640;
    const start = Math.max(
      0,
      Math.floor(scrollTop / STATION_ROW_HEIGHT) - STATION_LIST_OVERSCAN,
    );
    const end = Math.min(
      visible.length,
      Math.ceil((scrollTop + viewportHeight) / STATION_ROW_HEIGHT) + STATION_LIST_OVERSCAN,
    );

    return { start, end };
  }, [listHeight, scrollTop, visible.length]);

  const windowedStations = visible.slice(windowedRange.start, windowedRange.end);
  const topSpacerHeight = windowedRange.start * STATION_ROW_HEIGHT;
  const bottomSpacerHeight =
    (visible.length - windowedRange.end) * STATION_ROW_HEIGHT;

  useEffect(() => {
    if (!isFmModule) {
      return;
    }

    if (
      startingStationId
      && actualPlayingId === startingStationId
      && hardware?.activeStream?.demodMode === "wfm"
      && hardware.activeStream.phase === "running"
      && hardware.activeStream.pendingFreqHz === null
      && hardware.activeStream.pendingLabel === null
    ) {
      setStartingStationId(null);
    }
  }, [actualPlayingId, hardware?.activeStream, isFmModule, startingStationId]);

  function focusPlayingStation(): void {
    if (!actualPlayingId) {
      return;
    }

    const station = knownStations.find((candidate) => candidate.id === actualPlayingId);
    if (!station) {
      return;
    }

    startTransition(() => {
      setQuery("");
      setRegionFilter(station.location.regionId);
      setCountryFilter(station.location.countryId);
      setCityFilter(station.location.cityId);
      setSelectedId(station.id);
    });

    setPendingScrollId(station.id);
  }

  function handleLocationSave(location: StoredAppLocation): void {
    writeStoredAppLocation(location);
    setAppLocation(location);
    applyCatalogScopeToFilters(location);
    setLocationModalOpen(false);
  }

  function handleLocationSkip(): void {
    const skippedLocation = {
      ...createEmptyStoredAppLocation(),
      updatedAt: new Date().toISOString(),
    };
    writeStoredAppLocation(skippedLocation);
    setAppLocation(skippedLocation);
    setLocationModalOpen(false);
  }

  async function startListening(station: FmStation | null): Promise<void> {
    if (!station || !audioRef.current) {
      return;
    }

    const requestId = ++fmRequestSeqRef.current;
    setStreamError("");
    setSelectedId(station.id);
    setStartingStationId(station.id);

    const audio = audioRef.current;
    const activeStream = hardware?.activeStream;
    const canRetuneInPlace = Boolean(
      activeStream
      && activeStream.demodMode === "wfm"
      && activeStream.phase === "running"
      && activeStream.pendingFreqHz === null
      && activeStream.lna === controls.lna
      && activeStream.vga === controls.vga
      && Math.abs(activeStream.audioGain - controls.audioGain) < 0.001,
    );

    if (canRetuneInPlace) {
      try {
        const response = await apiFetch(buildRetuneUrl(station), { method: "PATCH" });
        if (response.ok) {
          if (fmRequestSeqRef.current !== requestId) {
            return;
          }
          setSelectedId(station.id);
          void refreshHardware();
          return;
        }
      } catch {
        // Fall back to a full restart if in-place retune fails.
      }
    }

    audio.pause();
    audio.src = buildStreamUrl(station, controls);

    try {
      await audio.play();
      if (fmRequestSeqRef.current !== requestId) {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        return;
      }
      void refreshHardware();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }

      if (fmRequestSeqRef.current !== requestId) {
        return;
      }

      audio.removeAttribute("src");
      audio.load();
      setStreamError(
        error instanceof Error
          ? error.message
          : "Browser could not start audio playback.",
      );
    } finally {
      if (fmRequestSeqRef.current === requestId) {
        setStartingStationId(null);
      }
    }
  }

  function handleAddPreset(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const freq = parseFrequencyMhz(draft.freqMhz);
    if (!Number.isFinite(freq) || freq < 64 || freq > 108) {
      setStreamError("Frequency must be between 64 and 108 MHz.");
      return;
    }

    const station = buildCustomStation(draft, lookupCatalog);
    setCustomStations((current) => sortStations([...current, station]));
    if (transientStation?.id === station.id) {
      setTransientStation(null);
    }
    setDraft(DEFAULT_DRAFT);
    setSelectedId(station.id);
    setStreamError("");
    setShowAdd(false);
  }

  async function tuneDraft(): Promise<void> {
    const freq = parseFrequencyMhz(draft.freqMhz);
    if (!Number.isFinite(freq) || freq < 64 || freq > 108) {
      setStreamError("Frequency must be between 64 and 108 MHz.");
      return;
    }

    const station = buildCustomStation(draft, lookupCatalog);
    setTransientStation(station);
    await startListening(station);
  }

  function removeCustom(id: string): void {
    if (actualPlayingId === id || transitionStationId === id) {
      stopListening();
    }

    if (transientStation?.id === id) {
      setTransientStation(null);
    }
    if (selectedId === id) {
      setSelectedId("");
    }
    setCustomStations((current) => current.filter((station) => station.id !== id));
  }

  function handleRegionChange(nextRegion: string): void {
    startTransition(() => {
      setRegionFilter(nextRegion);
      setCountryFilter("all");
      setCityFilter("all");
      setQuery("");
    });
  }

  function handleCountryChange(nextCountry: string): void {
    if (nextCountry === "all") {
      startTransition(() => {
        setCountryFilter("all");
        setCityFilter("all");
        setSelectedId("");
      });
      return;
    }

    const country = countriesById.get(nextCountry);
    if (!country) {
      return;
    }

    startTransition(() => {
      setRegionFilter(country.regionId);
      setCountryFilter(country.id);
      setCityFilter("all");
      setQuery("");
    });
  }

  function handleCityChange(nextCity: string): void {
    setCityFilter(nextCity);
  }

  const hasFilters =
    query.trim().length > 0 || activeRegion !== "all" || activeCountry !== "all" || activeCity !== "all";
  const telemetry = hardware?.activeStream?.telemetry ?? null;
  const fmSpectrumMarkers = useMemo(() => {
    const activeFreqHz =
      isFmModule && hardware?.activeStream?.demodMode === "wfm"
        ? hardware.activeStream.freqHz
        : null;
    return buildFmSpectrumMarkers(visible, activeFreqHz, actualPlayingId);
  }, [actualPlayingId, hardware?.activeStream, isFmModule, visible]);
  const hardwareMeta = hwTone(hardware?.state ?? "unknown");
  const locationLabel = appLocation.configured
    ? buildCatalogScopeLabel(appLocation.catalogScope)
    : "Set location";
  const gpsdHasFix =
    gpsd !== null
    && gpsd.latitude !== null
    && gpsd.longitude !== null
    && (gpsd.fixState === "2d" || gpsd.fixState === "3d");
  const resolvedCoordsLabel = formatGeoPoint(resolvedLocation.resolvedPosition);
  const gpsFixCoordsLabel = formatGeoPoint(
    gpsdHasFix && gpsd
      ? { latitude: gpsd.latitude!, longitude: gpsd.longitude! }
      : null,
  );
  const locationSourceLabel = appLocation.configured ? buildSourceModeLabel(appLocation.sourceMode) : "Location";
  let locationChipTitle = locationSourceLabel;
  let locationChipDetail = locationLabel;
  let locationChipTone =
    resolvedLocation.sourceStatus === "ready"
      ? "border-white/10 bg-white/[0.04] text-[var(--foreground)] hover:border-white/18 hover:bg-white/[0.06]"
      : resolvedLocation.sourceStatus === "waiting"
        ? "border-amber-300/18 bg-amber-300/10 text-amber-100 hover:border-amber-300/30"
        : "border-white/8 bg-white/[0.03] text-[var(--muted-strong)] hover:border-white/14 hover:text-[var(--foreground)]";
  let locationChipDot =
    resolvedLocation.sourceStatus === "ready"
      ? "bg-[var(--accent)]"
      : resolvedLocation.sourceStatus === "waiting"
        ? "bg-amber-300"
        : "bg-white/25";
  let locationChipPulse = false;

  if (appLocation.configured && appLocation.sourceMode === "gpsd") {
    if (gpsdHasFix) {
      locationChipTitle = gpsd?.fixState === "3d" ? "GPSD · 3D fix" : "GPSD · 2D fix";
      locationChipDetail = gpsFixCoordsLabel ?? "Live fix active";
      locationChipTone = "border-emerald-300/18 bg-emerald-300/10 text-emerald-100 hover:border-emerald-300/30";
      locationChipDot = "bg-emerald-300";
      locationChipPulse = true;
    } else if (gpsd?.available) {
      locationChipTitle = gpsd.activeDevices === 0 ? "GPSD · no receiver" : "GPSD · no fix";
      locationChipTone = "border-amber-300/18 bg-amber-300/10 text-amber-100 hover:border-amber-300/30";
      locationChipDot = "bg-amber-300";
      if (appLocation.gpsdFallbackMode === "none") {
        locationChipDetail = "No fallback active";
      } else {
        const fallbackLabel =
          appLocation.gpsdFallbackMode === "catalog"
            ? locationLabel
            : resolvedCoordsLabel ?? "Map pin not set";
        locationChipDetail = `Fallback · ${fallbackLabel}`;
      }
    } else {
      locationChipTitle = "GPSD · offline";
      locationChipTone = "border-white/8 bg-white/[0.03] text-[var(--muted-strong)] hover:border-white/14 hover:text-[var(--foreground)]";
      locationChipDot = "bg-white/25";
      if (appLocation.gpsdFallbackMode === "none") {
        locationChipDetail = "No fallback active";
      } else {
        const fallbackLabel =
          appLocation.gpsdFallbackMode === "catalog"
            ? locationLabel
            : resolvedCoordsLabel ?? "Map pin not set";
        locationChipDetail = `Fallback · ${fallbackLabel}`;
      }
    }
  } else if (appLocation.configured && appLocation.sourceMode === "map") {
    locationChipDetail = resolvedCoordsLabel ?? "Map pin not set";
  }
  const activeCountryLoading =
    activeCountry !== "all" && !activeCountryData && loadingCountryId === activeCountry;
  const shouldShowSelectCountryState =
    isFmModule && activeCountry === "all" && customStations.length === 0;
  const fmPhase =
    isFmModule && hardware?.activeStream?.demodMode === "wfm"
      ? hardware.activeStream.phase
      : null;
  const transitionStationId =
    pendingPlayingId
    ?? (
      startingStationId !== null && (fmPhase === null || fmPhase === "starting")
        ? startingStationId
        : null
    );
  const fmStarting =
    fmPhase === "starting";
  const fmRetuning =
    fmPhase === "retuning";

  return (
    <div className="flex h-screen flex-col overflow-hidden">
      {locationModalOpen ? (
        <LocationModal
          gpsd={gpsd}
          gpsdError={gpsdError}
          gpsdLoading={gpsdLoading}
          manifest={manifest}
          open={locationModalOpen}
          onClose={() => setLocationModalOpen(false)}
          onLoadCountry={loadCountryShard}
          onRefreshGpsd={refreshGpsd}
          onSave={handleLocationSave}
          onSkip={handleLocationSkip}
          requireChoice={locationReady && !appLocation.configured}
          value={appLocation}
        />
      ) : null}

      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-white/8 bg-black/40 px-4 backdrop-blur-sm">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs font-bold uppercase tracking-[0.3em] text-[var(--accent)]">
            HackRF
          </span>
          <span className="font-mono text-[10px] text-[var(--muted)] opacity-50">webui</span>
        </div>

        <div className="mx-1 h-4 w-px bg-white/10" />

        <div
          className={cx(
            "flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] font-semibold",
            hardwareMeta.badge,
          )}
        >
          <span
            className={cx(
              "h-1.5 w-1.5 rounded-full",
              hardwareMeta.dot,
              hardwareMeta.pulse && "animate-pulse",
            )}
          />
          {hardware?.product || "HackRF One"}
        </div>

        {hardware?.state === "connected" && hardware.firmware ? (
          <span className="font-mono text-[10px] text-[var(--muted)]">
            fw&nbsp;{hardware.firmware}
          </span>
        ) : null}

        <Link
          aria-label={`Runtime status: ${runtimeSummaryError ? "unavailable" : runtimeSummary?.label ?? "loading"}`}
          className={cx(
            "flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold transition hover:brightness-125",
            runtimeSummaryError
              ? "border-rose-300/25 bg-rose-300/10 text-rose-100"
              : runtimeSummary?.tone === "error"
                ? "border-rose-300/25 bg-rose-300/10 text-rose-100"
                : runtimeSummary?.tone === "warnings"
                  ? "border-amber-300/25 bg-amber-300/10 text-amber-100"
                  : runtimeSummary?.tone === "healthy"
                    ? "border-emerald-300/25 bg-emerald-300/10 text-emerald-100"
                    : "border-white/10 bg-white/[0.03] text-[var(--muted)]",
          )}
          href="/runtime"
          title="Open runtime diagnostics"
        >
          <span className={cx(
            "h-1.5 w-1.5 rounded-full",
            runtimeSummaryError || runtimeSummary?.tone === "error"
              ? "bg-rose-300"
              : runtimeSummary?.tone === "warnings"
                ? "bg-amber-300"
                : runtimeSummary?.tone === "healthy"
                  ? "bg-emerald-300"
                  : "animate-pulse bg-white/35",
          )} />
          Runtime · {runtimeSummaryError ? "Unavailable" : runtimeSummary?.label ?? "Checking"}
        </Link>

        <div className="flex-1" />

        <button
          className={cx(
            "mr-3 shrink-0 flex items-center gap-2.5 rounded-full border px-3 py-1.5 transition",
            locationChipTone,
          )}
          onClick={() => setLocationModalOpen(true)}
          title="Edit global operating location"
          type="button"
        >
          <span
            className={cx(
              "h-1.5 w-1.5 rounded-full",
              locationChipDot,
              locationChipPulse && "animate-pulse",
            )}
          />
          <span className="flex min-w-0 flex-col items-start text-left leading-tight">
            <span className="font-mono text-[9px] font-semibold uppercase tracking-[0.14em]">
              {locationChipTitle}
            </span>
            <span className="max-w-48 truncate text-[10px] text-[var(--muted-strong)]">
              {locationChipDetail}
            </span>
          </span>
        </button>

        {hardware?.activeStream ? (
          <button
            className={cx(
              "flex items-center gap-2 rounded-full border border-[var(--accent)]/20 bg-[var(--accent)]/6 px-3 py-1",
              isFmModule && actualPlayingId
                ? "transition hover:border-[var(--accent)]/40 hover:bg-[var(--accent)]/10"
                : "cursor-default",
            )}
            onClick={isFmModule && actualPlayingId ? focusPlayingStation : undefined}
            title={isFmModule && actualPlayingId ? "Show in station list" : undefined}
            type="button"
          >
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />
            <span className="font-mono text-sm font-bold tabular-nums text-[var(--foreground)]">
              {(hardware.activeStream.freqHz / 1_000_000).toFixed(1)}&nbsp;MHz
            </span>
            <span className="text-xs text-[var(--muted)]">
              {hardware.activeStream.label}
            </span>
            {fmRetuning ? (
              <span className="font-mono text-[9px] uppercase tracking-[0.18em] text-amber-200">
                retuning
              </span>
            ) : null}
          </button>
        ) : null}

        {isFmModule && actualPlayingId ? (
          <>
            <VolumeControl volume={volume} onChange={setVolume} />
            <button className={CLS_BTN_GHOST} onClick={stopListening} type="button">
              ■&nbsp;Stop
            </button>
          </>
        ) : null}

        <button
          className="ml-1 shrink-0 rounded-full border border-white/8 px-3 py-1.5 font-mono text-[11px] text-[var(--muted)] transition hover:border-white/16 hover:text-[var(--foreground)]"
          onClick={() => void refreshHardware()}
          title="Refresh hardware status"
          type="button"
        >
          ↺
        </button>
      </header>

      <div className="flex flex-1 overflow-hidden">
        <nav className={cx("flex shrink-0 flex-col border-r border-white/8 bg-black/20 py-2", sidebarSettings.compact ? "w-[54px]" : "w-[70px]")}>
          {APP_MODULES.filter((module) => module.id === "sigint" && sidebarSettings.visibleModules.includes(module.id)).map((module) => {
            const isActive = module.live && activeModule === module.id;

            return (
              <Link
                key={module.id}
                className={cx(
                  "mx-1 mb-2 flex flex-col items-center gap-1 rounded-2xl border px-2 py-3 text-center transition-colors",
                  isActive
                    ? "border-cyan-300/28 bg-cyan-300/10 text-cyan-100"
                    : "border-white/8 text-[var(--muted-strong)] hover:border-white/14 hover:bg-white/[0.03] hover:text-[var(--foreground)]",
                )}
                href={module.path}
                title={`${module.label} · ${module.band}`}
              >
                <ModuleIcon id={module.id} />
                <span className="font-mono text-[11px] font-bold uppercase tracking-[0.1em]">
                  {module.label}
                </span>
                {!sidebarSettings.compact ? (
                  <span className="font-mono text-[8px] leading-none text-current opacity-70">
                    {module.band}
                  </span>
                ) : null}
              </Link>
            );
          })}

          {APP_MODULES.filter((module) => module.id !== "sigint" && sidebarSettings.visibleModules.includes(module.id)).map((module) => {
            const isActive = module.live && activeModule === module.id;

            if (!module.live) {
              return (
                <button
                  key={module.id}
                  className={cx(
                    "flex flex-col items-center gap-1 px-2 py-3 text-center",
                    "cursor-not-allowed text-[var(--muted)] opacity-30",
                  )}
                  disabled
                  title={`${module.label} · coming soon`}
                  type="button"
                >
                  <ModuleIcon id={module.id} />
                  <span className="font-mono text-[11px] font-bold uppercase tracking-[0.1em]">
                    {module.label}
                  </span>
                  <span className="font-mono text-[8px] leading-none text-current opacity-70">
                    {module.band}
                  </span>
                  <span className="font-mono text-[7px] uppercase tracking-wide opacity-60">
                    soon
                  </span>
                </button>
              );
            }

            return (
              <Link
                key={module.id}
                className={cx(
                  "flex flex-col items-center gap-1 px-2 py-3 text-center transition-colors",
                  isActive
                    ? "border-r-accent bg-[var(--accent)]/6 text-[var(--accent)]"
                    : "text-[var(--muted-strong)] hover:bg-white/[0.03] hover:text-[var(--foreground)]",
                )}
                href={module.path}
                title={`${module.label} · ${module.band}`}
              >
                <ModuleIcon id={module.id} />
                <span className="font-mono text-[11px] font-bold uppercase tracking-[0.1em]">
                  {module.label}
                </span>
                {!sidebarSettings.compact ? (
                  <span className="font-mono text-[8px] leading-none text-current opacity-70">
                    {module.band}
                  </span>
                ) : null}
              </Link>
            );
          })}
          <div className="flex-1" />
          <Link
            aria-current={activeModule === "settings" ? "page" : undefined}
            className={cx(
              "mx-1 mt-2 flex flex-col items-center gap-1 rounded-xl border px-1 py-2.5 text-center transition-colors",
              activeModule === "settings"
                ? "border-cyan-300/28 bg-cyan-300/10 text-cyan-100"
                : "border-white/8 text-[var(--muted-strong)] hover:border-white/14 hover:bg-white/[0.03] hover:text-[var(--foreground)]",
            )}
            href="/settings"
            title="Settings · persistent receiver preferences"
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.4" viewBox="0 0 16 16">
              <circle cx="8" cy="8" r="2.25" />
              <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.58 3.58l1.06 1.06M11.36 11.36l1.06 1.06M12.42 3.58l-1.06 1.06M4.64 11.36l-1.06 1.06" />
            </svg>
            <span className="font-mono text-[9px] font-bold uppercase tracking-[0.08em]">Settings</span>
          </Link>
        </nav>

        {activeModule === "settings" ? (
          <SettingsModule onSettingsChanged={setReceiverSettings} />
        ) : null}

        {activeModule === "sigint" ? (
          <SigintModule location={resolvedLocation} />
        ) : null}

        {activeModule === "morse" ? (
          <MorseModule location={resolvedLocation} />
        ) : null}

        {activeModule === "pmr" ? (
          <PmrModule
            controls={controls}
            location={resolvedLocation}
            onControlsChange={setControls}
          />
        ) : null}

        {activeModule === "airband" ? (
          <AirbandModule
            controls={controls}
            location={resolvedLocation}
            onControlsChange={setControls}
          />
        ) : null}

        {activeModule === "maritime" ? (
          <MaritimeModule
            controls={controls}
            location={resolvedLocation}
            onControlsChange={setControls}
          />
        ) : null}

        {activeModule === "adsb" ? (
          <AdsbModule
            hardware={hardware}
            location={resolvedLocation}
            onRefreshHardware={refreshHardware}
          />
        ) : null}

        {activeModule === "ais" ? (
          <AisModule
            hardware={hardware}
            location={resolvedLocation}
            onRefreshHardware={refreshHardware}
          />
        ) : null}

        {isFmModule ? (
        <div className="flex flex-1 overflow-hidden">
          <aside className="flex w-56 shrink-0 flex-col overflow-hidden border-r border-white/8 bg-black/10">
            {/* Title */}
            <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-[10px] uppercase tracking-[0.25em] text-[var(--foreground)]">FM</span>
                <span className="font-mono text-[10px] text-[var(--muted)]">Broadcast</span>
              </div>
              <span className="font-mono text-[10px] text-[var(--muted)]">{formatCount(visible.length)}</span>
            </div>

            <div className="flex-1 overflow-y-auto">
              {/* Filters */}
              <div className="border-b border-white/[0.07] px-4 py-3">
                <div className="mb-2.5 flex items-center justify-between">
                  <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-[var(--muted)]">Filters</span>
                  {hasFilters ? (
                    <button
                      className="font-mono text-[9px] uppercase tracking-[0.15em] text-[var(--accent)] transition hover:opacity-70"
                      onClick={resetFilters}
                      type="button"
                    >
                      Reset
                    </button>
                  ) : null}
                </div>

                <div className="space-y-2">
                  <input
                    aria-label="Search loaded stations"
                    className={CLS_INPUT}
                    placeholder={
                      activeCountry === "all" ? "Select a country first..." : "Name or frequency…"
                    }
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />

                  <select
                    aria-label="FM region"
                    className={CLS_INPUT}
                    value={activeRegion}
                    onChange={(event) => handleRegionChange(event.target.value)}
                  >
                    <option value="all">All regions</option>
                    {regionOptions.map((region) => (
                      <option key={region.id} value={region.id}>
                        {region.label} ({formatCount(region.count)})
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="FM country"
                    className={CLS_INPUT}
                    value={activeCountry}
                    onChange={(event) => handleCountryChange(event.target.value)}
                  >
                    <option value="all">Choose a country</option>
                    {countryOptions.map((country) => (
                      <option key={country.id} value={country.id}>
                        {country.label} ({formatCount(country.count)})
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="FM city"
                    className={CLS_INPUT}
                    disabled={activeCountry === "all"}
                    value={activeCity}
                    onChange={(event) => handleCityChange(event.target.value)}
                  >
                    <option value="all">
                      {activeCountry === "all" ? "Load a country first" : "All cities"}
                    </option>
                    {cityOptions.map((city) => (
                      <option key={city.id} value={city.id}>
                        {city.label} ({formatCount(city.count)})
                      </option>
                    ))}
                  </select>
                </div>

                {activeCountrySummary ? (
                  <p className="mt-2 font-mono text-[10px] text-[var(--muted)]">
                    {formatCount(allStations.length)} loaded
                  </p>
                ) : null}
              </div>

              {/* Coverage link */}
              <div className="border-b border-white/[0.07]">
                <Link
                  className="flex w-full items-center justify-between px-4 py-3 text-left transition hover:bg-white/[0.03]"
                  href="/fm/coverage"
                >
                  <span>
                    <span className="block font-mono text-[9px] uppercase tracking-[0.18em] text-[var(--accent)]">
                      Coverage
                    </span>
                    <span className="mt-0.5 block font-mono text-[10px] text-[var(--muted-strong)]">
                      FM global map
                    </span>
                  </span>
                  <span className="font-mono text-[10px] text-[var(--muted)]">→</span>
                </Link>
              </div>

              <div>
                <button
                  className="flex w-full items-center justify-between px-4 py-3 text-left transition hover:bg-white/[0.025]"
                  onClick={() => setShowAdd((current) => !current)}
                  type="button"
                >
                  <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-[var(--muted-strong)]">
                    {showAdd ? "− Cancel" : "+ Add preset"}
                  </span>
                </button>

              {showAdd ? (
                <form className="space-y-2 px-4 pb-4" onSubmit={handleAddPreset}>
                  <input
                    className={CLS_INPUT}
                    placeholder="Name"
                    value={draft.name}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, name: event.target.value }))
                    }
                  />
                  <input
                    className={CLS_INPUT}
                    aria-label="FM preset frequency"
                    inputMode="decimal"
                    placeholder="Freq MHz (e.g. 99.5)"
                    value={draft.freqMhz}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, freqMhz: event.target.value }))
                    }
                  />
                  <input
                    className={CLS_INPUT}
                    placeholder="Country"
                    value={draft.country}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, country: event.target.value }))
                    }
                  />
                  <input
                    className={CLS_INPUT}
                    placeholder="City"
                    value={draft.city}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, city: event.target.value }))
                    }
                  />
                  <textarea
                    className={cx(CLS_INPUT, "min-h-14 resize-none")}
                    placeholder="Notes..."
                    value={draft.description}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, description: event.target.value }))
                    }
                  />
                  <div className="flex gap-2">
                    <button className={cx("flex-1", CLS_BTN_PRIMARY)} type="submit">
                      Save
                    </button>
                    <button className={CLS_BTN_GHOST} onClick={() => void tuneDraft()} type="button">
                      ▶
                    </button>
                  </div>
                </form>
              ) : null}

              {customStations.length > 0 && !showAdd ? (
                <div className="px-4 pb-4">
                  <button
                    className={cx("w-full justify-center", CLS_BTN_GHOST)}
                    onClick={() => downloadCustomStations(customStations)}
                    type="button"
                  >
                    ↓ Export JSON
                  </button>
                </div>
              ) : null}
            </div>
            </div>
          </aside>

          <main className="flex flex-1 flex-col overflow-hidden">
            <div className="flex shrink-0 items-center justify-between border-b border-white/8 px-4 py-2.5">
              <div>
                <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-[var(--muted)]">
                  FM Broadcast
                </span>
                {activeCountrySummary ? (
                  <p className="mt-1 font-mono text-[10px] text-[var(--muted)]">
                    {activeCountrySummary.name} shard
                    {activeCountryLoading ? " · loading..." : ""}
                  </p>
                ) : null}
              </div>
              <span className="font-mono text-[10px] text-[var(--muted)]">
                {activeCountrySummary
                  ? `${formatCount(allStations.length)} loaded`
                  : `${formatCount(customStations.length)} custom`}
              </span>
            </div>

            {shouldShowSelectCountryState ? (
              <div className="flex flex-1 items-center justify-center p-8 text-center">
                <div className="max-w-md space-y-3">
                  <p className="font-mono text-[10px] uppercase tracking-[0.24em] text-[var(--accent)]">
                    Catalog Ready
                  </p>
                  <h3 className="text-xl font-semibold text-[var(--foreground)]">
                    Pick a country to load its FM shard
                  </h3>
                  <p className="text-sm leading-6 text-[var(--muted)]">
                    The initial UI stays light by shipping only a manifest. Once you pick a
                    country, the app loads that catalog locally and keeps the station list fluid.
                  </p>
                </div>
              </div>
            ) : activeCountryLoading ? (
              <div className="flex flex-1 items-center justify-center p-8 text-center">
                <div className="space-y-3">
                  <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-white/10 bg-white/[0.03]">
                    <Spinner />
                  </div>
                  <p className="text-sm text-[var(--muted)]">
                    Loading {activeCountrySummary?.name ?? "country"} catalog shard...
                  </p>
                </div>
              </div>
            ) : catalogError && !activeCountryData ? (
              <div className="flex flex-1 items-center justify-center p-8 text-center">
                <p className="max-w-md rounded border border-rose-400/20 bg-rose-400/8 p-4 text-sm leading-6 text-rose-200">
                  {catalogError}
                </p>
              </div>
            ) : visible.length === 0 ? (
              <div className="flex flex-1 items-center justify-center p-8 text-center">
                <p className="text-sm text-[var(--muted)]">
                  No stations match the current filters. Try another city or clear the search.
                </p>
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto" ref={listRef}>
                <div style={{ height: topSpacerHeight }} />
                {windowedStations.map((station) => {
                  const isSelected = selected?.id === station.id;
                  const isPlaying = actualPlayingId === station.id;
                  const isPending = transitionStationId === station.id;
                  const isRetuning = isPending && fmRetuning;
                  const isStarting = isPending && !fmRetuning;

                  return (
                    <div
                      key={station.id}
                      className={cx(
                        "group flex cursor-pointer items-center gap-3 border-b border-white/[0.045] px-4 transition-colors",
                        isSelected
                          ? "border-l-accent bg-[var(--accent)]/7"
                          : "border-l-clear hover:bg-white/[0.025]",
                      )}
                      data-station-id={station.id}
                      onClick={() => setSelectedId(station.id)}
                      style={{ height: STATION_ROW_HEIGHT }}
                    >
                      <span
                        className={cx(
                          "w-14 shrink-0 font-mono text-base font-bold tabular-nums",
                          isPlaying
                            ? "text-[var(--accent)]"
                            : isSelected
                              ? "text-[var(--foreground)]"
                              : "text-[var(--muted-strong)]",
                        )}
                      >
                        {station.freqMhz.toFixed(1)}
                      </span>

                      <div className="min-w-0 flex-1">
                        <p
                          className={cx(
                            "truncate text-sm",
                            isSelected
                              ? "font-semibold text-[var(--foreground)]"
                              : "font-medium text-[var(--muted-strong)]",
                          )}
                        >
                          {station.name}
                        </p>
                        <p className="truncate font-mono text-[10px] text-[var(--muted)]">
                          {station.location.cityName} · {station.location.countryCode}
                        </p>
                      </div>

                      {isPlaying ? (
                        <span className="flex shrink-0 items-center gap-1 font-mono text-[9px] uppercase tracking-[0.2em] text-[var(--accent)]">
                          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />
                          on air
                        </span>
                      ) : isStarting ? (
                        <span className="flex shrink-0 items-center gap-1 font-mono text-[9px] uppercase tracking-[0.2em] text-amber-200">
                          <Spinner />
                          {isRetuning ? "retuning" : "starting"}
                        </span>
                      ) : null}

                      <button
                        className={cx(
                          "shrink-0 rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold transition",
                          isPlaying
                            ? "border-[var(--accent)]/35 bg-[var(--accent)]/10 text-[var(--accent)]"
                            : isPending
                              ? "border-amber-300/30 bg-amber-300/10 text-amber-200"
                            : "border-white/10 bg-white/[0.03] text-[var(--muted)] opacity-0 group-hover:opacity-100",
                        )}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (isPlaying) {
                            stopListening();
                            return;
                          }

                          if (isPending) {
                            return;
                          }

                          void startListening(station);
                        }}
                        disabled={isPending}
                        type="button"
                      >
                        {isPending ? <Spinner /> : isPlaying ? "■" : "▶"}
                      </button>

                      {!station.curated ? (
                        <button
                          className="shrink-0 rounded-full border border-rose-400/20 px-2 py-1 font-mono text-[9px] text-rose-300 opacity-0 transition hover:bg-rose-400/10 group-hover:opacity-100"
                          onClick={(event) => {
                            event.stopPropagation();
                            removeCustom(station.id);
                          }}
                          type="button"
                        >
                          ✕
                        </button>
                      ) : null}
                    </div>
                  );
                })}
                <div style={{ height: bottomSpacerHeight }} />
              </div>
            )}

            <SpectrumDock
              expectedDemodMode="wfm"
              expectedOwner="audio"
              markers={fmSpectrumMarkers}
              moduleId="fm"
              profile="wfm"
            />
          </main>

          <aside className="flex w-72 shrink-0 flex-col overflow-y-auto border-l border-white/8 bg-black/15">
            {selected ? (
              <>
                <div className="border-b border-white/8 p-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-mono text-[10px] uppercase tracking-[0.22em] text-[var(--muted)]">
                        {selected.location.countryName}
                      </p>
                      <h2 className="mt-1 text-xl font-semibold leading-tight text-[var(--foreground)]">
                        {selected.name}
                      </h2>
                      <p className="mt-0.5 text-xs text-[var(--muted)]">
                        {selected.location.cityName}
                      </p>
                    </div>
                    <div className="shrink-0 rounded border border-white/[0.07] bg-black/20 px-3 py-2 text-right">
                      <p className="font-mono text-2xl font-bold tabular-nums leading-none text-[var(--foreground)]">
                        {selected.freqMhz.toFixed(1)}
                      </p>
                      <p className="mt-0.5 font-mono text-[10px] text-[var(--muted)]">MHz</p>
                    </div>
                  </div>

                  {selected.description ? (
                    <p className="mt-3 text-xs leading-5 text-[var(--muted)]">
                      {selected.description}
                    </p>
                  ) : null}

                  <div className="mt-3 flex flex-wrap gap-1.5">
                    <span
                      className={cx(
                        "rounded-sm border px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.12em]",
                        selected.curated
                          ? "border-[var(--accent)]/25 bg-[var(--accent)]/8 text-[var(--foreground)]"
                          : "border-[var(--highlight)]/25 bg-[var(--highlight)]/8 text-[var(--foreground)]",
                      )}
                    >
                      {selected.curated ? "curated" : "custom"}
                    </span>
                    {selected.tags.map((tag) => (
                      <span
                        key={tag}
                        className="rounded-sm border border-white/8 bg-white/[0.03] px-2 py-0.5 font-mono text-[10px] text-[var(--muted)]"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="space-y-5 border-b border-white/8 p-5">
                  <p className="font-mono text-[10px] uppercase tracking-[0.22em] text-[var(--muted)]">
                    RF Controls
                  </p>

                  <label className="block space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--muted-strong)]">
                        LNA
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-[var(--foreground)]">
                        {controls.lna} dB
                      </span>
                    </div>
                    <input
                      className="rf-slider w-full"
                      max={40}
                      min={0}
                      step={8}
                      type="range"
                      value={controls.lna}
                      onChange={(event) =>
                        setControls((current) => ({
                          ...current,
                          lna: Number.parseInt(event.target.value, 10),
                        }))
                      }
                    />
                  </label>

                  <label className="block space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--muted-strong)]">
                        VGA
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-[var(--foreground)]">
                        {controls.vga} dB
                      </span>
                    </div>
                    <input
                      className="rf-slider w-full"
                      max={62}
                      min={0}
                      step={2}
                      type="range"
                      value={controls.vga}
                      onChange={(event) =>
                        setControls((current) => ({
                          ...current,
                          vga: Number.parseInt(event.target.value, 10),
                        }))
                      }
                    />
                  </label>

                  <label className="block space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--muted-strong)]">
                        Volume
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-[var(--foreground)]">
                        {controls.audioGain.toFixed(1)}x
                      </span>
                    </div>
                    <input
                      className="rf-slider w-full"
                      max={8}
                      min={0.2}
                      step={0.1}
                      type="range"
                      value={controls.audioGain}
                      onChange={(event) =>
                        setControls((current) => ({
                          ...current,
                          audioGain: Number.parseFloat(event.target.value),
                        }))
                      }
                    />
                  </label>
                </div>

                <div className="space-y-3 p-5">
                  {actualPlayingId && actualPlayingId !== selected.id ? (
                    <div className="rounded border border-amber-300/20 bg-amber-300/8 px-3 py-2 text-xs text-amber-100">
                      Another FM station is currently on air. Use the header pill to jump to it.
                    </div>
                  ) : null}

                  <button
                    className={cx(
                      "w-full inline-flex items-center justify-center gap-1.5 rounded border px-4 py-2 text-sm font-semibold transition",
                      actualPlayingId === selected.id
                        ? "border-rose-400/25 bg-rose-400/[0.08] text-rose-300 hover:border-rose-400/45"
                        : transitionStationId === selected.id
                          ? "border-amber-300/30 bg-amber-300/10 text-amber-200"
                        : "border-[var(--accent)]/40 bg-[var(--accent)]/12 text-[var(--foreground)] hover:border-[var(--accent)]/70 hover:bg-[var(--accent)]/20 disabled:cursor-not-allowed disabled:opacity-40",
                    )}
                    disabled={
                      transitionStationId !== null
                      && transitionStationId !== selected.id
                    }
                    onClick={() => {
                      if (actualPlayingId === selected.id) {
                        stopListening();
                        return;
                      }

                      if (transitionStationId === selected.id) {
                        return;
                      }

                      void startListening(selected);
                    }}
                    type="button"
                  >
                    {transitionStationId === selected.id ? (
                      <><Spinner />{fmRetuning ? "Retuning…" : fmStarting ? "Starting…" : "Syncing…"}</>
                    ) : actualPlayingId === selected.id ? (
                      "Stop"
                    ) : (
                      "▶ Listen"
                    )}
                  </button>

                  <audio
                    className="w-full rounded-lg opacity-90"
                    controls
                    onEnded={() => {
                      setStartingStationId(null);
                    }}
                    onError={() => {
                      setStartingStationId(null);
                      setStreamError(
                        "Could not open stream. Check HackRF status, ffmpeg, and the native binary.",
                      );
                      void refreshHardware();
                    }}
                    preload="none"
                    ref={audioRef}
                  />

                  {streamError ? (
                    <p className="rounded border border-rose-400/20 bg-rose-400/8 p-3 text-xs leading-5 text-rose-200">
                      {streamError}
                    </p>
                  ) : null}

                  {catalogError && activeCountryData ? (
                    <p className="rounded border border-amber-400/20 bg-amber-400/8 p-3 text-xs leading-5 text-amber-200">
                      {catalogError}
                    </p>
                  ) : null}

                  {hardwareError ? (
                    <p className="rounded border border-amber-400/20 bg-amber-400/8 p-3 text-xs leading-5 text-amber-200">
                      {hardwareError}
                    </p>
                  ) : null}

                  {telemetry ? (
                    <div className="border border-white/[0.07] p-3">
                      <p className="mb-2 font-mono text-[9px] uppercase tracking-[0.2em] text-[var(--muted)]">
                        Telemetry
                      </p>
                      <div className="grid grid-cols-3 gap-1 text-center">
                        {(
                          [
                            ["RMS", telemetry.rms],
                            ["Peak", telemetry.peak],
                            ["RF", telemetry.rf],
                          ] as [string, number][]
                        ).map(([label, value]) => (
                          <div key={label}>
                            <p className="font-mono text-[8px] text-[var(--muted)]">{label}</p>
                            <p className="font-mono text-[11px] text-[var(--accent)]">
                              {value.toFixed(3)}
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center p-8 text-center">
                <p className="text-sm text-[var(--muted)]">
                  {activeCountry === "all"
                    ? "Select a country or add a custom preset to start tuning."
                    : "Select a station to tune."}
                </p>
              </div>
            )}
          </aside>
        </div>
        ) : null}
      </div>
    </div>
  );
}
