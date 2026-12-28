"use client";

import type { Layer, Map as LeafletMap } from "leaflet";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  buildBasemapSources,
  buildBoundsPairs,
  syncLeafletBasemap,
} from "@/components/live-map";
import { CLS_BTN_GHOST, CLS_BTN_PRIMARY, CLS_INPUT, Spinner, cx } from "@/components/module-ui";
import { apiFetch } from "@/lib/api-client";
import {
  buildCatalogCentroid,
  buildCatalogScopeLabel,
  buildSourceModeLabel,
  createEmptyCatalogScope,
} from "@/lib/location";
import type {
  AppLocationGpsdFallbackMode,
  AppLocationSourceMode,
  CatalogCountryShard,
  CatalogCountrySummary,
  CatalogManifest,
  GeoPoint,
  GpsdSnapshot,
  OfflineMapSummary,
  StoredAppLocation,
} from "@/lib/types";

const EMPTY_TILE_DATA_URL =
  "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
const DEFAULT_CENTER: [number, number] = [20, 0];
const DEFAULT_ZOOM = 2;
const DEFAULT_POINT_ZOOM = 11;

type LocationOption = {
  id: string;
  label: string;
  count: number;
  latitude?: number;
  longitude?: number;
};

type MapsPayload = {
  maps: OfflineMapSummary;
  warnings: string[];
};

type LocationModalProps = {
  manifest: CatalogManifest;
  open: boolean;
  requireChoice: boolean;
  value: StoredAppLocation;
  gpsd: GpsdSnapshot | null;
  gpsdLoading: boolean;
  gpsdError: string;
  onClose: () => void;
  onLoadCountry: (countryId: string) => Promise<CatalogCountryShard | null>;
  onRefreshGpsd: () => Promise<void>;
  onSave: (location: StoredAppLocation) => void;
  onSkip: () => void;
};

function formatCount(value: number): string {
  return new Intl.NumberFormat("en").format(value);
}

function formatCoordinate(value: number | null): string {
  return value === null ? "" : String(value);
}

function parseCoordinate(value: string, limit: number): number | null {
  const normalized = value.trim().replace(",", ".");
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && Math.abs(parsed) <= limit ? parsed : null;
}

function pointFromFields(latitude: string, longitude: string): GeoPoint | null {
  const lat = parseCoordinate(latitude, 90);
  const lon = parseCoordinate(longitude, 180);
  return lat === null || lon === null ? null : { latitude: lat, longitude: lon };
}

function gpsPreviewPoint(gpsd: GpsdSnapshot | null): GeoPoint | null {
  if (
    !gpsd
    || gpsd.latitude === null
    || gpsd.longitude === null
    || (gpsd.fixState !== "2d" && gpsd.fixState !== "3d")
  ) {
    return null;
  }

  return {
    latitude: gpsd.latitude,
    longitude: gpsd.longitude,
  };
}

function buildSourceTone(mode: AppLocationSourceMode, isActive: boolean): string {
  if (!isActive) {
    return "border-white/10 bg-white/[0.02] text-[var(--muted-strong)] hover:border-white/18 hover:bg-white/[0.04]";
  }

  switch (mode) {
    case "gpsd":
      return "border-emerald-300/30 bg-emerald-300/10 text-emerald-100";
    case "map":
      return "border-amber-300/30 bg-amber-300/10 text-amber-100";
    default:
      return "border-[var(--accent)]/30 bg-[var(--accent)]/10 text-[var(--foreground)]";
  }
}

function buildPreviewPoint(
  draft: StoredAppLocation,
  gpsd: GpsdSnapshot | null,
): GeoPoint | null {
  if (draft.sourceMode === "map" && draft.mapPin) {
    return draft.mapPin;
  }

  if (draft.sourceMode === "gpsd") {
    const fallbackPoint =
      draft.gpsdFallbackMode === "map"
        ? draft.mapPin
        : draft.gpsdFallbackMode === "catalog"
          ? buildCatalogCentroid(draft.catalogScope)
          : null;
    return gpsPreviewPoint(gpsd) ?? fallbackPoint;
  }

  return buildCatalogCentroid(draft.catalogScope);
}

function buildGpsdHeadline(gpsd: GpsdSnapshot | null): string {
  if (!gpsd) return "Checking GPSD…";
  if (!gpsd.available) return "GPSD unavailable";
  if (gpsd.activeDevices === 0) return "Waiting for a receiver";
  if (!gpsPreviewPoint(gpsd)) return "Waiting for a satellite fix";
  return gpsd.fixState === "3d" ? "Live 3D fix" : "Live 2D fix";
}

function LocationMap({
  maps,
  mode,
  point,
  liveFix,
  readOnly,
  onPick,
  onError,
}: {
  maps: OfflineMapSummary | null;
  mode: AppLocationSourceMode;
  point: GeoPoint | null;
  liveFix: GeoPoint | null;
  readOnly?: boolean;
  onPick: (point: GeoPoint) => void;
  onError: (message: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const leafletRef = useRef<typeof import("leaflet") | null>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const onPickRef = useRef(onPick);
  const readOnlyRef = useRef(Boolean(readOnly));
  const [mapReadyVersion, setMapReadyVersion] = useState(0);
  const markerRef = useRef<Layer | null>(null);
  const liveLatitude = liveFix?.latitude;
  const liveLongitude = liveFix?.longitude;
  const centerPoint = point ?? liveFix;
  const basemapLayerRef = useRef<Layer[]>([]);
  const basemapSignatureRef = useRef("");
  const lastPointSignatureRef = useRef("");
  const lastEmptyViewportSignatureRef = useRef("");
  const hasCenteredRef = useRef(false);

  useEffect(() => {
    onPickRef.current = onPick;
  }, [onPick]);

  useEffect(() => {
    readOnlyRef.current = Boolean(readOnly);
  }, [readOnly]);

  useEffect(() => {
    let active = true;

    const setup = async () => {
      if (!hostRef.current || mapRef.current) {
        return;
      }

      const leaflet = await import("leaflet");
      if (!active || !hostRef.current || mapRef.current) {
        return;
      }

      leafletRef.current = leaflet;
      const map = leaflet.map(hostRef.current, {
        center: DEFAULT_CENTER,
        zoom: DEFAULT_ZOOM,
        zoomControl: false,
        attributionControl: false,
        preferCanvas: true,
        inertia: true,
        scrollWheelZoom: false,
        zoomSnap: 0.25,
        zoomDelta: 0.5,
      });

      leaflet.control.zoom({ position: "bottomright" }).addTo(map);
      map.on("click", (event) => {
        if (readOnlyRef.current) {
          return;
        }

        const point = event.latlng.wrap();
        onPickRef.current({ latitude: point.lat, longitude: point.lng });
      });
      mapRef.current = map;
      setMapReadyVersion((current) => current + 1);
    };

    void setup();

    return () => {
      active = false;
      markerRef.current?.remove();
      markerRef.current = null;
      basemapLayerRef.current.forEach((layer) => layer.remove());
      basemapLayerRef.current = [];
      mapRef.current?.remove();
      mapRef.current = null;
      leafletRef.current = null;
      basemapSignatureRef.current = "";
      lastPointSignatureRef.current = "";
      lastEmptyViewportSignatureRef.current = "";
      hasCenteredRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const sync = async () => {
      const leaflet = leafletRef.current;
      const map = mapRef.current;
      if (!leaflet || !map || !maps) {
        return;
      }

      const sources = buildBasemapSources(maps, null);
      await syncLeafletBasemap({
        cancelled: () => cancelled,
        emptyTileDataUrl: EMPTY_TILE_DATA_URL,
        errorMessage: "Could not load the location basemap.",
        leaflet,
        map,
        onError,
        layerRef: basemapLayerRef,
        signatureRef: basemapSignatureRef,
        sources,
      });
    };

    void sync();

    return () => {
      cancelled = true;
    };
  }, [mapReadyVersion, maps, onError]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) {
      return;
    }

    let frameOne = 0;
    let frameTwo = 0;
    frameOne = window.requestAnimationFrame(() => {
      map.invalidateSize(false);
      frameTwo = window.requestAnimationFrame(() => {
        map.invalidateSize(false);
      });
    });

    return () => {
      window.cancelAnimationFrame(frameOne);
      window.cancelAnimationFrame(frameTwo);
    };
  }, [mapReadyVersion, mode, readOnly]);

  useEffect(() => {
    const leaflet = leafletRef.current;
    const map = mapRef.current;
    if (!leaflet || !map) {
      return;
    }

    markerRef.current?.remove();
    markerRef.current = null;

    if (!point) {
      return;
    }

    const marker = leaflet.circleMarker([point.latitude, point.longitude], {
      radius: 8,
      weight: 2,
      color: mode === "catalog" ? "#57d7ff" : mode === "gpsd" && readOnly ? "#6ee7b7" : "#fbbf24",
      fillOpacity: 0.75,
    });
    marker.addTo(map);
    markerRef.current = marker;
  }, [mapReadyVersion, mode, point, readOnly]);

  useEffect(() => {
    const leaflet = leafletRef.current;
    const map = mapRef.current;
    if (!leaflet || !map || liveLatitude == null || liveLongitude == null) return;

    const marker = leaflet.circleMarker([liveLatitude, liveLongitude], {
      radius: 5, weight: 2, color: "#6ee7b7", fillOpacity: 0.8,
    }).bindTooltip("Live GPSD position").addTo(map);
    return () => { marker.remove(); };
  }, [liveLatitude, liveLongitude, mapReadyVersion]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !centerPoint) return;

    const location: [number, number] = [centerPoint.latitude, centerPoint.longitude];
    const pointSignature = location.map((coordinate) => coordinate.toFixed(6)).join(",");
    if (lastPointSignatureRef.current === pointSignature) {
      return;
    }

    lastPointSignatureRef.current = pointSignature;
    lastEmptyViewportSignatureRef.current = "";

    if (!hasCenteredRef.current) {
      map.setView(location, DEFAULT_POINT_ZOOM, { animate: false });
      hasCenteredRef.current = true;
      return;
    }

    if (map.getBounds().pad(-0.2).contains(location)) {
      return;
    }

    map.panTo(location, { animate: false });
  }, [mapReadyVersion, centerPoint]);

  useEffect(() => {
    if (centerPoint) {
      lastEmptyViewportSignatureRef.current = "";
      return;
    }

    const map = mapRef.current;
    if (!map) {
      return;
    }

    lastPointSignatureRef.current = "";

    const bounds = maps?.bounds;
    const viewportSignature = bounds
      ? `${bounds.west},${bounds.south},${bounds.east},${bounds.north}`
      : "default";
    if (lastEmptyViewportSignatureRef.current === viewportSignature) {
      return;
    }

    lastEmptyViewportSignatureRef.current = viewportSignature;
    if (bounds) {
      map.fitBounds(buildBoundsPairs(bounds), {
        animate: false,
        padding: [48, 48],
      });
      return;
    }

    map.setView(DEFAULT_CENTER, DEFAULT_ZOOM, { animate: false });
  }, [mapReadyVersion, maps?.bounds, centerPoint]);

  return (
    <div
      className={cx(
        "ais-map ais-map--blue-dark h-[clamp(10rem,42dvh,20rem)] overflow-hidden rounded-xl border border-white/10 bg-black/30",
        !readOnly && "cursor-crosshair",
      )}
      ref={hostRef}
    />
  );
}

export function LocationModal({
  manifest,
  open,
  requireChoice,
  value,
  gpsd,
  gpsdLoading,
  gpsdError,
  onClose,
  onLoadCountry,
  onRefreshGpsd,
  onSave,
  onSkip,
}: LocationModalProps) {
  const [draft, setDraft] = useState<StoredAppLocation>(value);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [coordinates, setCoordinates] = useState(() => ({
    latitude: formatCoordinate(value.mapPin?.latitude ?? null),
    longitude: formatCoordinate(value.mapPin?.longitude ?? null),
  }));
  const [search, setSearch] = useState("");
  const [cityOptions, setCityOptions] = useState<LocationOption[]>([]);
  const [citiesLoading, setCitiesLoading] = useState(false);
  const [cityReloadNonce, setCityReloadNonce] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [maps, setMaps] = useState<OfflineMapSummary | null>(null);
  const [mapsLoading, setMapsLoading] = useState(false);
  const [mapError, setMapError] = useState("");

  const regionsById = useMemo(
    () => new Map(manifest.regions.map((region) => [region.id, region.name])),
    [manifest.regions],
  );
  const countriesById = useMemo(
    () => new Map(manifest.countries.map((country) => [country.id, country])),
    [manifest.countries],
  );
  const selectedCountry = draft.catalogScope.countryId
    ? countriesById.get(draft.catalogScope.countryId) ?? null
    : null;
  const gpsdUsesCatalogFallback = draft.sourceMode === "gpsd" && draft.gpsdFallbackMode === "catalog";
  const gpsdUsesMapFallback = draft.sourceMode === "gpsd" && draft.gpsdFallbackMode === "map";
  const mapEditable = draft.sourceMode === "map" || gpsdUsesMapFallback;
  const showCatalog = draft.sourceMode === "catalog" || gpsdUsesCatalogFallback;
  // Older callers derive requireChoice from configured, even when a location is persisted.
  const firstRun = requireChoice && !value.configured && !value.mapPin
    && !Object.values(value.catalogScope).some((entry) => entry !== null)
    && value.sourceMode === "catalog" && value.gpsdFallbackMode === "catalog";
  const mapPin = pointFromFields(coordinates.latitude, coordinates.longitude);
  const gpsFix = gpsPreviewPoint(gpsd);
  const previewPoint = buildPreviewPoint({ ...draft, mapPin }, gpsd);
  const centroid = buildCatalogCentroid(draft.catalogScope);
  const missingChoice = draft.sourceMode === "catalog" && !selectedCountry
    ? "Choose a country to save."
    : mapEditable && !mapPin
      ? "Tap the map or enter both coordinates."
      : gpsdUsesCatalogFallback && !selectedCountry
        ? "Choose a fallback country or change fallback."
        : "";

  const countryResults = useMemo(() => {
    const query = search.trim().toLowerCase();
    const candidates = manifest.countries.map((country) => ({
      ...country,
      regionName: regionsById.get(country.regionId) ?? "Other",
    }));

    if (!query) {
      return candidates;
    }

    return candidates.filter((country) =>
      country.name.toLowerCase().includes(query)
      || country.code.toLowerCase().includes(query)
      || country.regionName.toLowerCase().includes(query),
    );
  }, [manifest.countries, regionsById, search]);

  const cityResults = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) {
      return cityOptions;
    }

    return cityOptions.filter((city) => city.label.toLowerCase().includes(query));
  }, [cityOptions, search]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;

    const opener = document.activeElement;
    dialog.showModal();
    titleRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;

    setDraft(value);
    setCoordinates({
      latitude: formatCoordinate(value.mapPin?.latitude ?? null),
      longitude: formatCoordinate(value.mapPin?.longitude ?? null),
    });
    setSearch("");
    setLoadError("");
  }, [open, value]);

  useEffect(() => {
    if (!open || draft.sourceMode === "catalog" || maps) {
      return;
    }

    let cancelled = false;

    const loadMaps = async () => {
      setMapsLoading(true);
      try {
        const response = await apiFetch("/api/location/maps", {
          cache: "no-store",
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        const payload = (await response.json()) as MapsPayload;
        if (!cancelled) {
          setMaps(payload.maps);
          setMapError(payload.warnings[0] ?? "");
        }
      } catch (error) {
        if (!cancelled) {
          setMapError(
            error instanceof Error
              ? error.message
              : "Could not load the local basemap summary.",
          );
        }
      } finally {
        if (!cancelled) {
          setMapsLoading(false);
        }
      }
    };

    void loadMaps();

    return () => {
      cancelled = true;
    };
  }, [draft.sourceMode, maps, open]);

  useEffect(() => {
    const countryId = draft.catalogScope.countryId;
    if (!open || !showCatalog || !countryId) {
      setCityOptions([]);
      setCitiesLoading(false);
      return;
    }

    let cancelled = false;

    const loadCities = async () => {
      setCitiesLoading(true);
      setLoadError("");
      try {
        const shard = await onLoadCountry(countryId);
        if (cancelled) return;
        if (!shard) throw new Error("Could not load cities for this country.");

        const nextCities = shard.cities
          .map((city) => ({
            id: city.id,
            label: city.name,
            count: city.stationCount,
            latitude: city.latitude,
            longitude: city.longitude,
          }))
          .sort((left, right) => left.label.localeCompare(right.label));

        setCityOptions(nextCities);
      } catch (error) {
        if (!cancelled) {
          setLoadError(
            error instanceof Error
              ? error.message
              : "Could not load cities for the selected country.",
          );
        }
      } finally {
        if (!cancelled) {
          setCitiesLoading(false);
        }
      }
    };

    void loadCities();

    return () => {
      cancelled = true;
    };
  }, [cityReloadNonce, draft.catalogScope.countryId, onLoadCountry, open, showCatalog]);

  useEffect(() => {
    if (!open || draft.sourceMode !== "gpsd") {
      return;
    }

    void onRefreshGpsd();
    const timer = window.setInterval(() => void onRefreshGpsd(), 5_000);
    return () => clearInterval(timer);
  }, [draft.sourceMode, onRefreshGpsd, open]);

  function resetResults() {
    setCitiesLoading(false);
    setCityOptions([]);
    setLoadError("");
    setSearch("");
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
  }

  function updateCatalogScope(country: CatalogCountrySummary, keyboard: boolean): void {
    if (keyboard) searchRef.current?.focus();
    resetResults();
    setDraft((current) => ({
      ...current,
      catalogScope: {
        ...createEmptyCatalogScope(),
        regionId: country.regionId,
        regionName: regionsById.get(country.regionId) ?? null,
        countryId: country.id,
        countryCode: country.code,
        countryName: country.name,
      },
    }));
  }

  function selectCity(option: LocationOption | null): void {
    setDraft((current) => ({
      ...current,
      catalogScope: {
        ...current.catalogScope,
        cityId: option?.id ?? null,
        cityName: option?.label ?? null,
        latitude: option?.latitude ?? null,
        longitude: option?.longitude ?? null,
      },
    }));
  }

  function updateMapPin(point: GeoPoint): void {
    setCoordinates({ latitude: formatCoordinate(point.latitude), longitude: formatCoordinate(point.longitude) });
  }

  if (!open) return null;

  const groupLabel = "font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--muted-strong)]";
  const panel = "min-w-0 rounded-xl border border-white/10 bg-white/[0.03]";
  const resultRow = "flex min-h-11 w-full items-center justify-between gap-2 border-b border-white/[0.06] px-3 py-2 text-left hover:bg-white/[0.04] focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)]";
  const scopeLabel = buildCatalogScopeLabel(draft.catalogScope);
  const coordinatesLabel = previewPoint
    ? `${previewPoint.latitude.toFixed(5)}, ${previewPoint.longitude.toFixed(5)}`
    : null;
  const saveHint = [
    draft.sourceMode === "gpsd" ? (gpsFix ? "Live GPSD" : coordinatesLabel ? "GPSD fallback" : "GPSD · No fix") : null,
    coordinatesLabel,
    selectedCountry || draft.sourceMode === "catalog" ? scopeLabel : null,
  ].filter(Boolean).join(" · ");

  return (
    <dialog
      aria-labelledby="location-modal-title"
      aria-modal="true"
      className="fixed inset-0 m-auto max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-5xl overflow-hidden rounded-2xl border border-white/10 bg-[#080f1c] text-[var(--foreground)] shadow-2xl backdrop:bg-black/75 backdrop:backdrop-blur-sm sm:max-h-[calc(100dvh-2rem)] sm:w-[calc(100%-2rem)]"
      onCancel={(event) => {
        event.preventDefault();
        if (!firstRun) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
          "button:not(:disabled), input:not(:disabled), a[href], summary, [tabindex]:not([tabindex='-1'])",
        )).filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0);
        const first = controls[0];
        const last = controls.at(-1);
        if (!first || !last) return;
        const active = document.activeElement;
        if (event.shiftKey ? active === first || !controls.includes(active as HTMLElement) : active === last) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }}
      ref={dialogRef}
    >
      <div className="flex max-h-[inherit] flex-col">
        <header className="shrink-0 border-b border-white/10 px-3 py-2.5 sm:px-5 sm:py-3">
          <h2 className="text-lg font-semibold outline-none sm:text-xl" id="location-modal-title" ref={titleRef} tabIndex={-1}>
            Configure operating location
          </h2>
        </header>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3 sm:px-5">
          <div aria-label="Position source" className="grid grid-cols-3 gap-2" role="group">
            {(["catalog", "map", "gpsd"] as const).map((mode) => (
              <button
                aria-pressed={draft.sourceMode === mode}
                className={cx("min-h-11 rounded-lg border px-2 py-1 font-mono text-xs font-semibold transition", buildSourceTone(mode, draft.sourceMode === mode))}
                key={mode}
                onClick={() => setDraft((current) => ({ ...current, sourceMode: mode }))}
                type="button"
              >
                {buildSourceModeLabel(mode)}
              </button>
            ))}
          </div>

          {draft.sourceMode === "gpsd" ? (
            <section aria-label="GPSD status and fallback" className={cx(panel, "p-3")}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p aria-live="polite" className="text-sm font-semibold">{buildGpsdHeadline(gpsd)}</p>
                  <p className="break-all font-mono text-[11px] text-[var(--muted)]">
                    {gpsd?.host ?? "127.0.0.1"}:{gpsd?.port ?? 2947}{gpsd?.device ? ` · ${gpsd.device}` : ""}
                  </p>
                </div>
                <button aria-busy={gpsdLoading} className={cx(CLS_BTN_GHOST, "min-h-11")} disabled={gpsdLoading} onClick={() => void onRefreshGpsd()} type="button">
                  {gpsdLoading ? <Spinner /> : null} Refresh GPSD
                </button>
              </div>
              {gpsdError ? <p role="alert" className="mt-1 break-words text-xs text-rose-200">{gpsdError}</p> : null}
              <details className="mt-1 text-xs text-[var(--muted-strong)]">
                <summary className="w-fit cursor-pointer py-2">GPSD details</summary>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 break-words font-mono">
                  <dt>Receiver</dt><dd>{gpsd?.device ?? (gpsd?.activeDevices ? "Active" : "—")}</dd>
                  <dt>Position</dt><dd>{gpsFix ? `${gpsFix.latitude.toFixed(5)}, ${gpsFix.longitude.toFixed(5)}` : "—"}</dd>
                  <dt>Time</dt><dd>{gpsd?.time ?? "—"}</dd>
                </dl>
                {gpsd && !gpsFix ? (
                  <p className="mt-2">{!gpsd.available ? "Check the local GPSD daemon, host and port." : gpsd.activeDevices === 0 ? "Check the GPS connection and serial permissions." : "Give the receiver a clear view of the sky."}</p>
                ) : null}
              </details>
              <p className={cx(groupLabel, "mt-2")}>Fallback when no fix</p>
              <div aria-label="GPSD fallback" className="mt-1 grid grid-cols-3 gap-2" role="group">
                {([
                  ["none", "No fallback"],
                  ["catalog", "Catalog centroid"],
                  ["map", "Map pin"],
                ] as const satisfies readonly [AppLocationGpsdFallbackMode, string][]).map(([mode, label]) => (
                  <button
                    aria-pressed={draft.gpsdFallbackMode === mode}
                    className={cx("min-h-11 rounded-lg border px-1.5 py-1 font-mono text-xs transition", buildSourceTone("gpsd", draft.gpsdFallbackMode === mode))}
                    key={mode}
                    onClick={() => setDraft((current) => ({ ...current, gpsdFallbackMode: mode }))}
                    type="button"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </section>
          ) : null}

          {showCatalog ? (
            <section aria-label={gpsdUsesCatalogFallback ? "Fallback catalog scope" : "Catalog scope"} className={panel}>
              <div className="space-y-1.5 border-b border-white/10 p-3">
                <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-3">
                  <p className={groupLabel}>{gpsdUsesCatalogFallback ? "Fallback catalog scope" : "Catalog scope"}</p>
                  {selectedCountry ? (
                    <button className="min-h-11 rounded px-1 text-xs text-[var(--accent)] hover:underline" onClick={(event) => {
                      if (event.detail === 0) searchRef.current?.focus();
                      resetResults();
                      setDraft((current) => ({ ...current, catalogScope: createEmptyCatalogScope() }));
                    }} type="button">← Back to countries</button>
                  ) : null}
                </div>
                <input
                  aria-label={selectedCountry ? (gpsdUsesCatalogFallback ? "Search fallback city" : "Search city") : (gpsdUsesCatalogFallback ? "Search fallback catalog scope" : "Search catalog scope")}
                  className={cx(CLS_INPUT, "min-h-11 !text-base")}
                  placeholder={selectedCountry ? `City in ${selectedCountry.name}…` : "Country, code, or region…"}
                  ref={searchRef}
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    if (resultsRef.current) resultsRef.current.scrollTop = 0;
                  }}
                />
              </div>
              <div className="max-h-[clamp(6.5rem,42dvh,30rem)] overflow-y-auto" ref={resultsRef}>
                {!selectedCountry ? (
                  countryResults.length ? countryResults.map((country) => (
                    <button className={resultRow} key={country.id} onClick={(event) => updateCatalogScope(country, event.detail === 0)} type="button">
                      <span className="min-w-0">
                        <span className="block break-words text-sm font-medium">{country.name}</span>
                        <span className="block font-mono text-[11px] text-[var(--muted)]">{country.code} · {country.regionName}</span>
                      </span>
                      <span className="shrink-0 text-right font-mono text-[11px] text-[var(--muted-strong)]">{formatCount(country.stationCount)} presets</span>
                    </button>
                  )) : <p className="p-3 text-sm text-[var(--muted)]">No matching countries.</p>
                ) : (
                  <>
                    {!search.trim() ? (
                      <button aria-pressed={!draft.catalogScope.cityId} className={resultRow} onClick={() => selectCity(null)} type="button">
                        <span className="text-sm font-medium">All cities · {selectedCountry.name}</span>
                        <span className="shrink-0 font-mono text-[11px] text-[var(--muted)]">{formatCount(selectedCountry.stationCount)} presets</span>
                      </button>
                    ) : null}
                    {loadError ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 p-3">
                        <p role="alert" className="text-sm text-rose-200">{loadError}</p>
                        <button className={cx(CLS_BTN_GHOST, "min-h-11")} onClick={() => setCityReloadNonce((current) => current + 1)} type="button">Retry</button>
                      </div>
                    ) : citiesLoading ? (
                      <p role="status" className="flex items-center gap-2 p-3 text-sm text-[var(--muted)]"><Spinner /> Loading cities…</p>
                    ) : cityResults.length ? cityResults.map((city) => (
                      <button
                        aria-pressed={draft.catalogScope.cityId === city.id}
                        className={cx(resultRow, draft.catalogScope.cityId === city.id && "bg-[var(--accent)]/10")}
                        key={city.id}
                        onClick={() => selectCity(city)}
                        type="button"
                      >
                        <span className="min-w-0 break-words text-sm font-medium">{city.label}</span>
                        <span className="shrink-0 font-mono text-[11px] text-[var(--muted)]">{formatCount(city.count)}</span>
                      </button>
                    )) : <p className="p-3 text-sm text-[var(--muted)]">No matching cities.</p>}
                  </>
                )}
              </div>
              {selectedCountry && !centroid ? (
                <p className="border-t border-white/10 px-3 py-2 text-xs text-[var(--muted)]">Country scope filters regional results. Choose a city for a position.</p>
              ) : null}
            </section>
          ) : null}

          {draft.sourceMode !== "catalog" ? (
            <section aria-label="Position map" className="grid items-start gap-3 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
              {mapEditable ? (
                <div className={cx(panel, "grid grid-cols-2 gap-2 p-3 md:col-start-2 md:row-start-1")}>
                  <p className={cx(groupLabel, "col-span-2")}>{gpsdUsesMapFallback ? "Fallback pin" : "Map pin coordinates"}</p>
                  {(["latitude", "longitude"] as const).map((axis) => (
                    <label className="min-w-0 space-y-1" key={axis}>
                      <span className="block text-xs capitalize text-[var(--muted-strong)]">{axis}</span>
                      <input
                        aria-invalid={coordinates[axis].trim() !== "" && parseCoordinate(coordinates[axis], axis === "latitude" ? 90 : 180) === null}
                        className={cx(CLS_INPUT, "min-h-11 !text-base")}
                        inputMode="decimal"
                        onChange={(event) => setCoordinates((current) => ({ ...current, [axis]: event.target.value }))}
                        placeholder={axis === "latitude" ? "−90 to 90" : "−180 to 180"}
                        value={coordinates[axis]}
                      />
                    </label>
                  ))}
                  {centroid || gpsFix ? (
                    <div className="col-span-2 flex flex-wrap gap-2">
                      {centroid ? <button className={CLS_BTN_GHOST} onClick={() => updateMapPin(centroid)} type="button">Use city centroid</button> : null}
                      {gpsFix ? <button className={CLS_BTN_GHOST} onClick={() => updateMapPin(gpsFix)} type="button">Use GPS fix</button> : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className="min-w-0 space-y-1.5 md:col-start-1 md:row-start-1">
                <LocationMap
                  liveFix={gpsdUsesMapFallback ? gpsFix : null}
                  maps={maps}
                  mode={draft.sourceMode}
                  onError={setMapError}
                  onPick={updateMapPin}
                  point={mapEditable ? mapPin : previewPoint}
                  readOnly={!mapEditable}
                />
                {mapsLoading || mapError ? <p className="break-words text-xs text-[var(--muted)]">{mapsLoading ? "Loading basemap…" : mapError}</p> : null}
              </div>
            </section>
          ) : null}
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-1 border-t border-white/10 px-3 py-2 sm:px-5">
          <p aria-live="polite" className="min-w-0 grow basis-28 break-words text-xs text-[var(--muted-strong)]" id="location-save-hint">
            {missingChoice || saveHint}
          </p>
          <div className="flex shrink-0 gap-2">
            {firstRun ? (
              <button className={cx(CLS_BTN_GHOST, "min-h-11")} onClick={onSkip} type="button">Skip for now</button>
            ) : (
              <button className={cx(CLS_BTN_GHOST, "min-h-11")} onClick={onClose} type="button">Cancel</button>
            )}
            <button
              aria-describedby="location-save-hint"
              className={cx(CLS_BTN_PRIMARY, "min-h-11")}
              disabled={Boolean(missingChoice)}
              onClick={() => {
                if (!missingChoice) onSave({ ...draft, mapPin: mapPin ?? draft.mapPin, configured: true, updatedAt: new Date().toISOString() });
              }}
              type="button"
            >
              Save location
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
