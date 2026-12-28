"use client";

import { useSearchParams } from "next/navigation";
import type { Layer, LayerGroup, Map as LeafletMap } from "leaflet";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import { AuthenticatedCaptureAudio, CaptureFileButton } from "@/components/authenticated-capture-media";
import { apiFetch } from "@/lib/api-client";
import {
  fetchSigintCaptureDetail,
  fetchSigintCaptures,
  fetchSigintTrackHistory,
  fetchSigintTrackSummaries,
  updateSigintCaptureReview,
  type SigintAnalysisFilter,
  type SigintAnalysisStatus,
  type SigintCaptureDetail,
  type SigintCaptureListFilters,
  type SigintCaptureListResponse,
  type SigintCaptureSummary,
  type SigintCaptureTab,
  type SigintReviewPriority,
  type SigintReviewStatus,
  type SigintReviewUpdateInput,
  type SigintTrackSummary,
} from "@/lib/sigint";
import type {
  AdsbTrackHistoryResponse,
  AisTrackHistoryResponse,
  OfflineMapSummary,
  ResolvedAppLocation,
} from "@/lib/types";
import {
  applySigintFilterView,
  BUILTIN_SIGINT_FILTER_VIEWS,
  buildSigintFilterChips,
  emptySigintFilterOptions,
  formatSigintSavedWindow,
  parseSigintScope,
  deserializeSigintSavedViews,
  hasActiveSigintCaptureFilters,
  resetSigintCaptureFilters,
  serializeSigintSavedViews,
  type SigintSavedFilterView,
} from "@/lib/sigint-filters";
import { priorityForReviewStatus } from "@/lib/sigint-review";
import {
  CLS_BTN_GHOST,
  CLS_BTN_PRIMARY,
  CLS_INPUT,
  Spinner,
  cx,
} from "@/components/module-ui";
import {
  buildBasemapSources,
  syncLeafletBasemap,
} from "@/components/live-map";

const EMPTY_TILE_DATA_URL =
  "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
const DEFAULT_CENTER: [number, number] = [20, 0];
const DEFAULT_ZOOM = 2;
const AIRCRAFT_ICON_PATH =
  "M32 4c2 0 3.5 1.6 3.5 3.6v14.7l13.8 5.6c2 .8 3.2 2.7 3.2 4.8v2.7l-17-2.7v8.2l6.2 4.2c1.1.8 1.9 1.9 2.1 3.3L45 60h-5.4L32 53.4 24.4 60H19l1.1-9.8c.2-1.4 1-2.5 2.1-3.3l6.2-4.2v-8.2l-17 2.7v-2.7c0-2.1 1.3-4 3.2-4.8l13.8-5.6V7.6C28.5 5.6 30 4 32 4z";
const DEFAULT_CAPTURE_FILTERS: SigintCaptureListFilters = {
  module: "all",
  reviewStatus: "all",
  analysis: "all",
  hasAudio: false,
  hasRawIq: false,
  q: "",
  limit: 50,
};
function linkedCaptureFilters(search: string): SigintCaptureListFilters | null {
  const params = new URLSearchParams(search);
  const scope = parseSigintScope(params);
  const statuses = params.getAll("reviewStatus");
  if (!scope || statuses.length > 1 || (statuses.length && statuses[0] !== "pending")) return null;
  return { ...DEFAULT_CAPTURE_FILTERS, ...scope, reviewStatus: statuses[0] === "pending" ? "pending" : "all" };
}

const SIGINT_LAYOUT_STORAGE_KEY = "hackrf-webui.sigint-layout.v1";
const SIGINT_SAVED_VIEWS_STORAGE_KEY = "hackrf-webui.sigint-saved-views.v1";
const DEFAULT_FILTER_WIDTH = 280;
const DEFAULT_DETAIL_WIDTH = 430;
const MIN_FILTER_WIDTH = 240;
const MAX_FILTER_WIDTH = 420;
const MIN_DETAIL_WIDTH = 340;
const MAX_DETAIL_WIDTH = 620;
const NOTE_AUTOSAVE_MS = 700;
const CAPTURE_REFRESH_MS = 4_000;

const EMPTY_CAPTURE_PAGE: SigintCaptureListResponse = {
  items: [],
  counts: { total: 0, pending: 0, kept: 0, discarded: 0, flagged: 0, withAudio: 0, withRawIq: 0 },
  pagination: { offset: 0, limit: DEFAULT_CAPTURE_FILTERS.limit, hasMore: false },
  filterOptions: emptySigintFilterOptions(),
};

type SigintLayoutPrefs = {
  filtersCollapsed: boolean;
  detailCollapsed: boolean;
  filterWidth: number;
  detailWidth: number;
};

type ReviewDraft = {
  input: SigintReviewUpdateInput;
  kind: "review" | "notes";
  state: "dirty" | "saving" | "saved" | "error";
  error?: string;
};

function clampPanelWidth(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function loadSigintLayoutPrefs(): SigintLayoutPrefs {
  const defaults: SigintLayoutPrefs = {
    filtersCollapsed: false,
    detailCollapsed: false,
    filterWidth: DEFAULT_FILTER_WIDTH,
    detailWidth: DEFAULT_DETAIL_WIDTH,
  };
  try {
    const raw = window.localStorage.getItem(SIGINT_LAYOUT_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<SigintLayoutPrefs>;
    return {
      filtersCollapsed: parsed.filtersCollapsed === true,
      detailCollapsed: parsed.detailCollapsed === true,
      filterWidth: clampPanelWidth(Number(parsed.filterWidth) || DEFAULT_FILTER_WIDTH, MIN_FILTER_WIDTH, MAX_FILTER_WIDTH),
      detailWidth: clampPanelWidth(Number(parsed.detailWidth) || DEFAULT_DETAIL_WIDTH, MIN_DETAIL_WIDTH, MAX_DETAIL_WIDTH),
    };
  } catch {
    return defaults;
  }
}

const REVIEW_FILTER_OPTIONS: Array<{
  id: SigintCaptureListFilters["reviewStatus"];
  label: string;
  shortLabel: string;
}> = [
  { id: "all", label: "All review states", shortLabel: "All" },
  { id: "pending", label: "Pending review", shortLabel: "Pending" },
  { id: "kept", label: "Kept evidence", shortLabel: "Kept" },
  { id: "flagged", label: "Flagged follow-up", shortLabel: "Flagged" },
  { id: "discarded", label: "Discarded", shortLabel: "Discarded" },
];

const ANALYSIS_FILTER_OPTIONS: Array<{
  id: SigintAnalysisFilter;
  label: string;
  hint: string;
}> = [
  { id: "all", label: "All AI", hint: "Any state" },
  { id: "voice", label: "Voice", hint: "Silero VAD positive" },
  { id: "speech", label: "Speech", hint: "Broad class only" },
  { id: "unknown", label: "Unclear", hint: "Inconclusive result" },
  { id: "noise", label: "Noise", hint: "No clear voice" },
  { id: "queued", label: "Queued", hint: "Waiting for AI" },
  { id: "running", label: "Running", hint: "Analyzing now" },
  { id: "failed", label: "Failed", hint: "Needs attention" },
];

type SigintModuleProps = {
  location: ResolvedAppLocation | null;
};

type ReplayPoint = {
  kind: "adsb" | "ais";
  latitude: number;
  longitude: number;
  observedAt: string;
  primaryLabel: string;
  secondaryLabel: string;
  headingDeg: number | null;
  isAlert: boolean;
  isMoving: boolean;
  isOnGround: boolean;
  stats: Array<{
    label: string;
    value: string;
  }>;
  details: Array<{
    label: string;
    value: string;
  }>;
};

type MapsPayload = {
  maps: OfflineMapSummary;
  warnings: string[];
};

function formatTimestamp(value: string | null): string {
  if (!value) {
    return "—";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat("en-GB", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "UTC",
  }).format(date);
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null || durationMs < 0) {
    return "—";
  }

  if (durationMs < 1000) {
    return `${durationMs} ms`;
  }

  return `${(durationMs / 1000).toFixed(durationMs >= 10_000 ? 1 : 2)} s`;
}

function formatFrequency(freqMhz: number | null | undefined): string {
  return isFiniteNumber(freqMhz) ? `${freqMhz.toFixed(freqMhz < 200 ? 3 : 5)} MHz` : "—";
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function formatCoordinatePair(latitude: number | null | undefined, longitude: number | null | undefined): string {
  if (!isFiniteNumber(latitude) || !isFiniteNumber(longitude)) {
    return "—";
  }
  return `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
}

function formatKnots(value: number | null | undefined): string {
  return isFiniteNumber(value) ? `${value.toFixed(1)} kn` : "—";
}

function formatDegrees(value: number | null | undefined): string {
  return isFiniteNumber(value) ? `${value.toFixed(1)}°` : "—";
}

function formatFeet(value: number | null | undefined): string {
  return isFiniteNumber(value) ? `${Math.round(value).toLocaleString("en")} ft` : "—";
}

function statusTone(status: SigintReviewStatus): string {
  switch (status) {
    case "kept":
      return "border-emerald-300/30 bg-emerald-300/10 text-emerald-100";
    case "discarded":
      return "border-rose-300/30 bg-rose-300/10 text-rose-100";
    case "flagged":
      return "border-amber-300/30 bg-amber-300/10 text-amber-100";
    default:
      return "border-cyan-300/30 bg-cyan-300/10 text-cyan-100";
  }
}

function moduleTone(moduleId: SigintCaptureSummary["module"]): string {
  switch (moduleId) {
    case "pmr":
      return "text-sky-200";
    case "airband":
      return "text-emerald-200";
    case "maritime":
      return "text-amber-200";
    case "morse":
      return "text-violet-200";
    default:
      return "text-[var(--muted-strong)]";
  }
}

function analysisTone(status: SigintAnalysisStatus, classification: SigintCaptureSummary["analysisSummary"]["classification"]): string {
  if (status === "failed") {
    return "border-rose-300/30 bg-rose-300/10 text-rose-100";
  }
  if (status === "running") {
    return "border-cyan-300/30 bg-cyan-300/10 text-cyan-100";
  }
  if (status === "queued") {
    return "border-amber-300/25 bg-amber-300/10 text-amber-100";
  }

  switch (classification) {
    case "speech":
      return "border-emerald-300/25 bg-emerald-300/10 text-emerald-100";
    case "noise":
      return "border-white/12 bg-white/[0.05] text-[var(--muted-strong)]";
    case "unknown":
      return "border-cyan-300/25 bg-cyan-300/10 text-cyan-100";
    default:
      return "border-white/10 bg-white/[0.04] text-[var(--muted-strong)]";
  }
}

function analysisSummaryTone(summary: SigintCaptureSummary["analysisSummary"] | SigintCaptureDetail["analysisSummary"]): string {
  if (summary.voiceDetected) {
    return "border-emerald-300/25 bg-emerald-300/10 text-emerald-100";
  }
  return analysisTone(summary.status, summary.classification);
}

function isAnalysisBusy(summary: SigintCaptureSummary["analysisSummary"] | SigintCaptureDetail["analysisSummary"]): boolean {
  return summary.status === "queued" || summary.status === "running";
}

function analysisLabel(item: SigintCaptureSummary["analysisSummary"]): string {
  if (item.isCurrentEngine === false) {
    return "legacy";
  }
  if (item.status === "queued") {
    return "queued";
  }
  if (item.status === "running") {
    return "running";
  }
  if (item.status === "failed") {
    return "failed";
  }
  if (item.voiceDetected) {
    return "voice";
  }
  if (item.status === "completed" && item.classification) {
    return item.classification;
  }
  return "idle";
}

function sentenceCase(value: string): string {
  return value.length > 0 ? `${value.charAt(0).toUpperCase()}${value.slice(1)}` : value;
}

function formatAnalysisPercent(value: number | null): string {
  return value === null ? "—" : `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

function formatOptionalHz(value: number | null): string {
  return value === null ? "—" : `${value.toLocaleString("en", { maximumFractionDigits: 1 })} Hz`;
}

function formatMorseFrontEnd(value: NonNullable<SigintCaptureDetail["morseSummary"]>["frontEnd"]): string {
  if (value === "am_tone") return "AM identification tone";
  if (value === "cw_carrier") return "CW carrier";
  if (value === "audio_tone") return "Audio tone";
  return "—";
}

function formatMorseTunedFrequency(value: number | null): string {
  return value === null ? "—" : `${(value / 1_000_000).toFixed(value < 200_000_000 ? 3 : 5)} MHz`;
}

function identifierMatchLabel(value: boolean | null): string {
  return value === true ? "Match" : value === false ? "Mismatch" : "Not assessed";
}

function buildAnalysisHeadline(summary: SigintCaptureDetail["analysisSummary"]): string {
  if (summary.isCurrentEngine === false) {
    return "Legacy AI result detected";
  }
  if (summary.status === "queued") {
    return "Queued for local AI";
  }
  if (summary.status === "running") {
    return "Local AI is analyzing this capture";
  }
  if (summary.status === "failed") {
    return "Local AI analysis failed";
  }
  if (summary.voiceDetected) {
    return "Voice activity detected";
  }
  if (summary.classification === "noise") {
    return "No clear voice detected";
  }
  if (summary.classification === "unknown") {
    return "AI result is inconclusive";
  }
  if (summary.classification === "speech") {
    return "Speech-like audio detected";
  }
  return "No AI result yet";
}

function buildAnalysisSubline(summary: SigintCaptureDetail["analysisSummary"]): string {
  if (summary.isCurrentEngine === false) {
    return "This capture still shows an older AI result. The current local engine will re-check it in the background.";
  }
  if (summary.status === "queued") {
    return "The saved WAV is waiting in the local analysis queue.";
  }
  if (summary.status === "running") {
    return "The local CPU pipeline is processing the saved clip right now.";
  }
  if (summary.status === "failed") {
    return summary.errorText ?? "The local analysis worker returned an error.";
  }
  if (summary.explanation) {
    return summary.explanation;
  }
  if (summary.sceneLabel) {
    return `Ambient scene: ${summary.sceneLabel.toLowerCase()}.`;
  }
  return "No analysis detail is available for this capture yet.";
}

function compactModuleLabel(moduleId: SigintCaptureSummary["module"]): string {
  switch (moduleId) {
    case "pmr":
      return "PMR";
    case "airband":
      return "AIR";
    case "maritime":
      return "SEA";
    case "morse":
      return "CW";
  }
}

async function fetchMaps(): Promise<MapsPayload> {
  const response = await apiFetch("/api/location/maps", { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return (await response.json()) as MapsPayload;
}

function buildReplayPoints(
  tab: SigintCaptureTab,
  history: AdsbTrackHistoryResponse | AisTrackHistoryResponse | null,
): ReplayPoint[] {
  if (!history) {
    return [];
  }

  if (tab === "adsb") {
    const adsb = history as AdsbTrackHistoryResponse;
    return adsb.points.map((point) => ({
      kind: "adsb" as const,
      latitude: point.latitude,
      longitude: point.longitude,
      observedAt: point.seenPosAt ?? point.seenAt,
      primaryLabel: point.flight || point.hex,
      secondaryLabel: [point.type || null, point.hex].filter(Boolean).join(" · "),
      headingDeg: point.trackDeg,
      isAlert: Boolean(point.emergency),
      isMoving: !point.onGround && (point.groundSpeedKnots ?? 0) > 30,
      isOnGround: point.onGround,
      stats: [
        { label: "ALT", value: formatFeet(point.altitudeFeet) },
        { label: "SPD", value: formatKnots(point.groundSpeedKnots) },
        { label: "TRK", value: formatDegrees(point.trackDeg) },
      ],
      details: [
        { label: "Status", value: point.emergency || (point.onGround ? "Ground" : "Airborne") },
        { label: "Category", value: point.category || "—" },
        { label: "Source", value: point.sourceLabel || "—" },
        { label: "Observed", value: formatTimestamp(point.seenPosAt ?? point.seenAt) },
      ],
    }));
  }

  const ais = history as AisTrackHistoryResponse;
  return ais.points.map((point) => ({
    kind: "ais" as const,
    latitude: point.latitude,
    longitude: point.longitude,
    observedAt: point.lastPositionAt,
    primaryLabel: point.name || point.callsign || point.mmsi,
    secondaryLabel: [point.shipType || null, point.mmsi].filter(Boolean).join(" · "),
    headingDeg: point.headingDeg ?? point.courseDeg,
    isAlert: false,
    isMoving: point.isMoving,
    isOnGround: !point.isMoving,
    stats: [
      { label: "SPD", value: formatKnots(point.speedKnots) },
      { label: "COG", value: formatDegrees(point.courseDeg) },
    ],
    details: [
      { label: "Status", value: point.navStatus || "—" },
      { label: "Type", value: point.shipType || "—" },
      { label: "Source", value: point.sourceLabel || "—" },
      { label: "Observed", value: formatTimestamp(point.lastPositionAt) },
    ],
  }));
}

function buildReplayAircraftIcon(
  leaflet: typeof import("leaflet"),
  point: ReplayPoint,
) {
  const heading = Number.isFinite(point.headingDeg ?? NaN) ? point.headingDeg : 0;
  const color = point.isAlert
    ? "var(--rose-300, #fda4af)"
    : point.isOnGround
      ? "var(--accent, #57d7ff)"
      : "var(--highlight, #3dd9b8)";

  return leaflet.divIcon({
    className: "adsb-aircraft-icon-shell",
    html: `
      <span class="adsb-aircraft-icon is-selected" style="--adsb-heading:${heading}deg; --adsb-color:${color}; --adsb-halo:rgba(255, 92, 92, 0.24);">
        <span class="adsb-aircraft-icon__halo"></span>
        <span class="adsb-aircraft-icon__frame">
          <svg class="adsb-aircraft-icon__plane" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
            <path d="${AIRCRAFT_ICON_PATH}"></path>
          </svg>
        </span>
      </span>
    `,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
  });
}

function buildReplayVesselIcon(
  leaflet: typeof import("leaflet"),
  point: ReplayPoint,
) {
  const heading = Number.isFinite(point.headingDeg ?? NaN) ? point.headingDeg : 0;
  const arrowOpacity = point.headingDeg === null ? 0.3 : 1;

  return leaflet.divIcon({
    className: "ais-vessel-icon-shell",
    html: `
      <span class="ais-vessel-icon ${point.isMoving ? "is-moving" : "is-idle"} is-selected" style="--ais-heading:${heading}deg; --ais-arrow-opacity:${arrowOpacity};">
        <span class="ais-vessel-icon__pulse"></span>
        <span class="ais-vessel-icon__dot"></span>
        <span class="ais-vessel-icon__arrow"></span>
      </span>
    `,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

function RouteReplayMap({
  maps,
  savedCountryId,
  trackKey,
  points,
  activeIndex,
}: {
  maps: OfflineMapSummary | null;
  savedCountryId: string | null;
  trackKey: string;
  points: ReplayPoint[];
  activeIndex: number;
}) {
  const mapHostRef = useRef<HTMLDivElement>(null);
  const leafletRef = useRef<typeof import("leaflet") | null>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const pathLayerRef = useRef<LayerGroup | null>(null);
  const activeMarkerLayerRef = useRef<LayerGroup | null>(null);
  const basemapLayerRef = useRef<Layer[]>([]);
  const lastTrackKeyRef = useRef("");
  const basemapSignatureRef = useRef("");
  const [mapReady, setMapReady] = useState(false);

  useEffect(() => {
    let active = true;

    const setup = async () => {
      if (!mapHostRef.current || mapRef.current) {
        return;
      }

      const leaflet = await import("leaflet");
      if (!active || !mapHostRef.current) {
        return;
      }

      leafletRef.current = leaflet;
      const map = leaflet.map(mapHostRef.current, {
        center: DEFAULT_CENTER,
        zoom: DEFAULT_ZOOM,
        zoomControl: true,
        inertia: true,
        tapTolerance: 24,
        preferCanvas: true,
        attributionControl: false,
      });
      leaflet.tileLayer(EMPTY_TILE_DATA_URL, { attribution: "" }).addTo(map);
      pathLayerRef.current = leaflet.layerGroup().addTo(map);
      activeMarkerLayerRef.current = leaflet.layerGroup().addTo(map);
      mapRef.current = map;
      setMapReady(true);
    };

    void setup();

    return () => {
      active = false;
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
      pathLayerRef.current = null;
      activeMarkerLayerRef.current = null;
      leafletRef.current = null;
      basemapLayerRef.current = [];
      basemapSignatureRef.current = "";
      lastTrackKeyRef.current = "";
      setMapReady(false);
    };
  }, []);

  useEffect(() => {
    if (!mapReady) {
      return;
    }

    const map = mapRef.current;
    if (!map) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      map.invalidateSize(false);
    });

    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [mapReady, trackKey]);

  useEffect(() => {
    const map = mapRef.current;
    const leaflet = leafletRef.current;
    if (!map || !leaflet || !mapReady) {
      return;
    }

    let cancelled = false;
    const sync = async () => {
      const sources = buildBasemapSources(maps, savedCountryId);
      if (!cancelled) {
        await syncLeafletBasemap({
          cancelled: () => cancelled,
          emptyTileDataUrl: EMPTY_TILE_DATA_URL,
          errorMessage: "Could not load the SIGINT replay basemap.",
          leaflet,
          map,
          onError: () => undefined,
          layerRef: basemapLayerRef,
          signatureRef: basemapSignatureRef,
          sources,
        });
      }
    };

    void sync();
    return () => {
      cancelled = true;
    };
  }, [mapReady, maps, savedCountryId]);

  useEffect(() => {
    const map = mapRef.current;
    const leaflet = leafletRef.current;
    const pathLayer = pathLayerRef.current;
    if (!map || !leaflet || !pathLayer || !mapReady) {
      return;
    }

    pathLayer.clearLayers();
    if (points.length === 0) {
      return;
    }

    const latLngs = points.map((point) => [point.latitude, point.longitude] as [number, number]);
    const glowLine = leaflet.polyline(latLngs, {
      color: "rgba(24, 97, 173, 0.4)",
      weight: 8,
      opacity: 0.55,
    });
    pathLayer.addLayer(glowLine);

    const polyline = leaflet.polyline(latLngs, {
      color: "rgba(87, 215, 255, 0.86)",
      weight: 3,
      opacity: 0.92,
    });
    pathLayer.addLayer(polyline);

    if (lastTrackKeyRef.current !== trackKey) {
      lastTrackKeyRef.current = trackKey;
      if (points.length === 1) {
        map.setView([points[0].latitude, points[0].longitude], 7, { animate: false });
      } else {
        map.fitBounds(polyline.getBounds().pad(0.42), { animate: false });
      }
    }
  }, [activeIndex, mapReady, points, trackKey]);

  useEffect(() => {
    const leaflet = leafletRef.current;
    const activeMarkerLayer = activeMarkerLayerRef.current;
    if (!leaflet || !activeMarkerLayer || !mapReady) {
      return;
    }

    activeMarkerLayer.clearLayers();
    if (points.length === 0) {
      return;
    }

    const safeIndex = Math.max(0, Math.min(activeIndex, points.length - 1));
    const activePoint = points[safeIndex];
    const halo = leaflet.circleMarker([activePoint.latitude, activePoint.longitude], {
      radius: activePoint.kind === "adsb" ? 15 : 13,
      weight: 2,
      color: "rgba(255, 104, 104, 0.86)",
      fillColor: "rgba(255, 104, 104, 0.14)",
      fillOpacity: 1,
      interactive: false,
    });
    activeMarkerLayer.addLayer(halo);

    const marker = activePoint.kind === "adsb"
      ? leaflet.marker([activePoint.latitude, activePoint.longitude], {
        icon: buildReplayAircraftIcon(leaflet, activePoint),
        keyboard: false,
      })
      : leaflet.marker([activePoint.latitude, activePoint.longitude], {
        icon: buildReplayVesselIcon(leaflet, activePoint),
        keyboard: false,
      });
    activeMarkerLayer.addLayer(marker);
  }, [activeIndex, mapReady, points]);

  return (
    <div className="relative isolate h-full w-full">
      <div
        className={cx(
          "ais-map h-full w-full",
          maps?.kind === "pmtiles" && "ais-map--blue-dark",
        )}
        ref={mapHostRef}
      />

      <div className="pointer-events-none absolute bottom-3 left-3 z-[1200] max-w-xs rounded border border-white/[0.07] bg-[rgba(4,8,15,0.72)] px-2.5 py-1.5 backdrop-blur-sm">
        <p className="font-mono text-[9px] leading-4 text-[var(--muted)]">
          {maps?.attribution ?? "© OpenStreetMap contributors"}
        </p>
      </div>
    </div>
  );
}

export function SigintModule({ location }: SigintModuleProps) {
  const [tab, setTab] = useState<SigintCaptureTab>("captures");
  const search = useSearchParams().toString();
  const linked = useMemo(() => linkedCaptureFilters(search), [search]);
  const validLink = linked !== null;
  const [filters, setFilters] = useState(() => linked ?? DEFAULT_CAPTURE_FILTERS);
  const handledSearch = useRef<string | null>(null);
  const [captureOffset, setCaptureOffset] = useState(0);
  const [capturePage, setCapturePage] = useState(EMPTY_CAPTURE_PAGE);
  const { items: captureItems, counts: captureCounts, pagination, filterOptions: filterOptionCounts } = capturePage;
  const [savedFilterViews, setSavedFilterViews] = useState<SigintSavedFilterView[]>([]);
  const [savedViewName, setSavedViewName] = useState("");
  const [savedViewEditorOpen, setSavedViewEditorOpen] = useState(false);
  const [capturesLoading, setCapturesLoading] = useState(true);
  const [capturesError, setCapturesError] = useState("");
  const [selectedCaptureId, setSelectedCaptureId] = useState("");
  const [loadedCaptureDetail, setCaptureDetail] = useState<SigintCaptureDetail | null>(null);
  const [captureDetailLoading, setCaptureDetailLoading] = useState(false);
  const [captureDetailError, setCaptureDetailError] = useState("");
  const [reviewDrafts, setReviewDrafts] = useState(() => new Map<string, ReviewDraft>());
  const captureDetail = loadedCaptureDetail?.id === selectedCaptureId ? loadedCaptureDetail : null;
  const reviewDraft = reviewDrafts.get(selectedCaptureId);
  const editableReview = reviewDraft?.state === "saved" ? undefined : reviewDraft?.input;
  const reviewStatus = editableReview?.status ?? captureDetail?.reviewStatus ?? "pending";
  const reviewPriority = editableReview?.priority ?? captureDetail?.reviewPriority ?? "normal";
  const reviewNotes = editableReview?.notes ?? captureDetail?.reviewNotes ?? "";
  const noteSaveState = reviewDraft?.kind === "notes" ? reviewDraft.state : "idle";
  const noteSaveError = reviewDraft?.error;
  const [layoutPrefs, setLayoutPrefs] = useState<SigintLayoutPrefs>({
    filtersCollapsed: false,
    detailCollapsed: false,
    filterWidth: DEFAULT_FILTER_WIDTH,
    detailWidth: DEFAULT_DETAIL_WIDTH,
  });
  const [linkedLayout, setLinkedLayout] = useState<Partial<SigintLayoutPrefs> | null>(null);
  const layout = linkedLayout ? { ...layoutPrefs, ...linkedLayout } : layoutPrefs;
  const setLayout = (update: (current: SigintLayoutPrefs) => SigintLayoutPrefs) => {
    if (linkedLayout) setLinkedLayout((current) => update({ ...layoutPrefs, ...current }));
    else setLayoutPrefs(update);
  };
  const [layoutReady, setLayoutReady] = useState(false);
  const [narrowLayout, setNarrowLayout] = useState(false);

  const [maps, setMaps] = useState<OfflineMapSummary | null>(null);
  const [mapsError, setMapsError] = useState("");
  const [trackItems, setTrackItems] = useState<SigintTrackSummary[]>([]);
  const [tracksLoading, setTracksLoading] = useState(false);
  const [tracksError, setTracksError] = useState("");
  const [selectedTrackKey, setSelectedTrackKey] = useState("");
  const [trackHistory, setTrackHistory] = useState<AdsbTrackHistoryResponse | AisTrackHistoryResponse | null>(null);
  const [trackHistoryLoading, setTrackHistoryLoading] = useState(false);
  const [trackHistoryError, setTrackHistoryError] = useState("");
  const [replayIndex, setReplayIndex] = useState(0);
  const [replayPlaying, setReplayPlaying] = useState(false);
  const capturesRequestRef = useRef<{ controller: AbortController; foreground: boolean } | null>(null);
  const detailRequestRef = useRef<AbortController | null>(null);
  const selectedCaptureRef = useRef("");
  const refreshCapturesRef = useRef<(() => void) | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const reviewDraftsRef = useRef(reviewDrafts);
  const reviewSavesRef = useRef(new Set<string>());
  const noteTimersRef = useRef(new Map<string, number>());
  const captureScrollRef = useRef<HTMLDivElement>(null);
  const scrollAnchorRef = useRef<{ id: string; top: number } | null>(null);

  const trackKind = tab === "ais" ? "ais" : "adsb";
  const activeTrack = useMemo(
    () => trackItems.find((item) => item.key === selectedTrackKey) ?? null,
    [selectedTrackKey, trackItems],
  );
  const replayPoints = useMemo(() => buildReplayPoints(tab, trackHistory), [tab, trackHistory]);
  const activeFilterChips = useMemo(() => buildSigintFilterChips(filters), [filters]);
  useEffect(() => {
    setLayoutPrefs(loadSigintLayoutPrefs());
    setSavedFilterViews(deserializeSigintSavedViews(window.localStorage.getItem(SIGINT_SAVED_VIEWS_STORAGE_KEY)));
    setLayoutReady(true);
    return () => resizeCleanupRef.current?.();
  }, []);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 1159px)");
    const sync = () => {
      setNarrowLayout(query.matches);
      if (query.matches) {
        setLayoutPrefs((current) => ({ ...current, filtersCollapsed: true, detailCollapsed: true }));
      } else {
        setLayoutPrefs(loadSigintLayoutPrefs());
      }
    };
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (!layoutReady || narrowLayout) return;
    window.localStorage.setItem(SIGINT_LAYOUT_STORAGE_KEY, JSON.stringify(layoutPrefs));
  }, [layoutPrefs, layoutReady, narrowLayout]);

  function saveCurrentFilterView(): void {
    const name = savedViewName.trim();
    if (!name) return;
    setSavedFilterViews((current) => {
      const next = [...current, {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: name.slice(0, 48),
        filters: { ...filters },
      }];
      window.localStorage.setItem(SIGINT_SAVED_VIEWS_STORAGE_KEY, serializeSigintSavedViews(next));
      return next;
    });
    setSavedViewName("");
    setSavedViewEditorOpen(false);
  }

  function removeSavedFilterView(id: string): void {
    setSavedFilterViews((current) => {
      const next = current.filter((view) => view.id !== id);
      window.localStorage.setItem(SIGINT_SAVED_VIEWS_STORAGE_KEY, serializeSigintSavedViews(next));
      return next;
    });
  }

  const chooseCapture = useCallback((id: string) => {
    if (selectedCaptureRef.current === id) return;
    selectedCaptureRef.current = id;
    detailRequestRef.current?.abort();
    setCaptureDetail(null);
    setCaptureDetailLoading(!!id);
    setCaptureDetailError("");
    setSelectedCaptureId(id);
  }, []);

  const loadCaptures = useCallback(async (mode: "foreground" | "background" | "revalidate") => {
    if (!validLink || (mode === "background" && capturesRequestRef.current)) return;
    const foreground = mode === "foreground" || capturesRequestRef.current?.foreground === true;
    capturesRequestRef.current?.controller.abort();
    const controller = new AbortController();
    capturesRequestRef.current = { controller, foreground };
    if (foreground) {
      setCapturesLoading(true);
      setCapturesError("");
    }
    try {
      const page = await fetchSigintCaptures({ ...filters, offset: captureOffset }, controller.signal);
      if (controller.signal.aborted) return;
      if (foreground) {
        scrollAnchorRef.current = null;
        if (captureScrollRef.current) captureScrollRef.current.scrollTop = 0;
      } else {
        const scroll = captureScrollRef.current;
        if (scroll && scroll.scrollTop > 0) {
          const top = scroll.getBoundingClientRect().top;
          const bottom = top + scroll.clientHeight;
          const anchor = Array.from(scroll.querySelectorAll<HTMLElement>("[data-capture-row]")).find((row) => {
            const rect = row.getBoundingClientRect();
            return rect.bottom > top && rect.top < bottom && page.items.some((item) => item.id === row.dataset.captureRow);
          });
          if (anchor?.dataset.captureRow) {
            scrollAnchorRef.current = { id: anchor.dataset.captureRow, top: anchor.getBoundingClientRect().top };
          }
        }
      }
      setCapturePage(page);
      setCapturesError("");
      const selected = selectedCaptureRef.current;
      if (!selected || (foreground && !page.items.some((item) => item.id === selected))) {
        chooseCapture(page.items[0]?.id ?? "");
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setCapturesError(error instanceof Error ? error.message : "Could not load capture queue.");
      }
    } finally {
      if (capturesRequestRef.current?.controller === controller) {
        capturesRequestRef.current = null;
        setCapturesLoading(false);
      }
    }
  }, [captureOffset, chooseCapture, filters, validLink]);

  useLayoutEffect(() => {
    const scroll = captureScrollRef.current;
    const anchor = scrollAnchorRef.current;
    scrollAnchorRef.current = null;
    if (!scroll || !anchor) return;
    const row = Array.from(scroll.querySelectorAll<HTMLElement>("[data-capture-row]")).find((item) => item.dataset.captureRow === anchor.id);
    if (row) scroll.scrollTop += row.getBoundingClientRect().top - anchor.top;
  }, [capturePage]);

  const detailAnalysis = filters.savedWindow || filters.captureId ? "existing" : "auto";
  const loadCaptureDetail = useCallback(async (id: string, background = false) => {
    if (background && (detailRequestRef.current || reviewSavesRef.current.has(id))) return;
    detailRequestRef.current?.abort();
    const controller = new AbortController();
    detailRequestRef.current = controller;
    try {
      const detail = await fetchSigintCaptureDetail(id, controller.signal, detailAnalysis);
      if (controller.signal.aborted || selectedCaptureRef.current !== id) return;
      setCaptureDetail(detail);
      setCaptureDetailError("");
    } catch (error) {
      if (!background && !controller.signal.aborted && selectedCaptureRef.current === id) {
        setCaptureDetailError(error instanceof Error ? error.message : "Could not load capture detail.");
      }
    } finally {
      if (detailRequestRef.current === controller) {
        detailRequestRef.current = null;
        setCaptureDetailLoading(false);
      }
    }
  }, [detailAnalysis]);

  useEffect(() => {
    if (tab !== "captures" || !validLink) return;
    let initialApplied = false;
    const applyFilters = () => {
      initialApplied = true;
      void loadCaptures("foreground");
    };
    const initial = window.setTimeout(applyFilters, 180);
    refreshCapturesRef.current = () => {
      window.clearTimeout(initial);
      if (!initialApplied) applyFilters();
      else void loadCaptures("revalidate");
    };
    const tick = () => {
      if (document.visibilityState === "hidden") return;
      void loadCaptures("background");
      if (selectedCaptureRef.current) void loadCaptureDetail(selectedCaptureRef.current, true);
    };
    const interval = window.setInterval(tick, CAPTURE_REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
      refreshCapturesRef.current = null;
      capturesRequestRef.current?.controller.abort();
      capturesRequestRef.current = null;
    };
  }, [validLink, loadCaptureDetail, loadCaptures, tab]);

  useEffect(() => {
    if (selectedCaptureId && tab === "captures") void loadCaptureDetail(selectedCaptureId);
    return () => {
      detailRequestRef.current?.abort();
      detailRequestRef.current = null;
    };
  }, [loadCaptureDetail, selectedCaptureId, tab]);

  useEffect(() => {
    let cancelled = false;

    const loadMaps = async () => {
      try {
        const payload = await fetchMaps();
        if (!cancelled) {
          setMaps(payload.maps);
          setMapsError("");
        }
      } catch (error) {
        if (!cancelled) {
          setMapsError(error instanceof Error ? error.message : "Could not load map basemap.");
        }
      }
    };

    void loadMaps();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (tab === "captures") {
      return;
    }

    let cancelled = false;
    const loadTracks = async () => {
      setTracksLoading(true);
      try {
        const payload = await fetchSigintTrackSummaries(trackKind, 160);
        if (cancelled) {
          return;
        }
        setTrackItems(payload.items);
        setTracksError("");
      } catch (error) {
        if (!cancelled) {
          setTracksError(error instanceof Error ? error.message : "Could not load route targets.");
        }
      } finally {
        if (!cancelled) {
          setTracksLoading(false);
        }
      }
    };

    void loadTracks();
    return () => {
      cancelled = true;
    };
  }, [tab, trackKind]);

  useEffect(() => {
    if (tab === "captures") {
      return;
    }

    if (!trackItems.some((item) => item.key === selectedTrackKey)) {
      setSelectedTrackKey(trackItems[0]?.key ?? "");
    }
  }, [selectedTrackKey, tab, trackItems]);

  useEffect(() => {
    if (tab === "captures" || !selectedTrackKey) {
      setTrackHistory(null);
      setTrackHistoryError("");
      return;
    }

    setTrackHistory(null);
    setTrackHistoryError("");
    setReplayPlaying(false);

    let cancelled = false;
    const loadHistory = async () => {
      setTrackHistoryLoading(true);
      try {
        const payload = await fetchSigintTrackHistory(trackKind, selectedTrackKey);
        if (cancelled) {
          return;
        }
        setTrackHistory(payload);
        setTrackHistoryError("");
      } catch (error) {
        if (!cancelled) {
          setTrackHistoryError(error instanceof Error ? error.message : "Could not load route history.");
        }
      } finally {
        if (!cancelled) {
          setTrackHistoryLoading(false);
        }
      }
    };

    void loadHistory();
    return () => {
      cancelled = true;
    };
  }, [selectedTrackKey, tab, trackKind]);

  useEffect(() => {
    setReplayPlaying(false);
    setReplayIndex(replayPoints.length > 0 ? replayPoints.length - 1 : 0);
  }, [replayPoints]);

  useEffect(() => {
    if (!replayPlaying || replayPoints.length <= 1) {
      return;
    }

    const interval = window.setInterval(() => {
      setReplayIndex((current) => {
        if (current >= replayPoints.length - 1) {
          setReplayPlaying(false);
          return current;
        }

        return current + 1;
      });
    }, 240);

    return () => clearInterval(interval);
  }, [replayPlaying, replayPoints.length]);

  function setReviewDraft(id: string, draft: ReviewDraft): void {
    const next = new Map(reviewDraftsRef.current);
    next.set(id, draft);
    reviewDraftsRef.current = next;
    setReviewDrafts(next);
  }

  async function saveReview(id: string): Promise<void> {
    const timer = noteTimersRef.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    noteTimersRef.current.delete(id);
    if (reviewSavesRef.current.has(id)) return;
    reviewSavesRef.current.add(id);
    try {
      // Only one PATCH at a time per capture. Edits made while it is in
      // flight are sent next; switching captures never reassigns a draft.
      while (true) {
        const draft = reviewDraftsRef.current.get(id);
        if (!draft || draft.state === "saved") break;
        setReviewDraft(id, { ...draft, state: "saving", error: undefined });
        try {
          const detail = await updateSigintCaptureReview(id, draft.input);
          if (selectedCaptureRef.current === id) {
            detailRequestRef.current?.abort();
            setCaptureDetailLoading(false);
            setCaptureDetailError("");
            setCaptureDetail(detail);
          }
          setCapturePage((page) => ({ ...page, items: page.items.map((item) => item.id === id ? detail : item) }));
          refreshCapturesRef.current?.();
          if (reviewDraftsRef.current.get(id)?.input !== draft.input) continue;
          setReviewDraft(id, { ...draft, state: "saved", error: undefined });
          break;
        } catch (error) {
          if (reviewDraftsRef.current.get(id)?.input !== draft.input) continue;
          setReviewDraft(id, { ...draft, state: "error", error: error instanceof Error ? error.message : "Could not save the review." });
          break;
        }
      }
    } finally {
      reviewSavesRef.current.delete(id);
    }
  }

  function editReview(input: SigintReviewUpdateInput, kind: ReviewDraft["kind"]): void {
    if (!captureDetail) return;
    const id = captureDetail.id;
    setReviewDraft(id, { input, kind, state: "dirty" });
    if (kind === "review") {
      void saveReview(id);
      return;
    }
    window.clearTimeout(noteTimersRef.current.get(id));
    noteTimersRef.current.set(id, window.setTimeout(() => void saveReview(id), NOTE_AUTOSAVE_MS));
  }

  function flushDirtyNotes(id: string): void {
    if (reviewDraftsRef.current.get(id)?.state === "dirty") void saveReview(id);
  }

  useEffect(() => {
    const drafts = reviewDraftsRef;
    const timers = noteTimersRef.current;
    const warnAboutUnsavedNotes = (event: BeforeUnloadEvent) => {
      if ([...drafts.current.values()].some((draft) => draft.state !== "saved")) event.preventDefault();
    };
    window.addEventListener("beforeunload", warnAboutUnsavedNotes);
    return () => {
      window.removeEventListener("beforeunload", warnAboutUnsavedNotes);
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const applyLinkedScope = useEffectEvent((value: string) => {
    const next = linkedCaptureFilters(value);
    flushDirtyNotes(selectedCaptureRef.current);
    chooseCapture("");
    setFilters(next ?? DEFAULT_CAPTURE_FILTERS);
    setCaptureOffset(0);
    setCapturesLoading(!!next);
    setCapturePage(EMPTY_CAPTURE_PAGE);
    setCapturesError("");
    setTab("captures");
    setLinkedLayout(next?.captureId ? { filtersCollapsed: true, detailCollapsed: false } : null);
  });

  useEffect(() => {
    if (handledSearch.current === search) return;
    handledSearch.current = search;
    applyLinkedScope(search);
  }, [search]);

  function changeFilters(update: (previous: SigintCaptureListFilters) => SigintCaptureListFilters): void {
    const next = update(filters);
    if ((!linked || linked.savedWindow || linked.captureId || linked.reviewStatus === "pending")
      && (!linked || next.savedWindow !== filters.savedWindow || next.captureId !== filters.captureId
        || next.reviewStatus !== filters.reviewStatus)) {
      const params = new URLSearchParams(search);
      for (const key of ["savedFrom", "savedBefore", "capture", "reviewStatus"]) params.delete(key);
      if (next.savedWindow) {
        params.set("savedFrom", String(next.savedWindow.fromMs));
        params.set("savedBefore", String(next.savedWindow.toMs));
      }
      if (next.captureId) params.set("capture", next.captureId);
      if (next.reviewStatus === "pending" && (next.captureId || next.savedWindow)) params.set("reviewStatus", "pending");
      const updatedSearch = params.toString();
      handledSearch.current = updatedSearch;
      window.history.replaceState(null, "", `/sigint${updatedSearch ? `?${updatedSearch}` : ""}`);
      if (!next.captureId) setLinkedLayout(null);
    }
    setCapturesLoading(true);
    setCaptureOffset(0);
    setFilters(next);
  }

  function beginPanelResize(panel: "filters" | "detail", event: ReactMouseEvent<HTMLDivElement>): void {
    event.preventDefault();
    resizeCleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = panel === "filters" ? layout.filterWidth : layout.detailWidth;
    const onMove = (moveEvent: MouseEvent) => {
      const delta = moveEvent.clientX - startX;
      setLayout((current) => ({
        ...current,
        [panel === "filters" ? "filterWidth" : "detailWidth"]: panel === "filters"
          ? clampPanelWidth(startWidth + delta, MIN_FILTER_WIDTH, MAX_FILTER_WIDTH)
          : clampPanelWidth(startWidth - delta, MIN_DETAIL_WIDTH, MAX_DETAIL_WIDTH),
      }));
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
  }

  const activeReplayPoint =
    replayPoints.length > 0
      ? replayPoints[Math.max(0, Math.min(replayIndex, replayPoints.length - 1))]
      : null;
  const busyCaptureCount = useMemo(
    () => captureItems.filter((item) => isAnalysisBusy(item.analysisSummary)).length,
    [captureItems],
  );

  const hasActiveCaptureFilters = hasActiveSigintCaptureFilters(filters);

  function selectReviewStatus(status: SigintReviewStatus): void {
    editReview({ status, priority: priorityForReviewStatus(status, reviewPriority), notes: reviewNotes }, "review");
  }

  function selectReviewPriority(priority: SigintReviewPriority): void {
    editReview({ status: reviewStatus, priority, notes: reviewNotes }, "review");
  }

  function selectCapture(captureId: string): void {
    if (captureId !== selectedCaptureId) flushDirtyNotes(selectedCaptureId);
    chooseCapture(captureId);
  }

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {tab === "captures" ? (
        <div className="relative z-40 shrink-0 border-b border-cyan-300/15 bg-[rgba(4,9,17,0.98)] px-3 py-2.5 sm:px-5" data-testid="sigint-global-search">
          <span className="pointer-events-none absolute left-6 top-1/2 -translate-y-1/2 font-mono text-sm text-cyan-300/75 sm:left-8">⌕</span>
          <input
            aria-label="Search all SIGINT evidence text"
            className={cx(CLS_INPUT, "h-10 w-full pl-9 pr-10 font-mono text-[12px]")}
            placeholder="Search the capture archive…"
            title="Search transcripts, decoded MORSE, raw symbols, identifiers, labels or places"
            type="search"
            value={filters.q}
            onChange={(event) => changeFilters((current) => ({ ...current, q: event.target.value }))}
          />
          {filters.q ? (
            <button
              aria-label="Clear SIGINT evidence search"
              className="absolute right-6 top-1/2 -translate-y-1/2 font-mono text-sm text-[var(--muted)] transition hover:text-white sm:right-8"
              onClick={() => changeFilters((current) => ({ ...current, q: "" }))}
              type="button"
            >
              ×
            </button>
          ) : null}
        </div>
      ) : null}
      <div className={cx("relative flex min-h-0 min-w-0 flex-1 overflow-hidden", narrowLayout && "flex-col")}>
      {narrowLayout ? (
        <div className="z-30 flex shrink-0 items-center gap-2 border-b border-white/[0.07] bg-[rgba(5,11,19,0.97)] px-3 py-2">
          <button aria-label="Open filters" className={CLS_BTN_GHOST} onClick={() => setLayout((current) => ({ ...current, filtersCollapsed: false, detailCollapsed: true }))} type="button">
            Filters
          </button>
          <p className="min-w-0 flex-1 truncate font-mono text-[10px] uppercase tracking-[0.18em] text-[var(--muted)]">
            SIGINT · {captureCounts.total.toLocaleString("en")}
          </p>
          <button aria-label="Open evidence detail" className={CLS_BTN_GHOST} disabled={!selectedCaptureId} onClick={() => setLayout((current) => ({ ...current, detailCollapsed: false, filtersCollapsed: true }))} type="button">
            Detail
          </button>
        </div>
      ) : null}
      {!narrowLayout && layout.filtersCollapsed ? (
        <button
          aria-label="Expand filters"
          className="flex w-10 shrink-0 items-start justify-center border-r border-white/8 bg-[rgba(4,8,16,0.76)] pt-4 font-mono text-xs text-cyan-200 transition hover:bg-white/[0.04]"
          onClick={() => setLayout((current) => ({ ...current, filtersCollapsed: false }))}
          title="Expand filters"
          type="button"
        >
          ›
        </button>
      ) : !narrowLayout || !layout.filtersCollapsed ? (
      <aside
        className={cx(
          "flex shrink-0 flex-col border-r border-white/8 bg-[rgba(4,8,16,0.96)]",
          narrowLayout ? "absolute inset-y-0 left-0 z-50 w-[min(22rem,calc(100vw-2rem))] shadow-2xl" : "relative",
        )}
        data-testid="sigint-filter-panel"
        style={narrowLayout ? undefined : { width: layout.filterWidth }}
      >
        <div className="border-b border-white/[0.07] px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <p className="font-mono text-[11px] uppercase tracking-[0.22em] text-cyan-200">SIGINT</p>
            <button
              aria-label={narrowLayout ? "Close filters" : "Collapse filters"}
              className="rounded border border-white/10 px-2 py-1 font-mono text-xs text-[var(--muted-strong)] transition hover:bg-white/[0.05] hover:text-white"
              onClick={() => setLayout((current) => ({ ...current, filtersCollapsed: true }))}
              title={narrowLayout ? "Close filters" : "Collapse filters"}
              type="button"
            >
              ‹
            </button>
          </div>
        </div>

        <div className="border-b border-white/[0.07] px-4 py-2.5">
          <div className="flex gap-1.5">
            {[
              { id: "captures", label: "Captures" },
              { id: "adsb", label: "ADS-B" },
              { id: "ais", label: "AIS" },
            ].map((item) => (
              <button
                key={item.id}
                className={cx(
                  "flex-1 whitespace-nowrap rounded border px-2 py-1.5 font-mono text-[9px] uppercase tracking-[0.1em] transition",
                  tab === item.id
                    ? "border-cyan-300/35 bg-cyan-300/10 text-cyan-100"
                    : "border-white/10 bg-white/[0.03] text-[var(--muted-strong)] hover:border-white/18 hover:bg-white/[0.05]",
                )}
                onClick={() => {
                  flushDirtyNotes(selectedCaptureId);
                  setTab(item.id as SigintCaptureTab);
                  if (narrowLayout) setLayout((current) => ({ ...current, filtersCollapsed: true }));
                }}
                type="button"
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {tab === "captures" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="grid shrink-0 grid-cols-2 border-b border-white/[0.07]">
              <div className="border-r border-white/[0.07] px-4 py-2.5">
                <p className="font-mono text-[9px] uppercase tracking-[0.18em] text-[var(--muted)]">Pending</p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-[var(--foreground)]">{captureCounts.pending}</p>
              </div>
              <div className="px-4 py-2.5">
                <p className="font-mono text-[9px] uppercase tracking-[0.18em] text-[var(--muted)]">Flagged</p>
                <p className={cx("mt-1 font-mono text-xl font-semibold tabular-nums", captureCounts.flagged > 0 ? "text-amber-200" : "text-[var(--foreground)]")}>{captureCounts.flagged}</p>
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--muted)]">Filters</p>
                  {hasActiveCaptureFilters ? (
                    <button
                      aria-label="Clear all capture filters"
                      className="font-mono text-[10px] uppercase tracking-[0.1em] text-cyan-300 hover:text-cyan-100"
                      onClick={() => changeFilters((current) => resetSigintCaptureFilters(current))}
                      type="button"
                    >
                      Clear all
                    </button>
                  ) : null}
                </div>

                <div className="mb-3">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--muted)]">Saved views</p>
                    <button
                      className="font-mono text-[10px] text-cyan-300 transition hover:text-cyan-100 disabled:opacity-40"
                      disabled={!hasActiveCaptureFilters}
                      onClick={() => {
                        setSavedViewName(activeFilterChips.map((chip) => chip.label).join(" + ") || "Current filters");
                        setSavedViewEditorOpen(true);
                      }}
                      type="button"
                    >
                      Save current
                    </button>
                  </div>
                  {savedViewEditorOpen ? (
                    <div className="mb-2 flex gap-1.5">
                      <input
                        aria-label="Saved view name"
                        autoFocus
                        className={cx(CLS_INPUT, "min-w-0 flex-1 py-1.5 text-[11px]")}
                        maxLength={48}
                        onChange={(event) => setSavedViewName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") saveCurrentFilterView();
                          if (event.key === "Escape") setSavedViewEditorOpen(false);
                        }}
                        value={savedViewName}
                      />
                      <button className={CLS_BTN_PRIMARY} disabled={!savedViewName.trim()} onClick={saveCurrentFilterView} type="button">Save</button>
                      <button className={CLS_BTN_GHOST} onClick={() => setSavedViewEditorOpen(false)} type="button">Cancel</button>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap gap-1.5">
                    {BUILTIN_SIGINT_FILTER_VIEWS.map((view) => (
                      <button
                        key={view.id}
                        className="rounded-full border border-white/10 bg-white/[0.03] px-2.5 py-1.5 font-mono text-[10px] text-[var(--muted-strong)] transition hover:border-cyan-300/30 hover:bg-cyan-300/[0.07] hover:text-cyan-100"
                        onClick={() => changeFilters((current) => applySigintFilterView(current, view.id))}
                        title={view.description}
                        type="button"
                      >
                        {view.label}
                      </button>
                    ))}
                    {savedFilterViews.map((view) => (
                      <span key={view.id} className="inline-flex overflow-hidden rounded-full border border-cyan-300/25 bg-cyan-300/[0.06]">
                        <button
                          className="px-2.5 py-1.5 font-mono text-[10px] text-cyan-100 transition hover:bg-cyan-300/[0.1]"
                          onClick={() => changeFilters(() => ({ ...view.filters, limit: DEFAULT_CAPTURE_FILTERS.limit }))}
                          type="button"
                        >
                          {view.name}
                        </button>
                        <button
                          aria-label={`Delete saved view: ${view.name}`}
                          className="border-l border-cyan-300/20 px-2 font-mono text-[10px] text-cyan-200/70 transition hover:bg-rose-300/10 hover:text-rose-100"
                          onClick={() => removeSavedFilterView(view.id)}
                          title="Delete saved view"
                          type="button"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                </div>

                {activeFilterChips.length > 0 ? (
                  <div className="mb-3 flex flex-wrap gap-1.5" aria-label="Active filters">
                    {activeFilterChips.map((chip) => (
                      <button
                        key={chip.id}
                        className="rounded border border-cyan-300/25 bg-cyan-300/[0.08] px-2 py-1 font-mono text-[10px] text-cyan-100 transition hover:bg-cyan-300/[0.14]"
                        onClick={() => changeFilters((current) => chip.clear(current))}
                        title={`Remove ${chip.label}`}
                        type="button"
                      >
                        {chip.label} ×
                      </button>
                    ))}
                  </div>
                ) : null}

                <p className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--muted)]">Review status</p>
                <div className="grid grid-cols-2 gap-1.5">
                  {REVIEW_FILTER_OPTIONS.map((option) => (
                    <button
                      key={option.id}
                      aria-label={option.label}
                      aria-pressed={filters.reviewStatus === option.id}
                      className={cx(
                        "rounded-md border px-2.5 py-2 text-left transition",
                        filters.reviewStatus === option.id
                          ? option.id === "all"
                            ? "border-cyan-300/30 bg-cyan-300/10 text-cyan-100"
                            : statusTone(option.id)
                          : "border-white/[0.07] bg-white/[0.025] text-[var(--muted-strong)] hover:border-white/15 hover:bg-white/[0.05]",
                        option.id === "all" && "col-span-2",
                      )}
                      onClick={() => changeFilters((current) => ({ ...current, reviewStatus: option.id }))}
                      type="button"
                    >
                      <span className="flex items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-[0.1em]">
                        <span>{option.shortLabel}</span>
                        <span className="tabular-nums text-[var(--muted)]">{filterOptionCounts.reviewStatus[option.id]}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="mb-1.5">
                  <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--muted)]">AI evidence</p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {ANALYSIS_FILTER_OPTIONS.map((option) => (
                    <button
                      key={option.id}
                      aria-label={`AI evidence: ${option.label}. ${option.hint}`}
                      aria-pressed={filters.analysis === option.id}
                      className={cx(
                        "rounded-full border px-2.5 py-1.5 font-mono text-[10px] transition",
                        filters.analysis === option.id
                          ? option.id === "voice" || option.id === "speech"
                            ? "border-emerald-300/35 bg-emerald-300/12 text-emerald-100"
                            : "border-cyan-300/35 bg-cyan-300/10 text-cyan-100"
                          : "border-white/[0.08] bg-white/[0.025] text-[var(--muted)] hover:border-white/16 hover:text-[var(--muted-strong)]",
                      )}
                      onClick={() => changeFilters((current) => ({ ...current, analysis: option.id }))}
                      type="button"
                    >
                      {option.label} <span className="opacity-60">{filterOptionCounts.analysis[option.id]}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <label className="flex cursor-pointer items-center gap-2 rounded border border-white/[0.07] bg-white/[0.03] px-2.5 py-2 text-[10px] text-[var(--muted-strong)] transition hover:bg-white/[0.05]">
                  <input
                    checked={filters.hasAudio}
                    type="checkbox"
                    onChange={(event) => changeFilters((current) => ({ ...current, hasAudio: event.target.checked }))}
                  />
                  WAV <span className="ml-auto font-mono text-[10px] text-[var(--muted)]">{filterOptionCounts.media.audio}</span>
                </label>

                <label className="flex cursor-pointer items-center gap-2 rounded border border-white/[0.07] bg-white/[0.03] px-2.5 py-2 text-[10px] text-[var(--muted-strong)] transition hover:bg-white/[0.05]">
                  <input
                    checked={filters.hasRawIq}
                    type="checkbox"
                    onChange={(event) => changeFilters((current) => ({ ...current, hasRawIq: event.target.checked }))}
                  />
                  Raw IQ <span className="ml-auto font-mono text-[10px] text-[var(--muted)]">{filterOptionCounts.media.rawIq}</span>
                </label>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto">
            <div className="border-b border-white/[0.07] px-4 py-3">
              <p className="font-mono text-[9px] uppercase tracking-[0.18em] text-[var(--muted)]">Replay scope</p>
              <p className="mt-2 text-sm leading-6 text-[var(--muted-strong)]">
                {tab === "adsb"
                  ? "Persisted aircraft tracks can be replayed from SQLite even after leaving the live ADS-B view."
                  : "Persisted vessel routes stay available for forensic review without reopening the live AIS module."}
              </p>
            </div>
            <div className="px-4 py-3">
              <p className="font-mono text-[9px] uppercase tracking-[0.18em] text-[var(--muted)]">Map context</p>
              <p className="mt-2 text-sm leading-6 text-[var(--muted-strong)]">
                {location?.catalogScope.countryName
                  ? `Using ${location.catalogScope.countryName} as the preferred offline basemap layer.`
                  : "Using the global basemap pack because no catalog country is selected."}
              </p>
              {mapsError ? (
                <p className="mt-2 text-xs text-amber-200">{mapsError}</p>
              ) : null}
            </div>
          </div>
        )}
        {!narrowLayout ? (
          <div
            aria-hidden="true"
            className="absolute inset-y-0 right-0 z-30 w-1.5 cursor-col-resize bg-transparent transition hover:bg-cyan-300/20"
            onMouseDown={(event) => beginPanelResize("filters", event)}
          />
        ) : null}
      </aside>
      ) : null}

      <main className="flex min-h-0 min-w-0 flex-1 border-r border-white/8 bg-black/10">
        {tab === "captures" ? (
          <div className="relative flex min-w-0 flex-1 flex-col" data-testid="sigint-capture-queue">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-white/[0.07] px-3 py-1.5 sm:px-5">
              <div className="flex items-center gap-2">
                <p className="font-mono text-[10px] uppercase tracking-[0.24em] text-[var(--muted)]">Queue</p>
                <span className="font-mono text-[11px] tabular-nums text-[var(--foreground)]">
                  {captureCounts.total.toLocaleString("en")}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {busyCaptureCount > 0 ? (
                  <span className="flex items-center gap-1 font-mono text-[9px] uppercase tracking-[0.14em] text-cyan-300">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cyan-300" />
                    AI · {busyCaptureCount}
                  </span>
                ) : null}
                {capturesLoading ? <Spinner /> : null}
                {pagination.offset > 0 || pagination.hasMore ? (
                  <div className="flex items-center gap-1 font-mono text-[10px]" role="group" aria-label="Capture queue pages">
                    <button aria-label="Previous page" title="Previous page" className={cx(CLS_BTN_GHOST, "min-h-8 min-w-8 px-1")} disabled={capturesLoading || pagination.offset === 0}
                      onClick={() => { setCapturesLoading(true); setCaptureOffset(Math.max(0, pagination.offset - pagination.limit)); }} type="button">‹</button>
                    <span className="whitespace-nowrap tabular-nums text-[var(--muted-strong)]">
                      {`${Math.floor(pagination.offset / pagination.limit) + 1} / ${Math.max(1, Math.ceil(captureCounts.total / pagination.limit))}`}
                    </span>
                    <button aria-label="Next page" title="Next page" className={cx(CLS_BTN_GHOST, "min-h-8 min-w-8 px-1")} disabled={capturesLoading || !pagination.hasMore}
                      onClick={() => { setCapturesLoading(true); setCaptureOffset(pagination.offset + pagination.limit); }} type="button">›</button>
                  </div>
                ) : null}
              </div>
            </div>
            {(!linked || filters.savedWindow || filters.captureId) ? (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b border-cyan-300/15 px-3 py-1.5 text-xs text-cyan-100">
                <span>{!linked ? "Invalid capture or saved time window." : filters.savedWindow
                  ? `Saved: ${formatSigintSavedWindow(filters.savedWindow)}` : "Linked capture"}</span>
                <button className="rounded border border-cyan-300/25 px-2 py-1 hover:bg-cyan-300/10" type="button"
                  onClick={() => changeFilters((current) => resetSigintCaptureFilters(current))}>Clear filters</button>
              </div>
            ) : null}
            {capturesError ? <p role="status" className="shrink-0 px-3 py-1 text-xs text-rose-200">{capturesError}</p> : null}

            <div ref={captureScrollRef} className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]">
              {captureItems.length === 0 && !capturesLoading && !capturesError ? (
                <div className="p-5 text-sm text-[var(--muted)]">No captures match the current filters.</div>
              ) : (
                captureItems.map((item) => {
                  const isActive = item.id === selectedCaptureId;
                  return (
                    <button
                      key={item.id}
                      data-capture-row={item.id}
                      aria-pressed={isActive}
                      className={cx(
                        "flex w-full flex-col border-b border-white/[0.05] px-3 py-2 text-left transition sm:px-5 sm:py-3",
                        isActive ? "border-l-accent bg-[var(--accent)]/[0.07]" : "border-l-clear hover:bg-white/[0.03]",
                      )}
                      onClick={() => selectCapture(item.id)}
                      type="button"
                    >
                      <div className="flex w-full items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className={cx("font-mono text-[9px] uppercase tracking-[0.2em]", moduleTone(item.module))}>
                              {compactModuleLabel(item.module)}
                            </span>
                            <span className={cx("rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em]", statusTone(item.reviewStatus))}>
                              {item.reviewStatus}
                            </span>
                            {item.reviewPriority === "high" ? (
                              <span className="rounded border border-amber-300/25 bg-amber-300/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em] text-amber-100">
                                ★
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-1 truncate font-semibold text-[var(--foreground)]">{item.label}</p>
                          <p className="mt-0.5 font-mono text-[10px] text-[var(--muted)]">
                            {formatFrequency(item.freqMhz)} · {item.locationLabel}
                          </p>
                        </div>

                        <div className="shrink-0 text-right">
                          <p className="font-mono text-[10px] text-[var(--muted-strong)]">{formatTimestamp(item.startedAt)}</p>
                          <p className="mt-0.5 font-mono text-[9px] text-[var(--muted)]">{formatDuration(item.durationMs)}</p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 not-empty:mt-1">
                        {item.audioCapture ? (
                          <span className="rounded border border-emerald-300/25 bg-emerald-300/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em] text-emerald-100">
                            WAV
                          </span>
                        ) : null}
                        {item.rawIqCapture ? (
                          <span className="rounded border border-cyan-300/25 bg-cyan-300/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em] text-cyan-100">
                            IQ
                          </span>
                        ) : null}
                        {item.morseSummary ? (
                          <span className="rounded border border-violet-300/25 bg-violet-300/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em] text-violet-100">
                            MORSE · {formatAnalysisPercent(item.morseSummary.confidence)}
                          </span>
                        ) : item.analysisSummary.status !== "none" ? (
                          <span className={cx("rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em]", analysisSummaryTone(item.analysisSummary))}>
                            {isAnalysisBusy(item.analysisSummary) ? <>{analysisLabel(item.analysisSummary)}</> : `AI · ${analysisLabel(item.analysisSummary)}`}
                          </span>
                        ) : null}
                        {item.locationSource ? (
                          <span className="rounded border border-white/10 bg-white/[0.03] px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em] text-[var(--muted)]">
                            {item.locationSource}
                          </span>
                        ) : null}
                      </div>
                      {item.transcriptPreview ? (
                        <div className="mt-1 rounded border border-white/[0.06] bg-black/15 px-2.5 py-2">
                          <p className="font-mono text-[8px] uppercase tracking-[0.16em] text-[var(--muted)]">
                            {item.transcriptPreview.language === "morse" ? "Decoded MORSE" : "Transcript"}
                          </p>
                          <p className="mt-1 line-clamp-2 font-mono text-[11px] leading-5 text-[var(--foreground)]">
                            {item.transcriptPreview.text}
                          </p>
                        </div>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>

            {captureDetail ? (
              <div className="z-20 shrink-0 px-2 pb-2 pt-1 sm:px-3 sm:pb-3" data-testid="sigint-capture-queue-review-bar">
                <div className="rounded-xl border border-cyan-300/20 bg-[rgba(5,11,19,0.96)] p-2 shadow-[0_8px_24px_rgba(0,0,0,0.36)] sm:p-3">
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                    <p className="font-mono text-[10px] uppercase tracking-wide text-cyan-100">Review decision</p>
                    {reviewDraft?.kind === "review" ? (
                      <div className="flex items-center gap-2 font-mono text-[10px]">
                        <span aria-live="polite" className={reviewDraft.state === "error" ? "text-rose-200" : "text-[var(--muted-strong)]"}>
                          {reviewDraft.state === "saved" ? "Review saved" : reviewDraft.state === "error" ? reviewDraft.error : "Saving review…"}
                        </span>
                        {reviewDraft.state === "error" ? (
                          <button className={CLS_BTN_GHOST} onClick={() => void saveReview(captureDetail.id)} type="button">Retry</button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="grid grid-cols-[1fr_.85fr_1fr_1.25fr] gap-1" role="group" aria-label="Review decision">
                    {(["pending", "kept", "flagged", "discarded"] as SigintReviewStatus[]).map((status) => (
                      <button
                        key={status}
                        aria-label={`Review decision: ${status}`}
                        aria-pressed={reviewStatus === status}
                        className={cx(
                          "min-h-10 rounded-md border px-1 text-[11px] font-medium capitalize transition",
                          reviewStatus === status
                            ? statusTone(status)
                            : "border-white/10 bg-white/[0.03] text-[var(--muted-strong)] hover:border-white/18 hover:bg-white/[0.05]",
                        )}
                        onClick={() => selectReviewStatus(status)}
                        type="button"
                      >
                        {status}
                      </button>
                    ))}
                  </div>
                  {reviewStatus !== "discarded" ? (
                    <div className="mt-1 flex items-center justify-between gap-2" role="group" aria-label="Review priority">
                      <p className="font-mono text-[10px] uppercase tracking-wide text-[var(--muted)]">Priority</p>
                      <div className="flex gap-1">
                        {(["normal", "high"] as SigintReviewPriority[]).map((priority) => (
                          <button
                            key={priority}
                            aria-label={`Review priority: ${priority}`}
                            aria-pressed={reviewPriority === priority}
                            className={cx(
                              "min-h-9 min-w-14 rounded border px-2 text-[11px] font-medium capitalize transition",
                              reviewPriority === priority
                                ? "border-amber-300/25 bg-amber-300/10 text-amber-100"
                                : "border-white/10 bg-white/[0.03] text-[var(--muted-strong)] hover:border-white/18 hover:bg-white/[0.05]",
                            )}
                            onClick={() => selectReviewPriority(priority)}
                            type="button"
                          >
                            {priority}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex items-center justify-between border-b border-white/[0.07] px-5 py-2.5">
              <div className="flex items-center gap-3">
                <p className="font-mono text-[10px] uppercase tracking-[0.24em] text-[var(--muted)]">
                  {tab === "adsb" ? "Aircraft archive" : "Vessel archive"}
                </p>
                <span className="font-mono text-[11px] tabular-nums text-[var(--foreground)]">{trackItems.length}</span>
              </div>
              {tracksLoading ? <Spinner /> : null}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {tracksError ? (
                <div className="p-5 text-sm text-rose-200">{tracksError}</div>
              ) : trackItems.length === 0 && !tracksLoading ? (
                <div className="p-5 text-sm text-[var(--muted)]">No persisted route targets yet.</div>
              ) : (
                trackItems.map((item) => {
                  const isActive = item.key === selectedTrackKey;
                  return (
                    <button
                      key={item.key}
                      className={cx(
                        "flex w-full flex-col gap-2 border-b border-white/[0.05] px-5 py-4 text-left transition",
                        isActive ? "bg-[var(--accent)]/10" : "hover:bg-white/[0.03]",
                      )}
                      onClick={() => setSelectedTrackKey(item.key)}
                      type="button"
                    >
                      <div className="flex items-center justify-between gap-4">
                        <div className="min-w-0">
                          <p className="truncate text-lg font-semibold text-[var(--foreground)]">{item.label}</p>
                          <p className="mt-1 truncate text-sm text-[var(--muted)]">{item.secondaryLabel}</p>
                        </div>
                        <div className="text-right">
                          <p className="font-mono text-[11px] text-[var(--foreground)]">{item.pointCount.toLocaleString("en")}</p>
                          <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-[var(--muted)]">points</p>
                        </div>
                      </div>
                      <p className="font-mono text-[10px] text-[var(--muted)]">
                        {item.sourceLabel} · {formatTimestamp(item.lastSeenAt)}
                      </p>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}
      </main>

      {!narrowLayout && layout.detailCollapsed ? (
        <button
          aria-label="Expand evidence detail"
          className="flex w-10 shrink-0 items-start justify-center bg-[rgba(6,12,20,0.78)] pt-4 font-mono text-xs text-cyan-200 transition hover:bg-white/[0.04]"
          onClick={() => setLayout((current) => ({ ...current, detailCollapsed: false }))}
          title="Expand evidence detail"
          type="button"
        >
          ‹
        </button>
      ) : !narrowLayout || !layout.detailCollapsed ? (
      <aside
        className={cx(
          "flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden bg-[rgba(6,12,20,0.97)]",
          narrowLayout ? "absolute inset-y-0 right-0 z-50 w-full max-w-[34rem] shadow-2xl" : "relative",
        )}
        data-testid="sigint-evidence-detail"
        style={narrowLayout ? undefined : { width: layout.detailWidth }}
      >
        {tab === "captures" ? (
          <>
            <div className="border-b border-white/[0.07] px-5 py-4">
              <div className="flex items-center justify-between gap-3">
                <p className="font-mono text-[10px] uppercase tracking-[0.2em] text-[var(--muted)]">Evidence detail</p>
                <button
                  aria-label={narrowLayout ? "Close evidence detail" : "Collapse evidence detail"}
                  className="rounded border border-white/10 px-2 py-1 font-mono text-xs text-[var(--muted-strong)] transition hover:bg-white/[0.05] hover:text-white"
                  onClick={() => setLayout((current) => ({ ...current, detailCollapsed: true }))}
                  title={narrowLayout ? "Close evidence detail" : "Collapse evidence detail"}
                  type="button"
                >
                  ›
                </button>
              </div>
              {captureDetailLoading ? <p className="mt-3 text-sm text-[var(--muted)]">Loading capture...</p> : null}
              {captureDetailError ? <p className="mt-3 text-sm text-rose-200">{captureDetailError}</p> : null}
            </div>

            {captureDetail ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="min-h-0 flex-1 overflow-y-auto">
                {/* Header: module label, title, freq, status + capture buttons */}
                <div className="border-b border-white/[0.07] px-5 py-4">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <p className={cx("font-mono text-[9px] uppercase tracking-[0.22em]", moduleTone(captureDetail.module))}>
                        {captureDetail.module}
                      </p>
                      <h3 className="mt-1 truncate text-xl font-semibold text-[var(--foreground)]">{captureDetail.label}</h3>
                      <p className="mt-1 font-mono text-[11px] text-[var(--muted)]">
                        {formatFrequency(captureDetail.freqMhz)} · {captureDetail.locationLabel}
                      </p>
                    </div>
                    <span className={cx("shrink-0 rounded border px-2.5 py-1 font-mono text-[9px] uppercase tracking-[0.18em]", statusTone(captureDetail.reviewStatus))}>
                      {captureDetail.reviewStatus}
                    </span>
                  </div>
                  {(captureDetail.audioCapture || captureDetail.rawIqCapture) ? (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {captureDetail.audioCapture ? (
                        <CaptureFileButton className={CLS_BTN_PRIMARY} file={captureDetail.audioCapture}>
                          Download WAV
                        </CaptureFileButton>
                      ) : null}
                      {captureDetail.rawIqCapture ? (
                        <CaptureFileButton className={CLS_BTN_GHOST} file={captureDetail.rawIqCapture}>
                          Download IQ
                        </CaptureFileButton>
                      ) : null}
                    </div>
                  ) : null}
                  {captureDetail.audioCapture ? (
                    <AuthenticatedCaptureAudio className="mt-3 h-9 w-full" file={captureDetail.audioCapture} />
                  ) : null}
                </div>

                {/* Signal metadata — flat 2-col data grid */}
                <div className="border-b border-white/[0.07]">
                  <div className="border-b border-white/[0.05] px-5 py-2.5">
                    <p className="font-mono text-[9px] uppercase tracking-[0.22em] text-[var(--muted)]">Signal metadata</p>
                  </div>
                  <div className="divide-y divide-white/[0.05]">
                    {(([
                      ["Captured at", formatTimestamp(captureDetail.startedAt)],
                      ["Duration", formatDuration(captureDetail.durationMs)],
                      ["Demod", captureDetail.demodMode?.toUpperCase() ?? "—"],
                      ["Source", captureDetail.locationSourceDetail ?? captureDetail.locationSource ?? "—"],
                      ["Coordinates", formatCoordinatePair(captureDetail.resolvedLatitude, captureDetail.resolvedLongitude)],
                      ["Device", [captureDetail.deviceLabel, captureDetail.deviceSerial].filter(Boolean).join(" · ") || "—"],
                      ["RF gains", `LNA ${captureDetail.lna ?? "—"} · VGA ${captureDetail.vga ?? "—"}`],
                      ["Vol / squelch", `${captureDetail.audioGain?.toFixed(1) ?? "—"}× · ${captureDetail.squelch?.toFixed(4) ?? "—"}`],
                      ["Signal", `RMS ${captureDetail.rmsPeak?.toFixed(4) ?? "—"} · RF ${captureDetail.rfPeak?.toFixed(4) ?? "—"}`],
                      ["Reason", captureDetail.reason],
                    ] as [string, string][]).reduce<[string, string][][]>((acc, item, i) => {
                      if (i % 2 === 0) acc.push([item]);
                      else acc[acc.length - 1].push(item);
                      return acc;
                    }, [])).map((row) => (
                      <div key={row[0][0]} className="grid grid-cols-2 divide-x divide-white/[0.05]">
                        {row.map(([label, value]) => (
                          <div key={label} className="px-4 py-2.5">
                            <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-[var(--muted)]">{label}</p>
                            <p className="mt-0.5 font-mono text-[11px] text-[var(--foreground)]">{value}</p>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="border-b border-white/[0.07]">
                  <div className="border-b border-white/[0.05] px-5 py-2.5">
                    <p className="font-mono text-[9px] uppercase tracking-[0.22em] text-[var(--muted)]">
                      {captureDetail.morseSummary ? "MORSE decode" : "AI summary"}
                    </p>
                  </div>
                  {captureDetail.morseSummary ? (
                    <div>
                      <div className="space-y-3 px-5 py-4">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded border border-violet-300/30 bg-violet-300/10 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.16em] text-violet-100">
                            {captureDetail.morseSummary.status}
                          </span>
                          <span className="rounded border border-cyan-300/25 bg-cyan-300/10 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.16em] text-cyan-100">
                            Confidence · {formatAnalysisPercent(captureDetail.morseSummary.confidence)}
                          </span>
                          <span className={cx(
                            "rounded border px-2 py-1 font-mono text-[9px] uppercase tracking-[0.16em]",
                            captureDetail.morseSummary.identifierMatch === true
                              ? "border-emerald-300/25 bg-emerald-300/10 text-emerald-100"
                              : captureDetail.morseSummary.identifierMatch === false
                                ? "border-rose-300/25 bg-rose-300/10 text-rose-100"
                                : "border-white/10 bg-white/[0.04] text-[var(--muted-strong)]",
                          )}>
                            Identifier · {identifierMatchLabel(captureDetail.morseSummary.identifierMatch)}
                          </span>
                        </div>
                        <div className="rounded border border-violet-300/20 bg-violet-300/[0.06] p-3">
                          <p className="font-mono text-[9px] uppercase tracking-[0.18em] text-violet-100">Decoded text</p>
                          <p className="mt-2 break-words font-mono text-lg font-semibold tracking-[0.08em] text-[var(--foreground)]">
                            {captureDetail.morseSummary.decodedText || "No decoded text"}
                          </p>
                        </div>
                        <div className="rounded border border-white/10 bg-black/20 p-3">
                          <p className="font-mono text-[9px] uppercase tracking-[0.18em] text-[var(--muted)]">Raw MORSE</p>
                          <p className="mt-2 break-words font-mono text-sm leading-6 text-cyan-100">
                            {captureDetail.morseSummary.rawMorse || "No keyed symbols recovered"}
                          </p>
                        </div>
                        <p className="text-xs leading-5 text-[var(--muted-strong)]">
                          Review against the original WAV and IQ evidence. Decoder output is an analytical aid and does not replace the preserved capture.
                        </p>
                      </div>
                      <div className="divide-y divide-white/[0.05]">
                        {([
                          ["Engine", captureDetail.morseSummary.engine],
                          ["Front end", formatMorseFrontEnd(captureDetail.morseSummary.frontEnd)],
                          ["Expected identifier", captureDetail.morseSummary.expectedIdentifier ?? "—"],
                          ["Identifier result", identifierMatchLabel(captureDetail.morseSummary.identifierMatch)],
                          ["WPM", captureDetail.morseSummary.wordsPerMinute === null ? "—" : captureDetail.morseSummary.wordsPerMinute.toFixed(1)],
                          ["Dot length", captureDetail.morseSummary.dotMs === null ? "—" : `${captureDetail.morseSummary.dotMs.toFixed(1)} ms`],
                          ["Tone", formatOptionalHz(captureDetail.morseSummary.toneHz)],
                          ["Frequency offset", formatOptionalHz(captureDetail.morseSummary.frequencyOffsetHz)],
                          ["Tuned frequency", formatMorseTunedFrequency(captureDetail.morseSummary.tunedFrequencyHz)],
                          ["Detected frequency", formatMorseTunedFrequency(captureDetail.morseSummary.detectedFrequencyHz)],
                          ["SNR", captureDetail.morseSummary.snrDb === null ? "—" : `${captureDetail.morseSummary.snrDb.toFixed(1)} dB`],
                          ["Noise floor", captureDetail.morseSummary.noiseFloorDb === null ? "—" : `${captureDetail.morseSummary.noiseFloorDb.toFixed(1)} dB`],
                          ["Unresolved", String(captureDetail.morseSummary.unresolvedCount)],
                          ["Updated", formatTimestamp(captureDetail.morseSummary.updatedAt)],
                        ] as [string, string][]).reduce<[string, string][][]>((acc, item, i) => {
                          if (i % 2 === 0) acc.push([item]);
                          else acc[acc.length - 1].push(item);
                          return acc;
                        }, []).map((row) => (
                          <div key={row[0][0]} className="grid grid-cols-2 divide-x divide-white/[0.05]">
                            {row.map(([label, value]) => (
                              <div key={label} className="px-4 py-2.5">
                                <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-[var(--muted)]">{label}</p>
                                <p className="mt-0.5 break-words font-mono text-[11px] text-[var(--foreground)]">{value}</p>
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                      <div className="border-t border-white/[0.05] px-5 py-3">
                        <p className="font-mono text-[9px] uppercase tracking-[0.18em] text-[var(--muted)]">Catalog provenance</p>
                        {captureDetail.morseSummary.catalog ? (
                          <p className="mt-1 break-words font-mono text-[11px] leading-5 text-[var(--foreground)]">
                            {captureDetail.morseSummary.catalog.source}
                            {captureDetail.morseSummary.catalog.recordId ? ` · ${captureDetail.morseSummary.catalog.recordId}` : ""}
                            {captureDetail.morseSummary.catalog.version ? ` · ${captureDetail.morseSummary.catalog.version}` : ""}
                          </p>
                        ) : (
                          <p className="mt-1 text-xs text-[var(--muted)]">No catalog record was bound to this observation.</p>
                        )}
                      </div>
                    </div>
                  ) : (
                  <>
                  <div className="space-y-3 px-5 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={cx("rounded border px-2 py-1 font-mono text-[9px] uppercase tracking-[0.16em]", analysisSummaryTone(captureDetail.analysisSummary))}>
                        {captureDetail.analysisSummary.status === "completed"
                          ? captureDetail.analysisSummary.voiceDetected
                            ? "voice detected"
                            : captureDetail.analysisSummary.classification ?? "completed"
                          : captureDetail.analysisSummary.status}
                      </span>
                      {captureDetail.analysisSummary.classification ? (
                        <span className="rounded border border-white/10 bg-white/[0.04] px-2 py-1 font-mono text-[9px] uppercase tracking-[0.16em] text-[var(--muted-strong)]">
                          {sentenceCase(captureDetail.analysisSummary.classification)}
                        </span>
                      ) : null}
                      {captureDetail.analysisSummary.isCurrentEngine === false ? (
                        <span className="rounded border border-amber-300/25 bg-amber-300/10 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.16em] text-amber-100">
                          Legacy AI
                        </span>
                      ) : null}
                      {captureDetail.analysisSummary.sceneLabel ? (
                        <span className="rounded border border-white/10 bg-white/[0.04] px-2 py-1 font-mono text-[9px] uppercase tracking-[0.16em] text-[var(--muted-strong)]">
                          Scene · {captureDetail.analysisSummary.sceneLabel}
                        </span>
                      ) : null}
                    </div>
                    <div className="space-y-1">
                      <p className="text-sm font-semibold text-[var(--foreground)]">{buildAnalysisHeadline(captureDetail.analysisSummary)}</p>
                      <p className="text-sm leading-6 text-[var(--muted-strong)]">{buildAnalysisSubline(captureDetail.analysisSummary)}</p>
                    </div>
                    {captureDetail.analysisSummary.errorText ? (
                      <p className="text-xs text-rose-200">{captureDetail.analysisSummary.errorText}</p>
                    ) : null}
                    {captureDetail.transcripts.length > 0 ? (
                      <div className="space-y-2 rounded border border-emerald-300/20 bg-emerald-300/[0.06] p-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-mono text-[9px] uppercase tracking-[0.18em] text-emerald-100">Local transcript</p>
                          {captureDetail.transcripts[0].language ? (
                            <span className="rounded border border-emerald-300/20 px-1.5 py-0.5 font-mono text-[8px] uppercase tracking-[0.14em] text-emerald-100">
                              {captureDetail.transcripts[0].language}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-sm leading-6 text-[var(--foreground)]">{captureDetail.transcripts[0].text}</p>
                        <p className="font-mono text-[9px] text-[var(--muted)]">
                          {captureDetail.transcripts[0].engine} · review against the original WAV
                        </p>
                      </div>
                    ) : null}
                  </div>
                  <div className="divide-y divide-white/[0.05]">
                    {([
                      ["Engine", captureDetail.analysisSummary.engine ?? "—"],
                      ["Model", captureDetail.analysisSummary.model ?? "—"],
                      ["Class conf.", formatAnalysisPercent(captureDetail.analysisSummary.confidence)],
                      ["Voice conf.", formatAnalysisPercent(captureDetail.analysisSummary.voiceConfidence)],
                      ["Voice activity", captureDetail.analysisSummary.voiceDetected === null ? "—" : captureDetail.analysisSummary.voiceDetected ? "Detected" : "Not detected"],
                      ["Voice seconds", captureDetail.analysisSummary.voiceSeconds === null ? "—" : `${captureDetail.analysisSummary.voiceSeconds.toFixed(2)} s`],
                      ["Voice ratio", formatAnalysisPercent(captureDetail.analysisSummary.voiceRatio)],
                      ["Transcript", captureDetail.analysisSummary.transcriptAccepted === null ? "—" : captureDetail.analysisSummary.transcriptAccepted ? "Accepted" : "Not accepted"],
                      ["Transcript conf.", formatAnalysisPercent(captureDetail.analysisSummary.transcriptConfidence)],
                      ["Language", captureDetail.analysisSummary.transcriptLanguage?.toUpperCase() ?? "—"],
                      ["Language conf.", formatAnalysisPercent(captureDetail.analysisSummary.transcriptLanguageConfidence)],
                      ["Audio", captureDetail.analysisSummary.audioSeconds === null ? "—" : `${captureDetail.analysisSummary.audioSeconds.toFixed(2)} s`],
                    ] as [string, string][]).reduce<[string, string][][]>((acc, item, i) => {
                      if (i % 2 === 0) acc.push([item]);
                      else acc[acc.length - 1].push(item);
                      return acc;
                    }, []).map((row) => (
                      <div key={row[0][0]} className="grid grid-cols-2 divide-x divide-white/[0.05]">
                        {row.map(([label, value]) => (
                          <div key={label} className="px-4 py-2.5">
                            <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-[var(--muted)]">{label}</p>
                            <p className="mt-0.5 font-mono text-[11px] text-[var(--foreground)]">{value}</p>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                  {captureDetail.analysisSummary.topLabels.length > 0 ? (
                    <div className="space-y-1.5 px-5 py-3">
                      <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-[var(--muted)]">Acoustic labels</p>
                      <div className="flex flex-wrap gap-1.5">
                        {captureDetail.analysisSummary.topLabels.map((item) => (
                          <span key={`${item.label}-${item.score}`} className="rounded border border-white/10 bg-white/[0.04] px-2 py-0.5 font-mono text-[9px] text-[var(--muted-strong)]">
                            {item.label} <span className="text-[var(--muted)]">{item.score.toFixed(2)}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  </>
                  )}
                </div>

                {/* Analyst notes */}
                <div className="border-b border-white/[0.07]">
                  <div className="flex items-center justify-between gap-3 border-b border-white/[0.05] px-5 py-2.5">
                    <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-[var(--muted)]">Analyst notes</p>
                    <div aria-live="polite" className="flex items-center gap-2">
                      {noteSaveState === "saving" ? <Spinner /> : null}
                      <span className={cx(
                        "font-mono text-[10px]",
                        noteSaveState === "error"
                          ? "text-rose-200"
                          : noteSaveState === "saved"
                            ? "text-emerald-200"
                            : noteSaveState === "dirty"
                              ? "text-amber-200"
                              : "text-[var(--muted)]",
                      )}>
                        {noteSaveState === "saving"
                          ? "Saving notes…"
                          : noteSaveState === "saved"
                            ? "Notes saved"
                            : noteSaveState === "dirty"
                              ? "Unsaved changes"
                              : noteSaveState === "error"
                                ? "Save failed"
                                : "Autosave on"}
                      </span>
                      {noteSaveState === "error" ? (
                        <button
                          className="rounded border border-rose-300/25 bg-rose-300/10 px-2 py-1 font-mono text-[10px] text-rose-100 transition hover:bg-rose-300/15"
                          onClick={() => void saveReview(captureDetail.id)}
                          title={noteSaveError}
                          type="button"
                        >
                          Retry
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <div className="px-5 py-3">
                    <textarea
                      className={cx(CLS_INPUT, "min-h-24 resize-y")}
                      aria-label="Analyst notes"
                      placeholder="Add review notes…"
                      value={reviewNotes}
                      onBlur={() => flushDirtyNotes(captureDetail.id)}
                      onChange={(event) => editReview({ status: reviewStatus, priority: reviewPriority, notes: event.target.value }, "notes")}
                    />
                    {noteSaveState === "error" && noteSaveError ? (
                      <p className="mt-2 text-xs text-rose-200">{noteSaveError}</p>
                    ) : null}
                  </div>
                </div>

                {/* Analysis queue */}
                <div>
                  <div className="border-b border-white/[0.05] px-5 py-2.5">
                    <p className="font-mono text-[9px] uppercase tracking-[0.22em] text-[var(--muted)]">Analysis queue</p>
                  </div>
                  {captureDetail.analysisJobs.length > 0 ? (
                    <div className="divide-y divide-white/[0.05]">
                      {captureDetail.analysisJobs.map((job) => (
                        <div key={job.id} className="px-5 py-2.5">
                          <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[var(--muted-strong)]">
                            {job.engine} · {job.status}
                          </p>
                          <p className="mt-0.5 font-mono text-[10px] text-[var(--muted)]">
                            {formatTimestamp(job.createdAt)}
                          </p>
                          {job.errorText ? (
                            <p className="mt-1 text-xs text-rose-200">{job.errorText}</p>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="px-5 py-3 text-xs text-[var(--muted)]">
                      No analysis jobs yet.
                    </p>
                  )}
                </div>
                </div>

              </div>
            ) : (
              <div className="flex flex-1 items-center justify-center p-6 text-sm text-[var(--muted)]">
                Select a capture from the queue to review it.
              </div>
            )}
          </>
        ) : (
          <>
            <div className="border-b border-white/[0.07] px-5 py-4">
              <p className="font-mono text-[10px] uppercase tracking-[0.24em] text-[var(--muted)]">Route replay</p>
              {trackHistoryError ? <p className="mt-3 text-sm text-rose-200">{trackHistoryError}</p> : null}
            </div>

            <div className="flex min-h-0 flex-1 flex-col">
            <div className="relative isolate min-h-[340px] flex-1 border-b border-white/[0.07] bg-black/25">
                {maps && replayPoints.length > 0 ? (
                  <RouteReplayMap
                    activeIndex={replayIndex}
                    maps={maps}
                    points={replayPoints}
                    savedCountryId={location?.catalogScope.countryId ?? null}
                    trackKey={`${tab}:${selectedTrackKey}`}
                  />
                ) : (
                  <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-[var(--muted)]">
                    {trackHistoryLoading
                      ? "Loading route history..."
                      : "Select a persisted aircraft or vessel track to replay it here."}
                  </div>
                )}
              </div>

              {activeTrack ? (
                <>
                  <div className="border-b border-white/[0.07] px-5 py-4">
                    <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-[var(--muted)]">Selected track</p>
                    <h3 className="mt-1 text-xl font-semibold text-[var(--foreground)]">{activeTrack.label}</h3>
                    <p className="mt-1 text-sm text-[var(--muted)]">{activeTrack.secondaryLabel}</p>
                    <div className="mt-3 grid grid-cols-2 gap-x-4 font-mono text-[11px]">
                      <div>
                        <span className="text-[var(--muted)]">Points · </span>
                        <span className="font-semibold text-[var(--foreground)]">{activeTrack.pointCount.toLocaleString("en")}</span>
                      </div>
                      <div>
                        <span className="text-[var(--muted)]">Source · </span>
                        <span className="font-semibold text-[var(--foreground)]">{activeTrack.sourceLabel}</span>
                      </div>
                    </div>
                  </div>

                  <div className="border-b border-white/[0.07] px-5 py-4">
                    <div className="flex items-center gap-3">
                      <button
                        className={CLS_BTN_PRIMARY}
                        disabled={replayPoints.length <= 1}
                        onClick={() => {
                          if (replayIndex >= replayPoints.length - 1) {
                            setReplayIndex(0);
                          }
                          setReplayPlaying((current) => !current);
                        }}
                        type="button"
                      >
                        {replayPlaying ? "Pause" : "Play"}
                      </button>
                      <button
                        className={CLS_BTN_GHOST}
                        disabled={replayPoints.length === 0}
                        onClick={() => setReplayIndex(replayPoints.length > 0 ? replayPoints.length - 1 : 0)}
                        type="button"
                      >
                        Jump to latest
                      </button>
                    </div>

                    <input
                      className="rf-slider mt-4 w-full"
                      max={Math.max(0, replayPoints.length - 1)}
                      min={0}
                      step={1}
                      type="range"
                      value={Math.max(0, Math.min(replayIndex, Math.max(0, replayPoints.length - 1)))}
                      onChange={(event) => setReplayIndex(Number.parseInt(event.target.value, 10))}
                    />

                    <div className="mt-3 grid grid-cols-2 gap-x-4 border-t border-white/[0.05] pt-3">
                      <div>
                        <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-[var(--muted)]">Frame</p>
                        <p className="mt-0.5 font-mono text-[11px] text-[var(--foreground)]">
                          {replayPoints.length > 0 ? `${replayIndex + 1} / ${replayPoints.length}` : "—"}
                        </p>
                      </div>
                      <div>
                        <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-[var(--muted)]">Observed at</p>
                        <p className="mt-0.5 font-mono text-[11px] text-[var(--foreground)]">
                          {activeReplayPoint ? formatTimestamp(activeReplayPoint.observedAt) : "—"}
                        </p>
                      </div>
                      <div className="col-span-2 mt-2">
                        <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-[var(--muted)]">Coordinates</p>
                        <p className="mt-0.5 font-mono text-[11px] text-[var(--foreground)]">
                          {activeReplayPoint
                            ? formatCoordinatePair(activeReplayPoint.latitude, activeReplayPoint.longitude)
                            : "—"}
                        </p>
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <p className="px-5 py-4 text-sm text-[var(--muted)]">Select a route target to replay its stored path.</p>
              )}
            </div>
          </>
        )}
        {!narrowLayout ? (
          <div
            aria-hidden="true"
            className="absolute inset-y-0 left-0 z-30 w-1.5 cursor-col-resize bg-transparent transition hover:bg-cyan-300/20"
            onMouseDown={(event) => beginPanelResize("detail", event)}
          />
        ) : null}
      </aside>
      ) : null}
      </div>
    </div>
  );
}