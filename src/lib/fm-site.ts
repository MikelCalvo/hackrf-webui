import type { FmSite } from "./fm-survey";
import type { ResolvedAppLocation } from "./types";
import { buildCatalogScopeLabel } from "./location";

export const LOCAL_FM_SITE: FmSite = { key: "local", label: "Local" };

export function validFmSite(value: unknown): value is FmSite {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { key, label } = value as Partial<FmSite>;
  return Object.keys(value).length === 2 && typeof key === "string" && /^[a-zA-Z0-9:_.,-]{1,128}$/.test(key)
    && /^(?:local|(?:city|country):[a-zA-Z0-9._-]+|grid:-?\d{1,2}\.\d{2},-?\d{1,3}\.\d{2})$/.test(key)
    && typeof label === "string" && !/\d[.,]\d{3,}/.test(key + " " + label)
    && !!label.trim() && label.length <= 96 && !/[\p{Cc}\p{Cf}]/u.test(label);
}

// Snapshot the receiver's configured area at tune time, not the station's
// transmitter, the current list filter or a continuously moving GPS track.
export function fmSite(location: ResolvedAppLocation | null): FmSite {
  if (!location?.configured) return LOCAL_FM_SITE;
  const point = location.resolvedPosition;
  if (location.sourceMode !== "catalog" && point && location.sourceStatus === "ready"
    && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180) {
    const area = `${point.latitude.toFixed(2)},${point.longitude.toFixed(2)}`;
    return { key: `grid:${area}`, label: `Area ${area}` };
  }
  const scope = location.catalogScope;
  const key = scope.cityId ? `city:${scope.cityId}` : scope.countryId ? `country:${scope.countryId}` : null;
  const site = { key, label: buildCatalogScopeLabel(scope) };
  return validFmSite(site) ? site : LOCAL_FM_SITE;
}
