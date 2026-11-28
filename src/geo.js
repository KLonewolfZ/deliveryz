// Geospatial helpers: distance, ETA and a grid index for "riders near a point".

const EARTH_RADIUS_KM = 6371;
const toRad = (deg) => (deg * Math.PI) / 180;

/** Great-circle distance between two points in kilometres. */
export function haversineKm(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

// Straight-line distance underestimates road distance; 1.35 is a common city factor.
export const ROAD_FACTOR = 1.35;
export const DEFAULT_SPEED_KMH = 22;

/** Estimated travel time in minutes (no traffic model, prototype only). */
export function etaMinutes(from, to, speedKmh = DEFAULT_SPEED_KMH) {
  return ((haversineKm(from, to) * ROAD_FACTOR) / speedKmh) * 60;
}

/** Move `from` toward `to` by `stepKm`; returns the new point (stops at `to`). */
export function stepToward(from, to, stepKm) {
  const d = haversineKm(from, to);
  if (d <= stepKm || d === 0) return { lat: to.lat, lng: to.lng };
  const t = stepKm / d;
  return { lat: from.lat + (to.lat - from.lat) * t, lng: from.lng + (to.lng - from.lng) * t };
}

/**
 * Uniform lat/lng grid index. Each rider lives in exactly one cell; a radius
 * query scans only the cells that can intersect the circle, then filters by
 * exact distance. Production systems use geohash/H3 + Redis, same idea.
 */
export class GeoIndex {
  constructor(cellSizeDeg = 0.01) {
    // 0.01 deg ≈ 1.1 km of latitude.
    this.cellSizeDeg = cellSizeDeg;
    this.cells = new Map(); // cellKey -> Set<id>
    this.points = new Map(); // id -> { lat, lng, cell }
  }

  #cellOf(lat, lng) {
    return [Math.floor(lat / this.cellSizeDeg), Math.floor(lng / this.cellSizeDeg)];
  }

  upsert(id, lat, lng) {
    const [r, c] = this.#cellOf(lat, lng);
    const key = `${r}:${c}`;
    const prev = this.points.get(id);
    if (prev && prev.cell !== key) this.#leave(prev.cell, id);
    if (!this.cells.has(key)) this.cells.set(key, new Set());
    this.cells.get(key).add(id);
    this.points.set(id, { lat, lng, cell: key });
  }

  #leave(cell, id) {
    const set = this.cells.get(cell);
    set?.delete(id);
    if (set && set.size === 0) this.cells.delete(cell);
  }

  remove(id) {
    const prev = this.points.get(id);
    if (!prev) return;
    this.#leave(prev.cell, id);
    this.points.delete(id);
  }

  get(id) {
    const p = this.points.get(id);
    return p ? { lat: p.lat, lng: p.lng } : undefined;
  }

  /** Ids within `radiusKm` of the point, nearest first, with distances. */
  nearby(lat, lng, radiusKm) {
    const latSpan = radiusKm / 111.32;
    const lngSpan = radiusKm / (111.32 * Math.max(Math.cos(toRad(lat)), 0.01));
    const [r0, c0] = this.#cellOf(lat - latSpan, lng - lngSpan);
    const [r1, c1] = this.#cellOf(lat + latSpan, lng + lngSpan);
    const out = [];
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const set = this.cells.get(`${r}:${c}`);
        if (!set) continue;
        for (const id of set) {
          const p = this.points.get(id);
          const distanceKm = haversineKm({ lat, lng }, p);
          if (distanceKm <= radiusKm) out.push({ id, distanceKm });
        }
      }
    }
    return out.sort((a, b) => a.distanceKm - b.distanceKm);
  }
}
