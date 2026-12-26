// Wall collision for furniture movement.
//
// Model: every solid piece of wall is an axis-aligned rectangle (the
// rendered wall thickness, with door / open-passage gaps subtracted and
// window spans kept solid). An object is its rotated footprint (OBB).
// Resolution is SAT minimum-translation push-out, swept in small steps
// from the previous position so a fast drag or a typed jump can never
// tunnel through a wall: the object stops flush (1mm epsilon gap, so no
// z-fighting) and slides along the wall instead of sticking.
//
// Units are feet everywhere (the editor's canonical unit).

export interface WallRect {
  x0: number; z0: number; x1: number; z1: number;
  /** compass label of the face a user would name, e.g. "North wall" */
  label?: string;
  /** Convex polygon for an angled wall piece (x0..z1 = its bbox).
      Collision uses the real angled shape, not the bbox. */
  pts?: { x: number; z: number }[];
}
export interface Footprint {
  x: number; z: number; w: number; d: number; rot: number; // rot degrees
}

/** 1mm in feet: the flush gap left between object and wall face. */
export const EPS_FT = 1 / 304.8;

interface Pt { x: number; z: number }

export function obbCorners(o: Footprint): Pt[] {
  const r = (o.rot * Math.PI) / 180;
  const c = Math.cos(r), s = Math.sin(r);
  const hw = o.w / 2, hd = o.d / 2;
  // local +x -> (c, -s), local +z -> (s, c) matches the renderer's
  // matModel rotation (x' = c*x + s*z, z' = -s*x + c*z)
  return [
    { x: o.x + c * -hw + s * -hd, z: o.z - s * -hw + c * -hd },
    { x: o.x + c * hw + s * -hd, z: o.z - s * hw + c * -hd },
    { x: o.x + c * hw + s * hd, z: o.z - s * hw + c * hd },
    { x: o.x + c * -hw + s * hd, z: o.z - s * -hw + c * hd },
  ];
}

export function aabbOf(o: Footprint): WallRect {
  const cs = obbCorners(o);
  return {
    x0: Math.min(...cs.map((p) => p.x)), x1: Math.max(...cs.map((p) => p.x)),
    z0: Math.min(...cs.map((p) => p.z)), z1: Math.max(...cs.map((p) => p.z)),
  };
}

function project(pts: Pt[], ax: number, az: number): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (const p of pts) {
    const v = p.x * ax + p.z * az;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

/**
 * Penetration of the OBB into one wall rect. Returns the minimum
 * translation vector (push-out) and depth in feet, or null when clear
 * (touching within EPS counts as clear).
 */
export function penetration(o: Footprint, rect: WallRect): { dx: number; dz: number; depth: number } | null {
  const corners = obbCorners(o);
  const rectPts: Pt[] = rect.pts && rect.pts.length >= 3 ? rect.pts : [
    { x: rect.x0, z: rect.z0 }, { x: rect.x1, z: rect.z0 },
    { x: rect.x1, z: rect.z1 }, { x: rect.x0, z: rect.z1 },
  ];
  const r = (o.rot * Math.PI) / 180;
  const axes: [number, number][] = [
    [Math.cos(r), -Math.sin(r)],
    [Math.sin(r), Math.cos(r)],
  ];
  // wall edge normals (axis walls give [1,0]/[0,1]; angled walls give
  // their true normal, so furniture stops flush on an angled wall)
  for (let i = 0; i < rectPts.length; i++) {
    const a = rectPts[i]!, b = rectPts[(i + 1) % rectPts.length]!;
    const ex = b.x - a.x, ez = b.z - a.z;
    const len = Math.hypot(ex, ez);
    if (len < 1e-6) continue;
    axes.push([-ez / len, ex / len]);
  }
  let best: { dx: number; dz: number; depth: number } | null = null;
  for (const [ax, az] of axes) {
    const [a0, a1] = project(corners, ax, az);
    const [b0, b1] = project(rectPts, ax, az);
    const overlap = Math.min(a1, b1) - Math.max(a0, b0);
    if (overlap <= EPS_FT * 0.5) return null; // separated (or just touching)
    if (!best || overlap < best.depth) {
      // push the object away from the rect centre along this axis
      const oc = (a0 + a1) / 2, bc = (b0 + b1) / 2;
      const sign = oc >= bc ? 1 : -1;
      best = { dx: ax * sign * (overlap + EPS_FT), dz: az * sign * (overlap + EPS_FT), depth: overlap };
    }
  }
  return best;
}

/** Deepest penetration (feet) of the object into any wall; 0 when clear. */
export function maxPenetration(o: Footprint, walls: WallRect[]): number {
  let m = 0;
  for (const rect of walls) {
    const p = penetration(o, rect);
    if (p && p.depth > m) m = p.depth;
  }
  return m;
}

/**
 * Push an object out of all walls (iterative MTV; corners resolve over
 * a few passes). Used for rotate / resize / placement / load repair,
 * where there is no travel path. Returns the corrected centre and any
 * residual penetration (only when the object is bigger than the space).
 */
export function pushOut(o: Footprint, walls: WallRect[]): { x: number; z: number; residualFt: number } {
  let { x, z } = o;
  for (let iter = 0; iter < 24; iter++) {
    let moved = false;
    for (const rect of walls) {
      const p = penetration({ ...o, x, z }, rect);
      if (p) { x += p.dx; z += p.dz; moved = true; }
    }
    if (!moved) break;
  }
  return { x, z, residualFt: maxPenetration({ ...o, x, z }, walls) };
}

/**
 * Swept move: walk from `from` to `to` in <=12mm steps, resolving
 * push-out at each step. The object slides along walls and stops flush;
 * it can pass through a door gap only if the footprint truly fits.
 * `from` must itself be (nearly) penetration-free; it is repaired first.
 */
export function sweepMove(
  o: Footprint,
  from: { x: number; z: number },
  to: { x: number; z: number },
  walls: WallRect[],
): { x: number; z: number; residualFt: number; blocked: boolean } {
  const start = pushOut({ ...o, x: from.x, z: from.z }, walls);
  let cx = start.x, cz = start.z;
  const dist = Math.hypot(to.x - cx, to.z - cz);
  // Cap the step count so a fast pointer jump never stalls the drag;
  // even at the cap the step stays well under wall thickness, so the
  // object still cannot tunnel through a wall.
  const steps = Math.max(1, Math.min(240, Math.ceil(dist / (12 / 304.8))));
  // Sequential steps from the last resolved position (never absolute
  // targets): once blocked at a wall, later steps keep pressing into
  // it and sliding, instead of teleporting to a far target past it.
  const stepX = (to.x - start.x) / steps;
  const stepZ = (to.z - start.z) / steps;
  for (let i = 0; i < steps; i++) {
    const res = pushOut({ ...o, x: cx + stepX, z: cz + stepZ }, walls);
    cx = res.x; cz = res.z;
  }
  const residualFt = maxPenetration({ ...o, x: cx, z: cz }, walls);
  const blocked = Math.hypot(cx - to.x, cz - to.z) > 0.01;
  return { x: cx, z: cz, residualFt, blocked };
}

/**
 * Gap (feet) from the object's AABB to the nearest wall face it faces,
 * with the wall's label. Only faces whose span overlaps the object and
 * which the object is on the room side of are considered, so "flush"
 * means truly against that wall. Returns null when nothing is near.
 */
export function nearestWallGap(
  o: Footprint,
  walls: WallRect[],
): { gapFt: number; label: string } | null {
  const bb = aabbOf(o);
  let best: { gapFt: number; label: string } | null = null;
  const consider = (gap: number, label: string) => {
    if (gap < -EPS_FT * 2) return;
    if (!best || gap < best.gapFt) best = { gapFt: Math.max(0, gap), label };
  };
  for (const r of walls) {
    const zOverlap = bb.z1 > r.z0 + 0.05 && bb.z0 < r.z1 - 0.05;
    const xOverlap = bb.x1 > r.x0 + 0.05 && bb.x0 < r.x1 - 0.05;
    if (zOverlap) {
      consider(r.x0 - bb.x1, r.label ?? "East wall"); // object west of wall
      consider(bb.x0 - r.x1, r.label ?? "West wall"); // object east of wall
    }
    if (xOverlap) {
      consider(r.z0 - bb.z1, r.label ?? "South wall"); // object north of wall
      consider(bb.z0 - r.z1, r.label ?? "North wall"); // object south of wall
    }
  }
  return best;
}

/**
 * Snap candidates: pull the desired centre so an AABB edge sits flush
 * (EPS gap) against a nearby wall face, per axis, when within
 * `thresholdFt`. The caller still runs the result through sweepMove,
 * so snapping can never create penetration.
 */
export function snapToWalls(
  o: Footprint,
  to: { x: number; z: number },
  walls: WallRect[],
  thresholdFt = 0.65,
  axis?: "x" | "z",
): { x: number; z: number } {
  const bb = aabbOf({ ...o, x: to.x, z: to.z });
  const hx = (bb.x1 - bb.x0) / 2, hz = (bb.z1 - bb.z0) / 2;
  let nx = to.x, nz = to.z;
  let bestX = thresholdFt, bestZ = thresholdFt;
  for (const r of walls) {
    const zOverlap = bb.z1 > r.z0 + 0.05 && bb.z0 < r.z1 - 0.05;
    const xOverlap = bb.x1 > r.x0 + 0.05 && bb.x0 < r.x1 - 0.05;
    if (zOverlap && axis !== "z") {
      const gapEast = r.x0 - bb.x1; // wall face east of object
      if (Math.abs(gapEast) < bestX) { bestX = Math.abs(gapEast); nx = r.x0 - EPS_FT - hx; }
      const gapWest = bb.x0 - r.x1;
      if (Math.abs(gapWest) < bestX) { bestX = Math.abs(gapWest); nx = r.x1 + EPS_FT + hx; }
    }
    if (xOverlap && axis !== "x") {
      const gapSouth = r.z0 - bb.z1;
      if (Math.abs(gapSouth) < bestZ) { bestZ = Math.abs(gapSouth); nz = r.z0 - EPS_FT - hz; }
      const gapNorth = bb.z0 - r.z1;
      if (Math.abs(gapNorth) < bestZ) { bestZ = Math.abs(gapNorth); nz = r.z1 + EPS_FT + hz; }
    }
  }
  return { x: nx, z: nz };
}
