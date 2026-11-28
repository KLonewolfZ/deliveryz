// Batch planner: split the waiting orders of ONE restaurant into jobs, one job per rider.
//
// Orders heading the same way are grouped so one rider can drop them in a single trip,
// as long as no customer's food is delayed more than `maxDetourMin` compared with a
// direct delivery. Orders that don't fit together go to separate riders.

import { etaMinutes } from './geo.js';

export const BATCH_DEFAULTS = {
  maxOrdersPerJob: 3, // bag capacity of one motorbike
  maxDetourMin: 8, // max extra minutes any customer may wait because of batching
  maxBearingDiffDeg: 45, // only group orders in roughly the same direction
  stopServiceMin: 1.5, // time spent at each drop-off (parking, handover)
};

/** Compass bearing in degrees (0 = north, 90 = east) from a to b. */
export function bearingDeg(a, b) {
  const dx = (b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180);
  const dy = b.lat - a.lat;
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
}

const angleDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

function permutations(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

/**
 * Arrival time (minutes after leaving `start`) at each stop when visiting `stops` in order.
 * Service time is added after every stop except the last, because the rider must hand over
 * food before driving on.
 */
export function routeArrivals(start, stops, stopServiceMin = BATCH_DEFAULTS.stopServiceMin) {
  let t = 0;
  let at = start;
  return stops.map((s, i) => {
    t += etaMinutes(at, s) + (i > 0 ? stopServiceMin : 0);
    at = s;
    return t;
  });
}

/** Cheapest drop-off order for a small set of orders; null if any detour limit is broken. */
export function bestRoute(pickup, orders, opts = BATCH_DEFAULTS) {
  let best = null;
  for (const perm of permutations(orders)) {
    const arrivals = routeArrivals(pickup, perm.map((o) => o.dropoff), opts.stopServiceMin);
    const ok = perm.every((o, i) => arrivals[i] - etaMinutes(pickup, o.dropoff) <= opts.maxDetourMin);
    if (!ok) continue;
    const total = arrivals[arrivals.length - 1];
    if (!best || total < best.totalMin) {
      best = { orders: perm, totalMin: total, arrivals: Object.fromEntries(perm.map((o, i) => [o.id, arrivals[i]])) };
    }
  }
  return best;
}

/**
 * Greedy grouping. Oldest order seeds a group; the closest-direction orders join while
 * capacity and detour limits hold. Returns groups oldest-first so they get riders first.
 */
export function planBatches(pickup, orders, options = {}) {
  const opts = { ...BATCH_DEFAULTS, ...options };
  const remaining = [...orders].sort((a, b) => a.createdAt - b.createdAt);
  const bearing = new Map(remaining.map((o) => [o.id, bearingDeg(pickup, o.dropoff)]));
  const groups = [];

  while (remaining.length) {
    const seed = remaining.shift();
    let group = bestRoute(pickup, [seed], { ...opts, maxDetourMin: Infinity });
    const candidates = remaining
      .filter((o) => angleDiff(bearing.get(o.id), bearing.get(seed.id)) <= opts.maxBearingDiffDeg)
      .sort((a, b) => angleDiff(bearing.get(a.id), bearing.get(seed.id)) - angleDiff(bearing.get(b.id), bearing.get(seed.id)));

    for (const c of candidates) {
      if (group.orders.length >= opts.maxOrdersPerJob) break;
      const trial = bestRoute(pickup, [...group.orders, c], opts);
      if (trial) {
        group = trial;
        remaining.splice(remaining.indexOf(c), 1);
      }
    }
    groups.push(group);
  }
  return groups;
}
