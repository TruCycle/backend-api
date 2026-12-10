import { existsSync, readFileSync, statSync } from 'node:fs';

import { isCouncilReportingOutboxEnabled } from './reporting-config';
import { sanitizeReportingCode } from './reporting-outbox';

export type BoundaryPosition = readonly [lon: number, lat: number];
export type BoundaryRing = readonly BoundaryPosition[];
export type BoundaryPolygonRings = readonly BoundaryRing[];

export interface BoundingBox {
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

export interface BoundaryWardEntry {
  councilId: string;
  zoneCode: string;
  polygons: ReadonlyArray<{
    bbox: BoundingBox;
    rings: BoundaryPolygonRings;
  }>;
}

export interface ParsedBoundaryIndex {
  boundaryVersion: string | null;
  wards: readonly BoundaryWardEntry[];
}

export interface ResolvedReportingZone {
  councilId: string | null;
  zoneCode: string | null;
}

const UNKNOWN_ZONE = 'unknown';
const ON_EDGE_EPSILON = 1e-12;
const NULL_ZONE: ResolvedReportingZone = Object.freeze({ councilId: null, zoneCode: null });

let cachedFileState: { path: string; mtimeMs: number; index: ParsedBoundaryIndex } | null = null;
let overrideIndexForTests: ParsedBoundaryIndex | null | undefined = undefined;

function isValidLonLatPair(point: unknown): point is [number, number] {
  if (!Array.isArray(point) || point.length < 2) return false;
  const lon = point[0];
  const lat = point[1];
  return (
    typeof lon === 'number' &&
    Number.isFinite(lon) &&
    lon >= -180 &&
    lon <= 180 &&
    typeof lat === 'number' &&
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90
  );
}

function parseRing(rawRing: unknown): BoundaryRing | null {
  if (!Array.isArray(rawRing) || rawRing.length < 4) return null;
  const coords: [number, number][] = [];
  for (const point of rawRing) {
    if (!isValidLonLatPair(point)) return null;
    coords.push([point[0], point[1]]);
  }
  const first = coords[0];
  const last = coords[coords.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) return null;
  return coords;
}

function computeBoundingBox(ring: BoundaryRing): BoundingBox {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lon, lat] of ring) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return { minLon, maxLon, minLat, maxLat };
}

function parsePolygon(rawPolygon: unknown): { bbox: BoundingBox; rings: BoundaryPolygonRings } | null {
  if (!Array.isArray(rawPolygon) || rawPolygon.length === 0) return null;
  const rings: BoundaryRing[] = [];
  for (const rawRing of rawPolygon) {
    const ring = parseRing(rawRing);
    if (!ring) return null;
    rings.push(ring);
  }
  return {
    bbox: computeBoundingBox(rings[0]),
    rings,
  };
}

function pointOnSegment(lon: number, lat: number, a: BoundaryPosition, b: BoundaryPosition): boolean {
  const [ax, ay] = a;
  const [bx, by] = b;
  const cross = (lon - ax) * (by - ay) - (lat - ay) * (bx - ax);
  if (Math.abs(cross) > ON_EDGE_EPSILON) return false;
  const minX = Math.min(ax, bx) - ON_EDGE_EPSILON;
  const maxX = Math.max(ax, bx) + ON_EDGE_EPSILON;
  const minY = Math.min(ay, by) - ON_EDGE_EPSILON;
  const maxY = Math.max(ay, by) + ON_EDGE_EPSILON;
  return lon >= minX && lon <= maxX && lat >= minY && lat <= maxY;
}

function pointOnRingBoundary(lon: number, lat: number, ring: BoundaryRing): boolean {
  for (let i = 0; i < ring.length - 1; i++) {
    if (pointOnSegment(lon, lat, ring[i], ring[i + 1])) return true;
  }
  return false;
}

function pointInRing(lon: number, lat: number, ring: BoundaryRing): boolean {
  if (pointOnRingBoundary(lon, lat, ring)) return true;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPolygon(lon: number, lat: number, polygon: { bbox: BoundingBox; rings: BoundaryPolygonRings }): boolean {
  const { bbox, rings } = polygon;
  if (lon < bbox.minLon || lon > bbox.maxLon || lat < bbox.minLat || lat > bbox.maxLat) {
    return false;
  }
  if (!pointInRing(lon, lat, rings[0])) {
    return false;
  }
  for (let holeIndex = 1; holeIndex < rings.length; holeIndex++) {
    const hole = rings[holeIndex];
    if (!pointOnRingBoundary(lon, lat, hole) && pointInRing(lon, lat, hole)) {
      return false;
    }
  }
  return true;
}

/**
 * Parses a GeoJSON FeatureCollection of ward `Polygon` / `MultiPolygon`
 * features into an indexed in-memory lookup table. Invalid features or
 * malformed identifiers (`council_id`, `zone_code`) are discarded safely.
 */
export function parseBoundaryGeoJson(raw: unknown): ParsedBoundaryIndex {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { boundaryVersion: null, wards: [] };
  }
  const collection = raw as Record<string, unknown>;
  if (collection.type !== 'FeatureCollection' || !Array.isArray(collection.features)) {
    return { boundaryVersion: null, wards: [] };
  }

  const boundaryVersion = sanitizeReportingCode(
    typeof collection.boundary_version === 'string' ? collection.boundary_version : null,
  );
  const collectionCouncilId = sanitizeReportingCode(
    typeof collection.council_id === 'string' ? collection.council_id : null,
  );

  const wards: BoundaryWardEntry[] = [];
  for (const rawFeature of collection.features) {
    if (!rawFeature || typeof rawFeature !== 'object' || Array.isArray(rawFeature)) continue;
    const feature = rawFeature as Record<string, unknown>;
    if (feature.type !== 'Feature') continue;

    const props =
      feature.properties && typeof feature.properties === 'object' && !Array.isArray(feature.properties)
        ? (feature.properties as Record<string, unknown>)
        : null;
    if (!props) continue;

    const rawFeatureCouncil =
      props.council_id !== undefined ? props.council_id : props.councilId !== undefined ? props.councilId : undefined;
    const councilId =
      rawFeatureCouncil !== undefined
        ? sanitizeReportingCode(typeof rawFeatureCouncil === 'string' ? rawFeatureCouncil : null)
        : collectionCouncilId;
    const zoneCode =
      sanitizeReportingCode(typeof props.zone_code === 'string' ? props.zone_code : null) ??
      sanitizeReportingCode(typeof props.zoneCode === 'string' ? props.zoneCode : null);

    if (!councilId || !zoneCode || zoneCode === UNKNOWN_ZONE) continue;

    const geom =
      feature.geometry && typeof feature.geometry === 'object' && !Array.isArray(feature.geometry)
        ? (feature.geometry as Record<string, unknown>)
        : null;
    if (!geom) continue;

    const polygons: Array<{ bbox: BoundingBox; rings: BoundaryPolygonRings }> = [];
    if (geom.type === 'Polygon') {
      const parsed = parsePolygon(geom.coordinates);
      if (parsed) polygons.push(parsed);
    } else if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
      for (const rawPoly of geom.coordinates) {
        const parsed = parsePolygon(rawPoly);
        if (parsed) polygons.push(parsed);
      }
    }

    if (polygons.length > 0) {
      wards.push({ councilId, zoneCode, polygons });
    }
  }

  return { boundaryVersion, wards };
}

export function resolveZoneFromIndex(
  latitude: number | null | undefined,
  longitude: number | null | undefined,
  index: ParsedBoundaryIndex,
): ResolvedReportingZone {
  if (
    typeof latitude !== 'number' ||
    typeof longitude !== 'number' ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return NULL_ZONE;
  }

  for (const ward of index.wards) {
    for (const polygon of ward.polygons) {
      if (pointInPolygon(longitude, latitude, polygon)) {
        return { councilId: ward.councilId, zoneCode: ward.zoneCode };
      }
    }
  }
  return NULL_ZONE;
}

function loadBoundaryIndexFromEnv(environment: Readonly<Record<string, string | undefined>>): ParsedBoundaryIndex | null {
  if (overrideIndexForTests !== undefined) {
    return overrideIndexForTests;
  }
  const filePath = typeof environment.COUNCIL_WARD_BOUNDARIES_PATH === 'string'
    ? environment.COUNCIL_WARD_BOUNDARIES_PATH.trim()
    : '';
  if (!filePath || !existsSync(filePath)) {
    return null;
  }

  try {
    const stat = statSync(filePath);
    if (cachedFileState && cachedFileState.path === filePath && cachedFileState.mtimeMs === stat.mtimeMs) {
      return cachedFileState.index;
    }
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const index = parseBoundaryGeoJson(raw);
    cachedFileState = { path: filePath, mtimeMs: stat.mtimeMs, index };
    return index;
  } catch {
    return null;
  }
}

/**
 * Resolves `(latitude, longitude)` into `{ councilId, zoneCode }` inside
 * `backend-api` without ever letting raw coordinates or postcodes leave the
 * API. Always returns nulls when `COUNCIL_REPORTING_OUTBOX_ENABLED` is off or
 * no boundary file is loaded.
 */
export function resolveReportingZone(
  latitude: number | null | undefined,
  longitude: number | null | undefined,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedReportingZone {
  if (!isCouncilReportingOutboxEnabled(environment)) {
    return NULL_ZONE;
  }
  const index = loadBoundaryIndexFromEnv(environment);
  if (!index) {
    return NULL_ZONE;
  }
  return resolveZoneFromIndex(latitude, longitude, index);
}

/** Test hook to supply an in-memory boundary index without disk I/O. */
export function setReportingBoundaryIndexForTests(index: ParsedBoundaryIndex | null | undefined): void {
  overrideIndexForTests = index;
  if (index === undefined) {
    cachedFileState = null;
  }
}
