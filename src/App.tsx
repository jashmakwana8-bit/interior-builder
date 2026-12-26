import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MeshBuilder, FURNITURE, VARIANTS, buildFurniture, boxEdges, planeGeom, shadeHex, polygonArea, polygonFlat, polygonPrism, pointInPolygon, type FurnitureKind, type Pt2 } from "./geometry";
import { PLAN_ACCEPT, PLAN_FORMATS_LABEL, parseDxf, renderDxfPlan, dxfHints } from "./planFiles";
import { PdfViewer } from "./pdfViewer";
import { Renderer, matLookAt, matModel, matMultiply, matPerspective, norm3, cross3, type DrawItem } from "./renderer";
import { importFile, guessFeet, type ImportedMesh } from "./importers";
import { exportGLB, exportDAE, exportOBJ, exportFBX, exportDXF, makeZip, downloadBlob, type ExportMesh } from "./exporters";
import { api, bytesToBase64, FIELDS } from "./api";
import { pushOut, sweepMove, snapToWalls, nearestWallGap, maxPenetration, aabbOf, type WallRect } from "./collision";

/* ================= types & helpers ================= */
type Wall = "N" | "S" | "E" | "W";
interface Opening { id: string; type: "door" | "window"; wall: Wall; offset: number; width: number; height: number; sill: number }
interface Obj { id: string; kind: string; name: string; x: number; z: number; rot: number; w: number; d: number; h: number; color: string; meshId?: string; meshRaw?: [number, number, number]; refImage?: string; refLink?: string;
  assumed?: boolean; backWall?: string;
  y?: number; // elevation of object base (lamp on side table, fan/light at ceiling, art on wall)
  variant?: string; // built-in real-model design id (see VARIANTS in geometry.ts)
  detail?: boolean; detailLevel?: 1 | 2 | 3 } // auto room-detailing piece + density tier
type DetailDensity = "off" | "minimal" | "standard" | "full";
interface RenderCamera { x: number; z: number; y: number; tx: number; tz: number; ty: number; lensMm: number }
interface WallRef { id: string; label: string; wallKey: string; refImage?: string; refLink?: string }
type RoomKind = "bedroom" | "living" | "dining" | "kitchen" | "toilet" | "bath" | "parking" | "stairs" | "passage" | "balcony" | "pooja" | "store" | "other";
interface FloorRoom {
  id: string; name: string; kind: RoomKind;
  x: number; z: number; w: number; d: number; // feet, origin top-left of overall outline, z = down the plan
  labelW: number | null; labelD: number | null; confidence: number; notes: string;
  // converter output: exact face as merged rectangles (L-shaped rooms),
  // clear interior size, void/X space flag, label anchor (seed point)
  cells?: { x: number; z: number; w: number; d: number }[];
  clearW?: number; clearD?: number; isVoid?: boolean; labelX?: number; labelZ?: number;
  polygon?: Pt2[]; // real room outline (L-shape / cut corner), feet
}
interface FloorOpening {
  id: string; type: "door" | "window" | "open";
  x: number; z: number; width: number; angleDeg: number; confidence: number; notes: string;
  hinge?: string; swing?: string; openDeg?: number; // door leaf state (default CLOSED, flush in frame)
  sill?: number; head?: number; // windows only, feet from floor (materialised by room type)
}
interface PlanFurniture {
  type: string; x: number; z: number; w: number; d: number;
  backWall: string; seats: number; confidence: number;
}
interface StairSpec {
  type: string; x: number; z: number; w: number; d: number;
  entrySide: string; upDir: string; turnDir: string;
  confidence: number; notes: string;
}
interface FloorPlan {
  title: string; overallW: number; overallD: number;
  rooms: FloorRoom[]; openings: FloorOpening[]; warnings: string[];
  furniture?: PlanFurniture[]; stairs?: StairSpec[];
  wallSegs?: { horiz: boolean; fixed: number; a0: number; a1: number }[]; // exact walls from converter
  boundary?: Pt2[]; // exact plan outline, feet — 3D follows this shape
  wallLines?: { x1: number; z1: number; x2: number; z2: number }[]; // angled walls
  ceilingHeightFt?: number | null; // height printed on plan, if any
  ceilingHeightSource?: string;
}
interface Project {
  id: string; name: string; roomW: number; roomD: number; roomH: number;
  wallColor: string; floorColor: string; openings: Opening[]; objects: Obj[];
  floor?: FloorPlan | null;
  planImage?: string | null; source: "plan" | "manual"; createdAt: number; updatedAt: number;
  details?: DetailDensity; manualKind?: RoomKind;
  camera?: RenderCamera; wallRefs?: WallRef[];
  // Wall paint/panel design band heights from floor (feet). Default:
  // full height (bottom 0, top = ceiling). Render maths uses these so
  // paint/panel ends at the same height in the AI photo.
  wallDesign?: { bottomFt: number; topFt: number };
  // Warm-look restyle applied once on load (default colours only —
  // anything the designer recoloured or referenced is never touched).
  warmLook?: boolean;
}
interface Account {
  id: string; name: string; mobile: string; pilot?: boolean;
  // Owner workspace flag (kept for shared code paths; in this deploy
  // there is no owner login — only Darshit / Neel sign in).
  ownerWorkspace?: boolean;
}

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function fmtFt(ft: number): string {
  const sign = ft < 0 ? "-" : "";
  const totalIn = Math.round(Math.abs(ft) * 12);
  const f = Math.floor(totalIn / 12), inch = totalIn % 12;
  return `${sign}${f}' ${inch}"`;
}
// Parse 5'6" / 5' 6 1/2" / 5.5 / 66" / 66in / 1676mm / 1.68m / 5-6
export function parseDim(s: string): number | null {
  const t = s.trim().toLowerCase().replace(/,/g, "");
  if (!t) return null;
  let m = t.match(/^(-?[\d.]+)\s*mm$/); if (m) return parseFloat(m[1]!) / 304.8;
  m = t.match(/^(-?[\d.]+)\s*m$/); if (m) return parseFloat(m[1]!) * 3.28084;
  m = t.match(/^(-?[\d.]+)\s*(in|")$/); if (m) return parseFloat(m[1]!) / 12;
  m = t.match(/^(-?\d+)\s*'\s*([\d.]+)?\s*(?:(\d+)\s*\/\s*(\d+))?\s*"?$/);
  if (m) {
    const f = parseInt(m[1]!, 10);
    let inch = m[2] ? parseFloat(m[2]) : 0;
    if (m[3] && m[4]) inch += parseInt(m[3], 10) / parseInt(m[4], 10);
    return f + inch / 12;
  }
  m = t.match(/^(-?\d+)\s*-\s*([\d.]+)$/);
  if (m) return parseInt(m[1]!, 10) + parseFloat(m[2]!) / 12;
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : null;
}
/* All persistence is server-side: accounts, projects,
   plan-read jobs and imported meshes live in the server database via
   actions — nothing is kept on the device, so the space can be
   shared and workspaces survive reloads and device changes. */

/** Reference photo -> downscaled JPEG data URL (max 640px) so projects
    stay small and drag/autosave stay smooth. Same path everywhere:
    Selected panel, Render checklist, walls/floor/ceiling. */
function downscaleImage(file: File, maxPx = 640): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxPx / Math.max(img.naturalWidth, img.naturalHeight));
      const cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.round(img.naturalWidth * scale));
      cv.height = Math.max(1, Math.round(img.naturalHeight * scale));
      cv.getContext("2d")!.drawImage(img, 0, 0, cv.width, cv.height);
      resolve(cv.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read that image.")); };
    img.src = url;
  });
}

/* Sign-in: only the two pilot users (Darshit / Neel) sign in with
   name + PIN, verified SERVER-side only — no PIN exists in this
   client, and there is no account creation. The server returns a
   session token + that workspace's own projects, so one user's
   interiors never appear in another's workspace. */
interface PilotServerProject { id: string; name: string; data: string; updatedAt: string }

/* Imported mesh geometry: kept on the server (saveMesh/loadMesh),
   scoped to the signed-in workspace. The token is omitted for the owner
   workspace so the server scopes it to the verified owner. */
const meshCache = new Map<string, Float32Array>();
const meshRawSize = new Map<string, [number, number, number]>();
const MESH_SAVE_MAX_BYTES = 18_000_000; // ~24M base64 chars, the server cap
async function meshStore(id: string, data: Float32Array, token: string | null): Promise<boolean> {
  meshCache.set(id, data);
  if (data.byteLength > MESH_SAVE_MAX_BYTES) return false;
  try {
    const res = await api.saveMesh({
      token: token ?? undefined, id,
      dataBase64: bytesToBase64(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
    });
    return res.ok;
  } catch { return false; }
}
async function meshLoad(id: string, token: string | null): Promise<Float32Array | null> {
  if (meshCache.has(id)) return meshCache.get(id)!;
  try {
    const res = await api.loadMesh({ token: token ?? undefined, id });
    if (!res.dataBase64) return null;
    const bin = atob(res.dataBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const d = new Float32Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 4));
    meshCache.set(id, d);
    return d;
  } catch { return null; }
}

const WALL_COLORS = ["#f0e7d8", "#e8e0d0", "#f2efe9", "#e3d3c2", "#dfe5e8", "#cfd8c8", "#b8c4ce", "#8fa3b0", "#5d6d7a", "#c9a689"];
const FLOOR_COLORS: { name: string; hex: string }[] = [
  { name: "Ivory marble", hex: "#e7dfd0" }, { name: "Oak wood", hex: "#a87c50" }, { name: "Light laminate", hex: "#cbb28a" },
  { name: "White marble", hex: "#e9e7e2" }, { name: "Walnut", hex: "#6e4a30" }, { name: "Grey tile", hex: "#9aa0a4" },
];
const OBJ_COLORS = ["#8a5a3b", "#a9744f", "#5b4632", "#e8e2d6", "#4f6f7a", "#7a8c5c", "#9a4a42", "#3e4a54", "#c9a227", "#2b2b2b", "#d9c7a7", "#6b4d8e"];

function newProject(name: string, w: number, d: number, h: number, source: "plan" | "manual"): Project {
  return {
    id: uid(), name, roomW: w, roomD: d, roomH: h,
    // warm neutral default look: cream walls, glossy ivory marble floor
    wallColor: "#f0e7d8", floorColor: "#e7dfd0",
    openings: [
      { id: uid(), type: "door", wall: "S", offset: Math.max(0.5, w - 4), width: 3, height: 7, sill: 0 },
      // window on the side wall so the bed/sofa wall stays a clean
      // panelled feature wall, curtains layered on the side
      { id: uid(), type: "window", wall: "E", offset: Math.max(0.5, d / 2 - 2.5), width: 5, height: 1200 / 304.8, sill: 900 / 304.8 }, // sill 900mm, head 2100mm
    ],
    objects: [], planImage: null, source, createdAt: Date.now(), updatedAt: Date.now(), details: "standard", warmLook: true,
  };
}
function starterFurniture(p: Project): Obj[] {
  const mk = (kind: FurnitureKind, x: number, z: number, rot: number): Obj => {
    const f = FURNITURE.find((x2) => x2.kind === kind)!;
    return { id: uid(), kind, name: f.name, x, z, rot, w: f.w, d: f.d, h: f.h, color: f.color };
  };
  const W = p.roomW, D = p.roomD;
  const kind = p.manualKind ?? "bedroom";
  const sets: Record<string, Obj[]> = {
    bedroom: [
      mk("rug", W / 2, D / 2 + 0.4, 0),
      mk("bed", W / 2, 3.4, 0),
      mk("sidetable", Math.max(1, W / 2 - 3.4), 1.2, 0),
      mk("sidetable", Math.min(W - 1, W / 2 + 3.4), 1.2, 0),
      mk("wardrobe", 1.1, D / 2, 90),
      mk("tvunit", W / 2, D - 0.8, 180),
    ],
    living: [
      mk("rug", W / 2, D / 2 + 0.6, 0),
      mk("sofa", W / 2, 1.7, 0),
      mk("armchair", Math.max(1.6, W / 2 - 4.6), D / 2, 90),
      mk("armchair", Math.min(W - 1.6, W / 2 + 4.6), D / 2, 270),
      mk("tvunit", W / 2, D - 0.8, 180),
    ],
    dining: [
      mk("dining", W / 2, D / 2, 0),
      mk("chair", W / 2 - 1.5, D / 2 - 2.4, 0), mk("chair", W / 2 + 1.5, D / 2 - 2.4, 0),
      mk("chair", W / 2 - 1.5, D / 2 + 2.4, 180), mk("chair", W / 2 + 1.5, D / 2 + 2.4, 180),
      mk("chair", W / 2 - 3.9, D / 2, 90), mk("chair", W / 2 + 3.9, D / 2, 270),
    ],
    kitchen: [
      mk("counter", W / 2, 1.1, 0),
      mk("fridge", Math.max(1.3, W - 1.3), 1.3, 0),
    ],
    toilet: [mk("wc", 1.2, 1.3, 0), mk("basin", Math.min(W - 1.1, 3.6), 0.95, 0)],
    bath: [mk("wc", 1.2, 1.3, 0), mk("basin", Math.min(W - 1.1, 3.6), 0.95, 0), mk("shower", W - 1.7, D - 1.7, 0)],
    other: [],
  };
  return (sets[kind] ?? sets.bedroom!)
    .filter((o) => o.x > 0.4 && o.x < W - 0.4 && o.z > 0.4 && o.z < D - 0.4);
}

/* ===== furniture placement: plan symbols first, assumed fallback =====
   Facing convention (one, everywhere): backWall = compass side the
   item's back/head is against. Local geometry has back/head at -z and
   front facing +z, so backWall N=rot0, E=rot270, S=rot180, W=rot90.
   Bed headboard east => rot 270, bed extends west from the east wall.
   Hard rule: nothing generated extends outside its room/boundary, and
   nothing sits in a door swing. Symbol furniture is placed as drawn;
   rooms with no symbols get a marked-assumed default set. */
export function rotForBackWall(backWall: string): number {
  return backWall === "E" ? 270 : backWall === "S" ? 180 : backWall === "W" ? 90 : 0;
}
function backWallForRot(rot: number): string {
  const r = ((Math.round(rot / 90) % 4) + 4) % 4;
  return ["N", "W", "S", "E"][r]!;
}
interface Rect { x0: number; z0: number; x1: number; z1: number }
function objRect(o: { x: number; z: number; w: number; d: number; rot: number }): Rect {
  const r = (o.rot * Math.PI) / 180;
  const hx = (Math.abs(o.w * Math.cos(r)) + Math.abs(o.d * Math.sin(r))) / 2;
  const hz = (Math.abs(o.w * Math.sin(r)) + Math.abs(o.d * Math.cos(r))) / 2;
  return { x0: o.x - hx, z0: o.z - hz, x1: o.x + hx, z1: o.z + hz };
}
function rectsOverlap(a: Rect, b: Rect, pad = 0): boolean {
  return a.x0 < b.x1 + pad && a.x1 > b.x0 - pad && a.z0 < b.z1 + pad && a.z1 > b.z0 - pad;
}
/* Door swing sector as its bounding quadrant square (conservative). */
function doorSwingRect(o: FloorOpening): Rect | null {
  if (o.type !== "door") return null;
  const horiz = Math.abs(((o.angleDeg % 180) + 180) % 180) < 45;
  const hw = o.width / 2;
  const hinge = o.hinge || (horiz ? "W" : "N");
  const swing = o.swing || (horiz ? "S" : "E");
  const hx = horiz ? o.x + (hinge === "E" ? hw : -hw) : o.x;
  const hz = horiz ? o.z : o.z + (hinge === "S" ? hw : -hw);
  const closedX = horiz ? (hinge === "E" ? -1 : 1) : 0;
  const closedZ = horiz ? 0 : hinge === "S" ? -1 : 1;
  const towardX = swing === "E" ? 1 : swing === "W" ? -1 : 0;
  const towardZ = swing === "S" ? 1 : swing === "N" ? -1 : 0;
  const xs = [hx, hx + closedX * o.width, hx + towardX * o.width];
  const zs = [hz, hz + closedZ * o.width, hz + towardZ * o.width];
  return { x0: Math.min(...xs), z0: Math.min(...zs), x1: Math.max(...xs), z1: Math.max(...zs) };
}
function roomAt(floor: FloorPlan, x: number, z: number): FloorRoom | null {
  let best: FloorRoom | null = null; let bestD = Infinity;
  for (const r of floor.rooms) {
    if (r.isVoid) continue;
    const inCells = r.cells?.some((c) => x >= c.x - 0.3 && x <= c.x + c.w + 0.3 && z >= c.z - 0.3 && z <= c.z + c.d + 0.3);
    const inBox = x >= r.x - 0.3 && x <= r.x + r.w + 0.3 && z >= r.z - 0.3 && z <= r.z + r.d + 0.3;
    if (inCells || inBox) return r;
    const d = Math.hypot(x - (r.x + r.w / 2), z - (r.z + r.d / 2));
    if (d < bestD) { bestD = d; best = r; }
  }
  return bestD < 2.2 ? best : null;
}

const SYMBOL_MAP: Record<string, { kind: FurnitureKind; name: string; w?: number; d?: number }> = {
  bed_double: { kind: "bed", name: "Bed" },
  bed_single: { kind: "bed", name: "Single bed", w: 3.28, d: 6.56 },
  side_table: { kind: "sidetable", name: "Side table" },
  wardrobe: { kind: "wardrobe", name: "Wardrobe" },
  sofa3: { kind: "sofa", name: "Sofa 3-seat" },
  sofa2: { kind: "sofa", name: "Sofa 2-seat", w: 4.92 },
  armchair: { kind: "armchair", name: "Armchair" },
  coffee_table: { kind: "desk", name: "Coffee table", w: 3.61, d: 1.97 },
  tv_unit: { kind: "tvunit", name: "TV unit" },
  dining: { kind: "dining", name: "Dining table" },
  study: { kind: "desk", name: "Study table" },
  dressing: { kind: "desk", name: "Dressing table", w: 2.95, d: 1.48 },
  wc: { kind: "wc", name: "WC" },
  basin: { kind: "basin", name: "Basin" },
  shower: { kind: "shower", name: "Shower", w: 2.95, d: 2.95 },
  bath: { kind: "bath", name: "Bath", w: 5.58, d: 2.46 },
  kitchen_counter: { kind: "counter", name: "Kitchen counter" },
  fridge: { kind: "fridge", name: "Fridge" },
  washing: { kind: "fridge", name: "Washing machine", w: 1.97, d: 1.97 },
  pooja: { kind: "bookshelf", name: "Pooja unit", w: 2.62, d: 1.48 },
  shoe_rack: { kind: "bookshelf", name: "Shoe rack", w: 2.95, d: 1.15 },
  car: { kind: "car", name: "Car" },
};

function starterFloorFurniture(floor: FloorPlan): Obj[] {
  const out: Obj[] = [];
  const mk = (kind: FurnitureKind, name: string, x: number, z: number, rot: number,
    opts: { w?: number; d?: number; assumed?: boolean; backWall?: string } = {}): Obj => {
    const f = FURNITURE.find((x2) => x2.kind === kind) ?? FURNITURE[0]!;
    return {
      id: uid(), kind, name, x, z, rot,
      w: opts.w ?? f.w, d: opts.d ?? f.d, h: f.h, color: f.color,
      assumed: opts.assumed, backWall: opts.backWall,
    };
  };
  const swings = floor.openings.map(doorSwingRect).filter((r): r is Rect => r !== null);
  const inSwing = (o: Obj) => o.kind !== "rug" && swings.some((sr) => rectsOverlap(objRect(o), sr, -0.05));
  const wallRects = buildWallRects({ roomW: floor.overallW, roomD: floor.overallD, floor } as Project);
  const clampInside = (o: Obj, _room: FloorRoom | null) => {
    // hard gate: never inside a wall, stop flush at the inner face
    const res = pushOut(o, wallRects);
    o.x = res.x; o.z = res.z;
  };
  const overlapsPlaced = (o: Obj) => o.kind !== "rug" && out.some((p) => p.kind !== "rug" && rectsOverlap(objRect(o), objRect(p), -0.08));

  /* ---- 1. furniture actually drawn on the plan ---- */
  const roomsWithSymbols = new Set<string>();
  const symbols = [...(floor.furniture ?? [])].sort((a, b) => b.confidence - a.confidence);
  const kept: PlanFurniture[] = [];
  for (const sym of symbols) {
    // dedupe same-type symbols overlapping >50%
    const dup = kept.some((k) => k.type === sym.type
      && Math.abs(k.x - sym.x) < Math.min(k.w, sym.w) * 0.6
      && Math.abs(k.z - sym.z) < Math.min(k.d, sym.d) * 0.6);
    if (!dup) kept.push(sym);
  }
  for (const sym of kept) {
    const map = SYMBOL_MAP[sym.type];
    if (!map) continue;
    const room = roomAt(floor, sym.x, sym.z);
    if (!room) continue;
    // type/room plausibility: a bed symbol read inside a kitchen is a misread
    if ((sym.type.startsWith("bed") && (room.kind === "kitchen" || room.kind === "toilet"))
      || (sym.type === "car" && room.kind !== "parking" && room.kind !== "other")) continue;
    if (room.kind === "stairs" || room.kind === "passage") continue;
    const f = FURNITURE.find((x2) => x2.kind === map.kind) ?? FURNITURE[0]!;
    const rot = sym.backWall ? rotForBackWall(sym.backWall) : 0;
    // size: trust centre + facing over symbol size; keep bbox size only
    // when it is within 0.7-1.3x of the standard (symbols often off-scale)
    const alongW = rot === 90 || rot === 270 ? sym.d : sym.w;
    const alongD = rot === 90 || rot === 270 ? sym.w : sym.d;
    const stdW = map.w ?? f.w, stdD = map.d ?? f.d;
    const useW = sym.type === "kitchen_counter" || sym.type === "wardrobe"
      ? clamp(alongW, 2, 16)
      : alongW > stdW * 0.7 && alongW < stdW * 1.3 ? Math.round(alongW * 2) / 2 : stdW;
    const useD = alongD > stdD * 0.7 && alongD < stdD * 1.3 ? Math.round(alongD * 2) / 2 : stdD;
    const o = mk(map.kind, map.name, sym.x, sym.z, rot, { w: useW, d: useD, backWall: sym.backWall || undefined });
    // snap back edge flush to its wall when the symbol sits near it
    if (sym.backWall) {
      const r = objRect(o);
      const inset = 0.22;
      if (sym.backWall === "N" && Math.abs(r.z0 - room.z) < 1.1) o.z += room.z + inset - r.z0;
      if (sym.backWall === "S" && Math.abs(r.z1 - (room.z + room.d)) < 1.1) o.z -= r.z1 - (room.z + room.d - inset);
      if (sym.backWall === "W" && Math.abs(r.x0 - room.x) < 1.1) o.x += room.x + inset - r.x0;
      if (sym.backWall === "E" && Math.abs(r.x1 - (room.x + room.w)) < 1.1) o.x -= r.x1 - (room.x + room.w - inset);
    }
    clampInside(o, room);
    if (overlapsPlaced(o)) continue;
    if (inSwing(o)) {
      // nudge along the wall out of the swing; omit small items if stuck
      const tries: [number, number][] = [[1.2, 0], [-1.2, 0], [0, 1.2], [0, -1.2], [2.4, 0], [-2.4, 0], [0, 2.4], [0, -2.4]];
      let fixed = false;
      for (const [dx, dz] of tries) {
        const cand = { ...o, x: o.x + dx, z: o.z + dz };
        clampInside(cand, room);
        if (!inSwing(cand) && !overlapsPlaced(cand)) { o.x = cand.x; o.z = cand.z; fixed = true; break; }
      }
      if (!fixed && sym.type !== "bed_double" && sym.type !== "sofa3") continue;
    }
    out.push(o);
    roomsWithSymbols.add(room.id);
    // dining chairs generated from the counted seats, facing the table
    if (sym.type === "dining") {
      const seats = sym.seats >= 2 ? sym.seats : 6;
      const axisEW = o.w >= o.d || rot === 0 || rot === 180;
      const spots: { x: number; z: number; rot: number }[] = [];
      if (axisEW) {
        const per = seats >= 6 ? 2 : Math.max(1, Math.floor(seats / 2));
        for (let i = 0; i < per; i++) {
          const off = per === 1 ? 0 : (i - (per - 1) / 2) * (o.w / per);
          spots.push({ x: o.x + off, z: o.z - o.d / 2 - 0.95, rot: 0 });
          spots.push({ x: o.x + off, z: o.z + o.d / 2 + 0.95, rot: 180 });
        }
        if (seats >= 5) spots.push({ x: o.x - o.w / 2 - 0.95, z: o.z, rot: 90 });
        if (seats >= 6) spots.push({ x: o.x + o.w / 2 + 0.95, z: o.z, rot: 270 });
      } else {
        const per = seats >= 6 ? 2 : Math.max(1, Math.floor(seats / 2));
        for (let i = 0; i < per; i++) {
          const off = per === 1 ? 0 : (i - (per - 1) / 2) * (o.d / per);
          spots.push({ x: o.x - o.w / 2 - 0.95, z: o.z + off, rot: 90 });
          spots.push({ x: o.x + o.w / 2 + 0.95, z: o.z + off, rot: 270 });
        }
        if (seats >= 5) spots.push({ x: o.x, z: o.z - o.d / 2 - 0.95, rot: 0 });
        if (seats >= 6) spots.push({ x: o.x, z: o.z + o.d / 2 + 0.95, rot: 180 });
      }
      for (const sp of spots.slice(0, Math.max(seats, 4))) {
        const chair = mk("chair", "Dining chair", sp.x, sp.z, sp.rot, { backWall: backWallForRot(sp.rot) });
        clampInside(chair, room);
        if (!inSwing(chair) && !overlapsPlaced(chair)) out.push(chair);
      }
    }
  }

  /* ---- 2. assumed fallback for rooms with no drawn furniture ---- */
  const wallOpenings = (room: FloorRoom, wall: string) => floor.openings.filter((o) => {
    const horiz = Math.abs(((o.angleDeg % 180) + 180) % 180) < 45;
    if (wall === "N") return horiz && Math.abs(o.z - room.z) < 1.1 && o.x > room.x - 0.5 && o.x < room.x + room.w + 0.5;
    if (wall === "S") return horiz && Math.abs(o.z - (room.z + room.d)) < 1.1 && o.x > room.x - 0.5 && o.x < room.x + room.w + 0.5;
    if (wall === "W") return !horiz && Math.abs(o.x - room.x) < 1.1 && o.z > room.z - 0.5 && o.z < room.z + room.d + 0.5;
    return !horiz && Math.abs(o.x - (room.x + room.w)) < 1.1 && o.z > room.z - 0.5 && o.z < room.z + room.d + 0.5;
  });
  // best wall for a back-to-wall item: solid (no door), window behind is
  // a heavy penalty, longer wall preferred. Returns wall + centre offset.
  const bestWall = (room: FloorRoom, itemW: number, itemD: number): { wall: string; along: number } | null => {
    let best: { wall: string; along: number; score: number } | null = null;
    for (const wall of ["N", "E", "S", "W"]) {
      const wallLen = wall === "N" || wall === "S" ? room.w : room.d;
      const roomDepth = wall === "N" || wall === "S" ? room.d : room.w;
      if (wallLen < itemW + 0.4 || roomDepth < itemD + 1.6) continue;
      const ops = wallOpenings(room, wall);
      if (ops.some((o) => o.type === "door" || o.type === "open")) {
        // door on this wall: only usable if a clear run beside it fits
        const doorSpan = ops.filter((o) => o.type !== "window")
          .map((o) => (wall === "N" || wall === "S" ? o.x - room.x : o.z - room.z));
        const clearRuns: [number, number][] = [];
        let cur = 0.3;
        for (const c of doorSpan.sort((a, b) => a - b)) { clearRuns.push([cur, c - 1.6]); cur = c + 1.6; }
        clearRuns.push([cur, wallLen - 0.3]);
        const run = clearRuns.find(([a, b]) => b - a >= itemW);
        if (!run) continue;
        const score = 40 - wallLen;
        if (!best || score < best.score) best = { wall, along: (run[0] + run[1]) / 2, score };
        continue;
      }
      const hasWindow = ops.some((o) => o.type === "window");
      const score = (hasWindow ? 25 : 0) - wallLen;
      if (!best || score < best.score) best = { wall, along: wallLen / 2, score };
    }
    return best;
  };
  const placeOnWall = (room: FloorRoom, kind: FurnitureKind, name: string,
    wall: string, along: number, opts: { w?: number; d?: number } = {}): Obj => {
    const f = FURNITURE.find((x2) => x2.kind === kind) ?? FURNITURE[0]!;
    const w = opts.w ?? f.w, d = opts.d ?? f.d;
    const inset = 0.24;
    let x = room.x + room.w / 2, z = room.z + room.d / 2;
    if (wall === "N") { x = room.x + along; z = room.z + inset + d / 2; }
    if (wall === "S") { x = room.x + along; z = room.z + room.d - inset - d / 2; }
    if (wall === "W") { x = room.x + inset + d / 2; z = room.z + along; }
    if (wall === "E") { x = room.x + room.w - inset - d / 2; z = room.z + along; }
    const o = mk(kind, name, x, z, rotForBackWall(wall), { w, d, assumed: true, backWall: wall });
    clampInside(o, room);
    return o;
  };
  const tryPush = (o: Obj) => {
    if (!inSwing(o) && !overlapsPlaced(o)) { out.push(o); return true; }
    return false;
  };

  for (const room of floor.rooms) {
    if (room.isVoid || roomsWithSymbols.has(room.id)) continue;
    if (room.kind === "stairs" || room.kind === "passage" || room.kind === "parking" || room.kind === "balcony") continue;
    const cx = room.x + room.w / 2, cz = room.z + room.d / 2;
    if (room.kind === "bedroom" && room.w >= 7.5 && room.d >= 7.5) {
      const bedW = room.w >= 9.5 && room.d >= 9.5 ? 5.33 : 4.99;
      const spot = bestWall(room, bedW, 6.83);
      if (spot) {
        const bed = placeOnWall(room, "bed", "Bed", spot.wall, spot.along, { w: bedW });
        if (tryPush(bed)) {
          // side tables flank the headboard, flush to the same wall
          for (const side of [-1, 1]) {
            const st = placeOnWall(room, "sidetable", "Side table", spot.wall,
              spot.along + side * (bedW / 2 + 0.85), {});
            tryPush(st);
          }
          const rug = mk("rug", "Rug", bed.x, bed.z, bed.rot, { assumed: true });
          const fr = (bed.rot * Math.PI) / 180;
          rug.x += Math.sin(fr) * 1.1; rug.z += Math.cos(fr) * 1.1;
          clampInside(rug, room);
          out.push(rug);
        }
        // wardrobe on a different solid wall
        for (const wall of ["N", "E", "S", "W"].filter((w) => w !== spot.wall)) {
          const wallLen = wall === "N" || wall === "S" ? room.w : room.d;
          if (wallLen < 5 || wallOpenings(room, wall).some((o) => o.type !== "window")) continue;
          const ward = placeOnWall(room, "wardrobe", "Wardrobe", wall, wallLen / 2, {});
          if (tryPush(ward)) break;
        }
      }
    } else if (room.kind === "living" && room.w >= 8 && room.d >= 7) {
      const spot = bestWall(room, 6.56, 2.95);
      if (spot) {
        const sofa = placeOnWall(room, "sofa", "Sofa 3-seat", spot.wall, spot.along, {});
        if (tryPush(sofa)) {
          const opp = spot.wall === "N" ? "S" : spot.wall === "S" ? "N" : spot.wall === "E" ? "W" : "E";
          const oppLen = opp === "N" || opp === "S" ? room.w : room.d;
          if (!wallOpenings(room, opp).some((o) => o.type === "window")) {
            tryPush(placeOnWall(room, "tvunit", "TV unit", opp, oppLen / 2, {}));
          }
          const rug = mk("rug", "Rug", cx, cz, spot.wall === "E" || spot.wall === "W" ? 90 : 0, { assumed: true });
          out.push(rug);
        }
      }
    } else if (room.kind === "dining" && room.w >= 7 && room.d >= 6) {
      const table = mk("dining", "Dining table", cx, cz, room.d > room.w ? 90 : 0, { assumed: true });
      if (tryPush(table)) {
        const axisEW = table.rot === 0;
        const spots = axisEW
          ? [{ x: cx - 1.5, z: cz - 2.45, rot: 0 }, { x: cx + 1.5, z: cz - 2.45, rot: 0 },
             { x: cx - 1.5, z: cz + 2.45, rot: 180 }, { x: cx + 1.5, z: cz + 2.45, rot: 180 },
             { x: cx - 3.9, z: cz, rot: 90 }, { x: cx + 3.9, z: cz, rot: 270 }]
          : [{ x: cx - 2.45, z: cz - 1.5, rot: 90 }, { x: cx - 2.45, z: cz + 1.5, rot: 90 },
             { x: cx + 2.45, z: cz - 1.5, rot: 270 }, { x: cx + 2.45, z: cz + 1.5, rot: 270 },
             { x: cx, z: cz - 3.9, rot: 0 }, { x: cx, z: cz + 3.9, rot: 180 }];
        for (const sp of spots) {
          const chair = mk("chair", "Dining chair", sp.x, sp.z, sp.rot, { assumed: true, backWall: backWallForRot(sp.rot) });
          clampInside(chair, room);
          tryPush(chair);
        }
      }
    } else if (room.kind === "kitchen" && room.w >= 5 && room.d >= 5) {
      const spot = bestWall(room, Math.min(6.56, room.w - 1), 1.97);
      if (spot) {
        const counter = placeOnWall(room, "counter", "Kitchen counter", spot.wall, spot.along,
          { w: clamp((spot.wall === "N" || spot.wall === "S" ? room.w : room.d) - 0.8, 3, 9) });
        tryPush(counter);
      }
    } else if ((room.kind === "toilet" || room.kind === "bath") && room.w >= 3.2 && room.d >= 3.2) {
      const spot = bestWall(room, 1.25, 2.3);
      if (spot) {
        const wc = placeOnWall(room, "wc", "WC", spot.wall, Math.max(1.1, spot.along - 1.2), {});
        if (tryPush(wc)) {
          const basin = placeOnWall(room, "basin", "Basin", spot.wall, spot.along + 1.3, {});
          tryPush(basin);
        }
      }
    }
  }
  return out;
}

/* ===== warm-look shell treatment =====
   False ceiling with stepped cove + warm LED strip + recessed spots,
   cornice at the wall top, and moulding-frame panelling with soft
   backlight on the feature wall behind the bed / sofa / TV. Pure
   geometry on top of the exact room measurements — walls, openings
   and furniture sizes never change. Shown when detailing is not Off. */
const LED_STRIP = "#ffdf9e";
function coveCeiling(b: MeshBuilder, x: number, z: number, w: number, d: number, H: number) {
  if (w < 5 || d < 5) return;
  const inset = clamp(Math.min(w, d) * 0.16, 1.0, 1.9);
  const ivory = "#f5efe0", step = "#efe6d4";
  // dropped perimeter border (bottom at H-0.42)
  b.box(x + w / 2, H - 0.21, z + inset / 2, w, 0.42, inset, ivory);
  b.box(x + w / 2, H - 0.21, z + d - inset / 2, w, 0.42, inset, ivory);
  b.box(x + inset / 2, H - 0.21, z + d / 2, inset, 0.42, d - inset * 2, ivory);
  b.box(x + w - inset / 2, H - 0.21, z + d / 2, inset, 0.42, d - inset * 2, ivory);
  // stepped inner ledge (bottom at H-0.26)
  const s2 = inset + 0.38;
  b.box(x + w / 2, H - 0.13, z + inset + 0.19, w - inset * 2, 0.26, 0.38, step);
  b.box(x + w / 2, H - 0.13, z + d - inset - 0.19, w - inset * 2, 0.26, 0.38, step);
  b.box(x + inset + 0.19, H - 0.13, z + d / 2, 0.38, 0.26, d - s2 * 2, step);
  b.box(x + w - inset - 0.19, H - 0.13, z + d / 2, 0.38, 0.26, d - s2 * 2, step);
  // warm LED strip glowing in the cove step
  b.box(x + w / 2, H - 0.30, z + inset + 0.05, w - inset * 2, 0.07, 0.06, LED_STRIP);
  b.box(x + w / 2, H - 0.30, z + d - inset - 0.05, w - inset * 2, 0.07, 0.06, LED_STRIP);
  b.box(x + inset + 0.05, H - 0.30, z + d / 2, 0.06, 0.07, d - inset * 2, LED_STRIP);
  b.box(x + w - inset - 0.05, H - 0.30, z + d / 2, 0.06, 0.07, d - inset * 2, LED_STRIP);
  // recessed centre panel
  b.box(x + w / 2, H - 0.05, z + d / 2, Math.max(1, w - s2 * 2), 0.1, Math.max(1, d - s2 * 2), step);
  // recessed spotlights in the border
  const spots: [number, number][] = [
    [x + inset / 2, z + inset / 2], [x + w - inset / 2, z + inset / 2],
    [x + inset / 2, z + d - inset / 2], [x + w - inset / 2, z + d - inset / 2],
    [x + w / 2, z + inset / 2], [x + w / 2, z + d - inset / 2],
  ];
  if (d > 11) spots.push([x + inset / 2, z + d / 2], [x + w - inset / 2, z + d / 2]);
  for (const [sx, sz] of spots) {
    b.cylinder(sx, H - 0.43, sz, 0.14, 0.05, "#b08d57", 12);
    b.cylinder(sx, H - 0.455, sz, 0.105, 0.04, "#ffe3a8", 12);
  }
}
function corniceRect(b: MeshBuilder, x: number, z: number, w: number, d: number, H: number, inset: number) {
  const col = "#efe6d4";
  const y = H - 0.62;
  b.box(x + w / 2, y, z + inset, w - inset * 2, 0.24, 0.1, col);
  b.box(x + w / 2, y, z + d - inset, w - inset * 2, 0.24, 0.1, col);
  b.box(x + inset, y, z + d / 2, 0.1, 0.24, d - inset * 2, col);
  b.box(x + w - inset, y, z + d / 2, 0.1, 0.24, d - inset * 2, col);
  // slim shadow line under the cornice
  b.box(x + w / 2, y - 0.16, z + inset, w - inset * 2, 0.05, 0.07, "#d8c9ae");
  b.box(x + w / 2, y - 0.16, z + d - inset, w - inset * 2, 0.05, 0.07, "#d8c9ae");
  b.box(x + inset, y - 0.16, z + d / 2, 0.07, 0.05, d - inset * 2, "#d8c9ae");
  b.box(x + w - inset, y - 0.16, z + d / 2, 0.07, 0.05, d - inset * 2, "#d8c9ae");
}
interface PanelRoom { kind: RoomKind; x: number; z: number; w: number; d: number }
function featurePanels(b: MeshBuilder, p: Project, rooms: PanelRoom[]) {
  if ((p.details ?? "standard") === "off") return;
  const H = p.roomH;
  // opening centres, to never panel over a door/window
  const opPts: [number, number][] = p.floor
    ? p.floor.openings.map((o) => [o.x, o.z] as [number, number])
    : p.openings.map((o) => {
        const mid = o.offset + o.width / 2;
        return (o.wall === "N" ? [mid, 0] : o.wall === "S" ? [mid, p.roomD]
          : o.wall === "W" ? [0, mid] : [p.roomW, mid]) as [number, number];
      });
  for (const r of rooms) {
    if (r.kind !== "bedroom" && r.kind !== "living") continue;
    const inRoom = (o: Obj) => o.x >= r.x - 0.3 && o.x <= r.x + r.w + 0.3 && o.z >= r.z - 0.3 && o.z <= r.z + r.d + 0.3;
    const anchor = p.objects.find((o) => o.kind === "bed" && inRoom(o))
      ?? p.objects.find((o) => o.kind === "sofa" && inRoom(o))
      ?? p.objects.find((o) => o.kind === "tvunit" && inRoom(o));
    if (!anchor) continue;
    const rot = (anchor.rot * Math.PI) / 180;
    const c = Math.cos(rot), s = Math.sin(rot);
    // back point of the anchor (local -z) and unit direction toward its wall
    const bx = anchor.x - s * (anchor.d / 2), bz = anchor.z - c * (anchor.d / 2);
    const dirX = -s, dirZ = -c;
    const gap = dirZ < -0.5 ? bz - r.z : dirZ > 0.5 ? r.z + r.d - bz
      : dirX < -0.5 ? bx - r.x : r.x + r.w - bx;
    if (gap > 1.35) continue; // anchor not against a wall — no panelling invented
    const alongSpan = Math.abs(dirZ) > 0.5 ? r.w : r.d;
    const width = Math.min(alongSpan - 1.1, anchor.w + 2.4);
    if (width < 3) continue;
    const off = clamp(gap * 0.45, 0.02, 0.1);
    const cx = bx + dirX * off, cz = bz + dirZ * off;
    // skip when a door/window sits in the panel span
    const blocked = opPts.some(([ox, oz]) => {
      const along = Math.abs(dirZ) > 0.5 ? Math.abs(ox - cx) : Math.abs(oz - cz);
      const perp = Math.abs(dirZ) > 0.5 ? Math.abs(oz - cz) : Math.abs(ox - cx);
      return along < width / 2 + 0.3 && perp < 0.9;
    });
    if (blocked) continue;
    const y0 = 0.45, y1 = H - 1.02, ph = y1 - y0, py = (y0 + y1) / 2;
    const at = (lx: number, y: number, lift: number): [number, number, number] =>
      [cx + c * lx - dirX * lift, y, cz - s * lx - dirZ * lift];
    // ivory panel backing + two nested moulding frames + dividers
    b.box(cx, py, cz, width, ph, 0.06, "#eadfc9", rot);
    const frame = (fw: number, fh: number, t: number, col: string) => {
      for (const sgn of [-1, 1]) {
        const [tx, ty, tz] = at(0, py + sgn * fh / 2, 0.045);
        b.box(tx, ty, tz, fw, t, 0.1, col, rot);
        const [vx, vy, vz] = at(sgn * fw / 2, py, 0.045);
        b.box(vx, vy, vz, t, fh, 0.1, col, rot);
      }
    };
    frame(width - 0.24, ph - 0.24, 0.075, "#c9b8a3");
    frame(width - 1.05, ph - 1.05, 0.05, "#b8a284");
    if (width > 6.4) for (const sgn of [-1, 1]) {
      const [vx, vy, vz] = at(sgn * width / 6, py, 0.04);
      b.box(vx, vy, vz, 0.05, ph - 1.05, 0.09, "#c9b8a3", rot);
    }
    // soft LED backlight: above the headboard/sofa back + frame sides
    const glowY = anchor.kind === "tvunit" ? y1 - 0.12 : Math.min(y1 - 0.12, anchor.h + 0.22);
    const [gx, gy, gz] = at(0, glowY, 0.07);
    b.box(gx, gy, gz, Math.min(width - 0.5, anchor.w + 0.9), 0.055, 0.045, LED_STRIP, rot);
    for (const sgn of [-1, 1]) {
      const [vx, vy, vz] = at(sgn * (width / 2 - 0.32), py, 0.06);
      b.box(vx, vy, vz, 0.045, ph - 0.55, 0.04, LED_STRIP, rot);
    }
  }
}

/* ================= room geometry ================= */
function buildRoom(p: Project, dollhouse: boolean, walk: boolean) {
  if (p.floor && p.floor.rooms.length) return buildFloor(p, dollhouse, walk);
  const b = new MeshBuilder();
  const glass = new MeshBuilder();
  const flat = new MeshBuilder();
  const ceiling = new MeshBuilder();
  const W = p.roomW, D = p.roomD, H = p.roomH, t = 0.375;
  // floor slab + skirting
  b.box(W / 2, -0.11, D / 2, W + t * 2, 0.22, D + t * 2, shadeHex(p.floorColor, 0.7));
  b.box(W / 2, 0.015, D / 2, W, 0.03, D, p.floorColor);
  void dollhouse; // walls are full height everywhere — no half walls
  if ((p.details ?? "standard") !== "off") { // cream skirting board 100mm + cornice
    const skirt = "#efe6d4";
    b.box(W / 2, 0.17, 0.04, W, 0.34, 0.08, skirt);
    b.box(0.04, 0.17, D / 2, 0.08, 0.34, D, skirt);
    b.box(W / 2, 0.17, D - 0.04, W, 0.34, 0.08, skirt);
    b.box(W - 0.04, 0.17, D / 2, 0.08, 0.34, D, skirt);
    corniceRect(b, 0, 0, W, D, H, 0.05);
    featurePanels(b, p, [{ kind: p.manualKind ?? "bedroom", x: 0, z: 0, w: W, d: D }]);
  }
  if (walk) {
    // false ceiling: stepped cove + warm LED strip + recessed spots
    ceiling.quad([-t, H, D + t], [W + t, H, D + t], [W + t, H, -t], [-t, H, -t], [0.96, 0.93, 0.88]);
    if ((p.details ?? "standard") !== "off") coveCeiling(ceiling, 0, 0, W, D, H);
  }
  const wallBox = (wall: Wall, u0: number, u1: number, y0: number, y1: number, hex: string, thick = t, inset = 0) => {
    if (u1 - u0 < 0.01 || y1 - y0 < 0.01) return;
    const um = (u0 + u1) / 2, ym = (y0 + y1) / 2, len = u1 - u0, hh = y1 - y0;
    if (wall === "N") b.box(um, ym, -thick / 2 + inset, len, hh, thick, hex);
    else if (wall === "S") b.box(um, ym, D + thick / 2 - inset, len, hh, thick, hex);
    else if (wall === "W") b.box(-thick / 2 + inset, ym, um, thick, hh, len, hex);
    else b.box(W + thick / 2 - inset, ym, um, thick, hh, len, hex);
  };
  const walls: { wall: Wall; len: number }[] = [
    { wall: "N", len: W }, { wall: "S", len: W }, { wall: "W", len: D }, { wall: "E", len: D },
  ];
  for (const { wall, len } of walls) {
    const cap = H; // full height on every wall
    const ops = p.openings.filter((o) => o.wall === wall).sort((a, c) => a.offset - c.offset);
    let cursor = 0;
    for (const op of ops) {
      const o0 = clamp(op.offset, 0, len), o1 = clamp(op.offset + op.width, 0, len);
      wallBox(wall, cursor, o0, 0, cap, p.wallColor);
      // below sill + above lintel
      wallBox(wall, o0, o1, 0, Math.min(op.sill, cap), p.wallColor);
      wallBox(wall, o0, o1, Math.min(op.sill + op.height, cap), cap, p.wallColor);
      cursor = Math.max(cursor, o1);
      if (cap < op.sill + 0.2) continue;
      const top = Math.min(op.sill + op.height, cap);
      if (op.type === "door") {
        // frame + slab (slightly inside) + handle
        wallBox(wall, o0, o0 + 0.12, 0, top, "#8a6a4a", t + 0.06);
        wallBox(wall, o1 - 0.12, o1, 0, top, "#8a6a4a", t + 0.06);
        wallBox(wall, o0, o1, top - 0.12, top, "#8a6a4a", t + 0.06);
        wallBox(wall, o0 + 0.1, o1 - 0.1, 0.02, top - 0.1, "#e9dfcd", 0.14, wall === "N" || wall === "W" ? 0.1 : -0.1 + t - 0.14);
        // raised door panels (upper + lower) on the room face
        const panelInset = wall === "N" || wall === "W" ? 0.16 : 0.26;
        wallBox(wall, o0 + 0.42, o1 - 0.42, top * 0.52, top - 0.55, "#ded0b8", 0.2, panelInset);
        wallBox(wall, o0 + 0.42, o1 - 0.42, 0.55, top * 0.4, "#ded0b8", 0.2, panelInset);
        const hu = o1 - 0.45;
        if (wall === "N") b.box(hu, 3.2, 0.16, 0.34, 0.07, 0.07, "#b08d57");
        if (wall === "S") b.box(hu, 3.2, D - 0.16, 0.34, 0.07, 0.07, "#b08d57");
        if (wall === "W") b.box(0.16, 3.2, hu, 0.07, 0.07, 0.34, "#b08d57");
        if (wall === "E") b.box(W - 0.16, 3.2, hu, 0.07, 0.07, 0.34, "#b08d57");
      } else {
        const fr = "#f2ede2";
        wallBox(wall, o0, o0 + 0.14, op.sill, top, fr, t + 0.04);
        wallBox(wall, o1 - 0.14, o1, op.sill, top, fr, t + 0.04);
        wallBox(wall, o0, o1, op.sill, op.sill + 0.14, fr, t + 0.04);
        wallBox(wall, o0, o1, top - 0.14, top, fr, t + 0.04);
        wallBox(wall, (o0 + o1) / 2 - 0.05, (o0 + o1) / 2 + 0.05, op.sill, top, fr, 0.1, wall === "N" || wall === "W" ? 0.14 : t - 0.24);
        // horizontal transom mullion + inside sill ledge
        const midY = op.sill + (top - op.sill) * 0.62;
        wallBox(wall, o0, o1, midY - 0.045, midY + 0.045, fr, 0.1, wall === "N" || wall === "W" ? 0.14 : t - 0.24);
        wallBox(wall, o0 - 0.06, o1 + 0.06, op.sill - 0.07, op.sill, "#e6ddcb", t + 0.22);
        // glass quad
        const g: [number, number, number] = [0.62, 0.82, 0.92];
        const y0 = op.sill + 0.1, y1 = top - 0.1;
        if (wall === "N") glass.quad([o0 + 0.1, y0, -t / 2], [o1 - 0.1, y0, -t / 2], [o1 - 0.1, y1, -t / 2], [o0 + 0.1, y1, -t / 2], g);
        if (wall === "S") glass.quad([o1 - 0.1, y0, D + t / 2], [o0 + 0.1, y0, D + t / 2], [o0 + 0.1, y1, D + t / 2], [o1 - 0.1, y1, D + t / 2], g);
        if (wall === "W") glass.quad([-t / 2, y0, o1 - 0.1], [-t / 2, y0, o0 + 0.1], [-t / 2, y1, o0 + 0.1], [-t / 2, y1, o1 - 0.1], g);
        if (wall === "E") glass.quad([W + t / 2, y0, o0 + 0.1], [W + t / 2, y0, o1 - 0.1], [W + t / 2, y1, o1 - 0.1], [W + t / 2, y1, o0 + 0.1], g);
      }
    }
    wallBox(wall, cursor, len, 0, cap, p.wallColor);
    // paint/panel design band at its real height (trim line on top)
    const wd = p.wallDesign;
    if (wd && (wd.topFt < H - 0.05 || wd.bottomFt > 0.02)) {
      const bandTop = Math.min(wd.topFt, cap), bandBot = Math.min(wd.bottomFt, bandTop);
      const pieces: [number, number][] = [];
      let cur = 0;
      for (const op of ops) {
        const o0 = clamp(op.offset, 0, len), o1 = clamp(op.offset + op.width, 0, len);
        if (o0 > cur) pieces.push([cur, o0]);
        cur = Math.max(cur, o1);
      }
      if (cur < len) pieces.push([cur, len]);
      for (const [a0, a1] of pieces) {
        wallBox(wall, a0, a1, bandBot, bandTop, shadeHex(p.wallColor, 0.76), 0.06, 0.06);
        wallBox(wall, a0, a1, bandTop - 0.07, bandTop, shadeHex(p.wallColor, 0.58), 0.09, 0.075);
      }
    }
  }
  // floor plank / tile lines
  const lines: number[] = [];
  const lc: [number, number, number] = [0, 0, 0];
  const pushLine = (a: number[], c: number[], col: [number, number, number]) => {
    lines.push(a[0]!, a[1]!, a[2]!, 0, 1, 0, col[0], col[1], col[2], c[0]!, c[1]!, c[2]!, 0, 1, 0, col[0], col[1], col[2]);
  };
  void lc;
  const lineCol: [number, number, number] = [0.32, 0.24, 0.16];
  for (let x = 0.5; x < W; x += 0.5) pushLine([x, 0.035, 0], [x, 0.035, D], lineCol);
  // outside ground grid
  const gc: [number, number, number] = [0.13, 0.2, 0.26];
  for (let x = -14; x <= W + 14; x += 2) pushLine([x, -0.22, -14], [x, -0.22, D + 14], gc);
  for (let z = -14; z <= D + 14; z += 2) pushLine([-14, -0.22, z], [W + 14, -0.22, z], gc);
  return { main: b.build(), glass: glass.build(), flat: flat.build(), ceiling: ceiling.build(), lines: new Float32Array(lines) };
}

/* ================= multi-room floor geometry =================
   Walls are derived from the room rectangles + overall perimeter, merged
   where collinear, then doors/windows/open passages are cut into the
   nearest wall. Editing a room rectangle therefore rebuilds its walls. */
const ROOM_FLOOR: Record<RoomKind, string> = {
  bedroom: "#e7dfd0", living: "#e7dfd0", dining: "#e2d5bd", kitchen: "#ddd6c8",
  toilet: "#cfd8d4", bath: "#cfd8d4", parking: "#7d838a", stairs: "#b0a696",
  passage: "#e7dfd0", balcony: "#d8dcc8", pooja: "#e0cda6", store: "#ddd2bc", other: "#e2d5bd",
};
interface Seg {
  horiz: boolean; fixed: number; a0: number; a1: number;
  // general segment endpoints (feet). Orthogonal walls: a0/a1 are the
  // along-axis coordinates. Angled walls: a0=0, a1=length.
  x1: number; z1: number; x2: number; z2: number;
  angled?: boolean;
  exterior?: boolean;
}
function segFromEndpoints(x1: number, z1: number, x2: number, z2: number, exterior = false): Seg {
  const dx = x2 - x1, dz = z2 - z1;
  const len = Math.hypot(dx, dz);
  const angled = len > 0.01 && Math.min(Math.abs(dx), Math.abs(dz)) / len >= 0.14;
  const horiz = Math.abs(dx) >= Math.abs(dz);
  if (angled) {
    return { horiz, fixed: 0, a0: 0, a1: len, x1, z1, x2, z2, angled: true, exterior };
  }
  if (horiz) {
    const fixed = (z1 + z2) / 2;
    return { horiz, fixed, a0: Math.min(x1, x2), a1: Math.max(x1, x2), x1: Math.min(x1, x2), z1: fixed, x2: Math.max(x1, x2), z2: fixed, exterior };
  }
  const fixed = (x1 + x2) / 2;
  return { horiz, fixed, a0: Math.min(z1, z2), a1: Math.max(z1, z2), x1: fixed, z1: Math.min(z1, z2), x2: fixed, z2: Math.max(z1, z2), exterior };
}
function segLength(s: Seg): number {
  return Math.hypot(s.x2 - s.x1, s.z2 - s.z1);
}
function segDir(s: Seg): [number, number] {
  const len = segLength(s) || 1;
  return [(s.x2 - s.x1) / len, (s.z2 - s.z1) / len];
}
/** Point at along-coordinate `a` (same units as Seg.a0/a1). */
function segPoint(s: Seg, a: number): [number, number] {
  if (s.angled) {
    const [dx, dz] = segDir(s);
    return [s.x1 + dx * a, s.z1 + dz * a];
  }
  return s.horiz ? [a, s.fixed] : [s.fixed, a];
}
export function floorBoundary(floor: FloorPlan): Pt2[] {
  if (floor.boundary && floor.boundary.length >= 3) return floor.boundary;
  const W = floor.overallW, D = floor.overallD;
  return [{ x: 0, z: 0 }, { x: W, z: 0 }, { x: W, z: D }, { x: 0, z: D }];
}
export function boundaryIsRectangular(floor: FloorPlan): boolean {
  const b = floorBoundary(floor);
  return Math.abs(polygonArea(b)) >= floor.overallW * floor.overallD * 0.985;
}
/** Clip a segment to the inside of the boundary polygon. Returns the
    inside sub-segments (a wall must never stick out of the outline). */
function clipSegToBoundary(s: Seg, boundary: Pt2[]): Seg[] {
  const ts = [0, 1];
  const dx = s.x2 - s.x1, dz = s.z2 - s.z1;
  for (let i = 0; i < boundary.length; i++) {
    const a = boundary[i]!, b = boundary[(i + 1) % boundary.length]!;
    const ex = b.x - a.x, ez = b.z - a.z;
    const denom = dx * ez - dz * ex;
    if (Math.abs(denom) < 1e-9) continue;
    const t = ((a.x - s.x1) * ez - (a.z - s.z1) * ex) / denom;
    const u = ((a.x - s.x1) * dz - (a.z - s.z1) * dx) / denom;
    if (t > 0.001 && t < 0.999 && u >= -0.001 && u <= 1.001) ts.push(t);
  }
  ts.sort((p, q) => p - q);
  const out: Seg[] = [];
  for (let i = 0; i < ts.length - 1; i++) {
    const t0 = ts[i]!, t1 = ts[i + 1]!;
    if (t1 - t0 < 0.01) continue;
    const mid = { x: s.x1 + dx * ((t0 + t1) / 2), z: s.z1 + dz * ((t0 + t1) / 2) };
    // on the boundary itself counts as inside (exterior wall)
    const onEdge = boundary.some((a, j) => {
      const b = boundary[(j + 1) % boundary.length]!;
      const ex = b.x - a.x, ez = b.z - a.z;
      const len2 = ex * ex + ez * ez || 1;
      const tt = clamp(((mid.x - a.x) * ex + (mid.z - a.z) * ez) / len2, 0, 1);
      return Math.hypot(mid.x - (a.x + tt * ex), mid.z - (a.z + tt * ez)) < 0.08;
    });
    if (!onEdge && !pointInPolygon(mid, boundary)) continue;
    out.push(segFromEndpoints(
      s.x1 + dx * t0, s.z1 + dz * t0, s.x1 + dx * t1, s.z1 + dz * t1, s.exterior,
    ));
  }
  return out.filter((x) => segLength(x) > 0.25);
}
function deriveWalls(floor: FloorPlan): Seg[] {
  const W = floor.overallW, D = floor.overallD;
  let base: Seg[] = [];
  if (floor.wallSegs && floor.wallSegs.length >= 4) {
    base = floor.wallSegs
      .filter((s) => s.a1 - s.a0 > 0.3)
      .map((s) => s.horiz
        ? segFromEndpoints(s.a0, s.fixed, s.a1, s.fixed)
        : segFromEndpoints(s.fixed, s.a0, s.fixed, s.a1));
  } else {
    const raw: Seg[] = [];
    raw.push(segFromEndpoints(0, 0, W, 0, true), segFromEndpoints(0, D, W, D, true));
    raw.push(segFromEndpoints(0, 0, 0, D, true), segFromEndpoints(W, 0, W, D, true));
    for (const r of floor.rooms) {
      const poly = r.polygon && r.polygon.length >= 3 ? r.polygon : null;
      if (poly) {
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
          raw.push(segFromEndpoints(a.x, a.z, b.x, b.z));
        }
      } else {
        raw.push(segFromEndpoints(r.x, r.z, r.x + r.w, r.z));
        raw.push(segFromEndpoints(r.x, r.z + r.d, r.x + r.w, r.z + r.d));
        raw.push(segFromEndpoints(r.x, r.z, r.x, r.z + r.d));
        raw.push(segFromEndpoints(r.x + r.w, r.z, r.x + r.w, r.z + r.d));
      }
    }
    // Group near-collinear orthogonal lines (a shared wall appears as
    // two room edges one wall-thickness apart) into one shared wall.
    const ortho = raw.filter((s) => !s.angled);
    const groups = new Map<string, Seg[]>();
    for (const s of ortho) {
      let key: string | null = null;
      for (const k of groups.keys()) {
        const [h, f] = k.split("|");
        if ((h === "h") === s.horiz && Math.abs(parseFloat(f!) - s.fixed) < 1.0) { key = k; break; }
      }
      if (!key) key = `${s.horiz ? "h" : "v"}|${s.fixed.toFixed(2)}`;
      const arr = groups.get(key) ?? [];
      arr.push(s); groups.set(key, arr);
    }
    for (const arr of groups.values()) {
      const perim = arr.find((s) => s.fixed === 0 || s.fixed === (s.horiz ? D : W));
      const fixed = perim ? perim.fixed : arr.reduce((sum, s) => sum + s.fixed, 0) / arr.length;
      const ivs = arr.map((s) => [s.a0, s.a1] as [number, number]).sort((a, b) => a[0] - b[0]);
      let cur: [number, number] | null = null;
      for (const iv of ivs) {
        if (!cur) cur = [...iv];
        else if (iv[0] <= cur[1] + 0.35) cur[1] = Math.max(cur[1], iv[1]);
        else {
          base.push(arr[0]!.horiz
            ? segFromEndpoints(cur[0], fixed, cur[1], fixed)
            : segFromEndpoints(fixed, cur[0], fixed, cur[1]));
          cur = [...iv];
        }
      }
      if (cur) {
        base.push(arr[0]!.horiz
          ? segFromEndpoints(cur[0], fixed, cur[1], fixed)
          : segFromEndpoints(fixed, cur[0], fixed, cur[1]));
      }
    }
    base.push(...raw.filter((s) => s.angled));
  }
  // angled interior walls read from the plan
  for (const wl of floor.wallLines ?? []) {
    base.push(segFromEndpoints(wl.x1, wl.z1, wl.x2, wl.z2));
  }
  const boundary = floorBoundary(floor);
  if (!boundaryIsRectangular(floor)) {
    // Exact outline: boundary edges are the exterior walls (angled
    // edges stay angled). Bounding-rectangle perimeter walls are
    // dropped; interior walls are clipped to the outline.
    const onBboxEdge = (s: Seg) => !s.angled && (
      (s.horiz && (s.fixed < 0.45 || s.fixed > D - 0.45))
      || (!s.horiz && (s.fixed < 0.45 || s.fixed > W - 0.45)));
    const kept: Seg[] = [];
    for (const s of base) {
      if (onBboxEdge(s)) continue;
      kept.push(...clipSegToBoundary(s, boundary));
    }
    for (let i = 0; i < boundary.length; i++) {
      const a = boundary[i]!, b = boundary[(i + 1) % boundary.length]!;
      if (Math.hypot(b.x - a.x, b.z - a.z) > 0.25) {
        kept.push(segFromEndpoints(a.x, a.z, b.x, b.z, true));
      }
    }
    base = kept;
  }
  // One shared wall = one segment: merge collinear overlaps so no
  // double walls / z-fighting reach the renderer or the export.
  const ortho = base.filter((s) => !s.angled)
    .sort((p, q) => Number(p.horiz) - Number(q.horiz) || p.fixed - q.fixed || p.a0 - q.a0);
  const merged: Seg[] = [];
  for (const seg of ortho) {
    const last = merged[merged.length - 1];
    if (last && last.horiz === seg.horiz && Math.abs(last.fixed - seg.fixed) < 0.08 && seg.a0 <= last.a1 + 0.05) {
      const a1 = Math.max(last.a1, seg.a1);
      const ext = last.exterior || seg.exterior;
      merged[merged.length - 1] = last.horiz
        ? segFromEndpoints(last.a0, last.fixed, a1, last.fixed, ext)
        : segFromEndpoints(last.fixed, last.a0, last.fixed, a1, ext);
    } else merged.push(seg);
  }
  const angled = base.filter((s) => s.angled && segLength(s) > 0.3);
  return [...merged.filter((s) => s.a1 - s.a0 > 0.3), ...angled];
}


/* ===== window sill/head defaults by room type (mm -> ft) =====
   Living/bedroom sill 900 head 2100; toilet ventilator sill 1800 head
   2250; kitchen sill 1050 (above the 860 counter) head 2100. Stored on
   the opening so the editor, export and project.json all carry them. */
export function windowDefaultsFor(kind: RoomKind | null): { sill: number; head: number } {
  if (kind === "toilet" || kind === "bath") return { sill: 1800 / 304.8, head: 2250 / 304.8 };
  if (kind === "kitchen") return { sill: 1050 / 304.8, head: 2100 / 304.8 };
  return { sill: 900 / 304.8, head: 2100 / 304.8 };
}
function openingRoomKind(floor: FloorPlan, op: FloorOpening): RoomKind | null {
  // rooms touching this opening's wall span; toilet/kitchen win because
  // their sill rule is the restrictive one
  const horiz = Math.abs(((op.angleDeg % 180) + 180) % 180) < 45;
  const kinds: RoomKind[] = [];
  for (const r of floor.rooms) {
    if (r.isVoid) continue;
    const near = horiz
      ? (Math.abs(op.z - r.z) < 1.2 || Math.abs(op.z - (r.z + r.d)) < 1.2) && op.x > r.x - 0.6 && op.x < r.x + r.w + 0.6
      : (Math.abs(op.x - r.x) < 1.2 || Math.abs(op.x - (r.x + r.w)) < 1.2) && op.z > r.z - 0.6 && op.z < r.z + r.d + 0.6;
    if (near) kinds.push(r.kind);
  }
  if (kinds.includes("toilet") || kinds.includes("bath")) return "toilet";
  if (kinds.includes("kitchen")) return "kitchen";
  return kinds[0] ?? roomAt(floor, op.x, op.z)?.kind ?? null;
}
export function effectiveSillHead(floor: FloorPlan, op: FloorOpening, ceilingFt: number): { sill: number; head: number } {
  const def = windowDefaultsFor(openingRoomKind(floor, op));
  let sill = op.sill ?? def.sill;
  let head = op.head ?? def.head;
  sill = clamp(sill, 0, Math.max(0, ceilingFt - 300 / 304.8));
  head = clamp(head, sill + 300 / 304.8, Math.max(sill + 300 / 304.8, ceilingFt));
  return { sill, head };
}
/** Materialise sill/head on every window that lacks them (generation,
    load migration of pre-v8 projects). Explicit user values are kept. */
function materialiseWindowHeights(floor: FloorPlan, ceilingFt = 10): FloorPlan {
  for (const op of floor.openings) {
    if (op.type !== "window") continue;
    const { sill, head } = effectiveSillHead(floor, op, ceilingFt);
    op.sill = sill; op.head = head;
  }
  return floor;
}

/* ===== wall collision rects =====
   Solid wall pieces exactly as rendered: segment centreline + rendered
   thickness, door/open gaps subtracted, window spans solid. Plus a
   hard overall-boundary frame so furniture can never leave the floor
   (even through the entrance door). */
interface SegOpening { op: FloorOpening; o0: number; o1: number }
function assignOpeningsToSegs(floor: FloorPlan, segs: Seg[]): Map<Seg, SegOpening[]> {
  const segOps = new Map<Seg, { op: FloorOpening; center: number }[]>();
  for (const op of floor.openings) {
    let best: Seg | null = null; let bestDist = Infinity; let bestCenter = 0;
    for (const sg of segs) {
      const [dx, dz] = segDir(sg);
      const len = segLength(sg);
      const t = clamp((op.x - sg.x1) * dx + (op.z - sg.z1) * dz, 0, len);
      const px = sg.x1 + dx * t, pz = sg.z1 + dz * t;
      const dist = Math.hypot(op.x - px, op.z - pz);
      const segAngle = Math.atan2(dz, dx);
      const opAngle = (op.angleDeg * Math.PI) / 180;
      let angleDiff = Math.abs(segAngle - opAngle) % Math.PI;
      if (angleDiff > Math.PI / 2) angleDiff = Math.PI - angleDiff;
      const score = dist + angleDiff * 1.2;
      if (score < bestDist) {
        bestDist = score; best = sg;
        bestCenter = sg.angled ? t : sg.horiz ? px : pz;
      }
    }
    if (best) {
      const arr = segOps.get(best) ?? [];
      arr.push({ op, center: bestCenter });
      segOps.set(best, arr);
    }
  }
  const out = new Map<Seg, SegOpening[]>();
  for (const [sg, arr] of segOps) {
    out.set(sg, arr
      .map(({ op, center }) => {
        const wdt = Math.min(op.width, Math.max(0.6, sg.a1 - sg.a0 - 0.2));
        const c = clamp(center, sg.a0 + wdt / 2, sg.a1 - wdt / 2);
        return { op, o0: c - wdt / 2, o1: c + wdt / 2 };
      })
      .filter((x) => x.o1 - x.o0 > 0.3)
      .sort((a, c) => a.o0 - c.o0));
  }
  return out;
}
function segThickness(floor: FloorPlan, sg: Seg): number {
  const exterior = sg.exterior || (!sg.angled && (sg.horiz
    ? (sg.fixed < 0.45 || sg.fixed > floor.overallD - 0.45)
    : (sg.fixed < 0.45 || sg.fixed > floor.overallW - 0.45)));
  return exterior ? 0.6 : 0.42;
}
function buildWallRects(p: Project): WallRect[] {
  const rects: WallRect[] = [];
  const W = p.roomW, D = p.roomD;
  // hard boundary frame (outside the clear area)
  rects.push(
    { x0: -2, z0: -2, x1: W + 2, z1: 0, label: "North wall" },
    { x0: -2, z0: D, x1: W + 2, z1: D + 2, label: "South wall" },
    { x0: -2, z0: 0, x1: 0, z1: D, label: "West wall" },
    { x0: W, z0: 0, x1: W + 2, z1: D, label: "East wall" },
  );
  if (!p.floor || !p.floor.rooms.length) return rects;
  const floor = p.floor;
  const segs = deriveWalls(floor);
  const segOps = assignOpeningsToSegs(floor, segs);
  for (const sg of segs) {
    const thick = segThickness(floor, sg);
    const half = thick / 2;
    // subtract door/open gaps only; windows stay solid
    const gaps = (segOps.get(sg) ?? [])
      .filter((x) => x.op.type !== "window")
      .map((x) => [x.o0, x.o1] as [number, number])
      .sort((a, b) => a[0] - b[0]);
    const pieces: [number, number][] = [];
    let cursor = sg.a0;
    for (const [g0, g1] of gaps) {
      if (g0 > cursor) pieces.push([cursor, Math.min(g0, sg.a1)]);
      cursor = Math.max(cursor, g1);
    }
    if (cursor < sg.a1) pieces.push([cursor, sg.a1]);
    for (const [a0, a1] of pieces) {
      if (a1 - a0 < 0.02) continue;
      if (sg.angled) {
        const [dx, dz] = segDir(sg);
        const nx = -dz * half, nz = dx * half;
        const [px0, pz0] = segPoint(sg, a0);
        const [px1, pz1] = segPoint(sg, a1);
        const pts = [
          { x: px0 + nx, z: pz0 + nz }, { x: px1 + nx, z: pz1 + nz },
          { x: px1 - nx, z: pz1 - nz }, { x: px0 - nx, z: pz0 - nz },
        ];
        rects.push({
          x0: Math.min(...pts.map((q) => q.x)), x1: Math.max(...pts.map((q) => q.x)),
          z0: Math.min(...pts.map((q) => q.z)), z1: Math.max(...pts.map((q) => q.z)),
          pts,
        });
      } else if (sg.horiz) rects.push({ x0: a0, z0: sg.fixed - half, x1: a1, z1: sg.fixed + half });
      else rects.push({ x0: sg.fixed - half, z0: a0, x1: sg.fixed + half, z1: a1 });
    }
  }
  // Area inside the bounding box but OUTSIDE the plan outline (the
  // notch of an L-shape, a cut corner) is solid for furniture.
  if (!boundaryIsRectangular(floor)) {
    const boundary = floorBoundary(floor);
    const zLevels = [...new Set([0, D, ...boundary.map((q) => clamp(q.z, 0, D))])].sort((a, b) => a - b);
    for (let i = 0; i < zLevels.length - 1; i++) {
      const z0 = zLevels[i]!, z1 = zLevels[i + 1]!;
      if (z1 - z0 < 0.05) continue;
      const zm = (z0 + z1) / 2;
      const crossings: number[] = [];
      for (let j = 0; j < boundary.length; j++) {
        const a = boundary[j]!, b = boundary[(j + 1) % boundary.length]!;
        if ((a.z > zm) !== (b.z > zm)) {
          crossings.push(a.x + ((zm - a.z) / (b.z - a.z)) * (b.x - a.x));
        }
      }
      crossings.sort((a, b) => a - b);
      let cursor = 0;
      for (let k = 0; k + 1 < crossings.length; k += 2) {
        const in0 = clamp(crossings[k]!, 0, W), in1 = clamp(crossings[k + 1]!, 0, W);
        if (in0 > cursor + 0.05) rects.push({ x0: cursor, z0, x1: in0, z1, label: "Outside plan outline" });
        cursor = Math.max(cursor, in1);
      }
      if (cursor < W - 0.05) rects.push({ x0: cursor, z0, x1: W, z1, label: "Outside plan outline" });
    }
  }
  return rects;
}
/** Resolve an object's centre against the project's walls. With `from`
    the move is swept (drag / typed jump: stops at the wall, slides);
    without, it is pushed out (rotate / resize / placement / repair). */
function resolveObject(p: Project, o: Obj, from?: { x: number; z: number }): Obj {
  const walls = buildWallRects(p);
  const res = from
    ? sweepMove(o, from, { x: o.x, z: o.z }, walls)
    : pushOut(o, walls);
  return { ...o, x: res.x, z: res.z };
}
function resolveAllObjects(p: Project): Project {
  const walls = buildWallRects(p);
  return {
    ...p,
    objects: p.objects.map((o) => {
      const res = pushOut(o, walls);
      return { ...o, x: res.x, z: res.z };
    }),
  };
}
/** Detail-density filter: off hides all auto details, minimal = tier 1,
    standard = tiers 1-2, full = everything. Objects stay in the project
    (individually removable); hidden tiers are not rendered/exported. */
function detailVisible(p: Project, o: Obj): boolean {
  if (!o.detail) return true;
  const d = p.details ?? "standard";
  if (d === "off") return false;
  const max = d === "minimal" ? 1 : d === "standard" ? 2 : 3;
  return (o.detailLevel ?? 2) <= max;
}

/* ===== room detailing: how an actual room is dressed =====
   Small details placed only where they belong: bedside lamp ON the side
   table beside the bed, curtains on windows (rod 150mm above head),
   rug flat under bed front, fan/light at ceiling, cushions on bed/sofa,
   art above headboard, chimney over hob counter, mirror over basin.
   Every detail is a normal Obj (editable / removable / recolorable),
   wall-collision resolved, kept out of door swings and walkways.
   Tiers: 1 minimal (lamps, curtains, ceiling, rug), 2 standard
   (+ cushions, throw, art, coffee table/decor, pendant, chimney,
   mirror, towel, split AC, plant), 3 full (+ floor lamp, shelf,
   extra decor). Warm neutral palette throughout.
   Main furniture is never invented for empty plan rooms — details dress
   what exists; manual rooms get the set for their chosen room type. */
interface DetailRoom { kind: RoomKind; name: string; x: number; z: number; w: number; d: number; cells?: { x: number; z: number; w: number; d: number }[] }
function generateDetails(p: Project): Obj[] {
  const H = p.roomH;
  const walls = buildWallRects(p);
  const main = p.objects.filter((o) => !o.detail);
  const out: Obj[] = [];
  const swings: Rect[] = p.floor
    ? p.floor.openings.map(doorSwingRect).filter((r): r is Rect => r !== null)
    : p.openings.filter((o) => o.type === "door").map((o) => {
        const u0 = o.offset, u1 = o.offset + o.width;
        if (o.wall === "N") return { x0: u0, z0: 0, x1: u1, z1: o.width };
        if (o.wall === "S") return { x0: u0, z0: p.roomD - o.width, x1: u1, z1: p.roomD };
        if (o.wall === "W") return { x0: 0, z0: u0, x1: o.width, z1: u1 };
        return { x0: p.roomW - o.width, z0: u0, x1: p.roomW, z1: u1 };
      });
  const rooms: DetailRoom[] = p.floor && p.floor.rooms.length
    ? p.floor.rooms.filter((r) => !r.isVoid).map((r) => ({ kind: r.kind, name: r.name, x: r.x, z: r.z, w: r.w, d: r.d, cells: r.cells }))
    : [{ kind: p.manualKind ?? "bedroom", name: p.name, x: 0, z: 0, w: p.roomW, d: p.roomD }];
  const inRoom = (r: DetailRoom, x: number, z: number) =>
    (r.cells?.some((c) => x >= c.x - 0.3 && x <= c.x + c.w + 0.3 && z >= c.z - 0.3 && z <= c.z + c.d + 0.3))
    || (x >= r.x - 0.3 && x <= r.x + r.w + 0.3 && z >= r.z - 0.3 && z <= r.z + r.d + 0.3);
  const objsIn = (r: DetailRoom, kinds: string[]) =>
    main.filter((o) => kinds.includes(o.kind) && inRoom(r, o.x, o.z));
  // local frame of an object: back/head at local -z, front +z
  const local = (o: Obj, lx: number, lz: number): [number, number] => {
    const r = (o.rot * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
    return [o.x + c * lx + s * lz, o.z - s * lx + c * lz];
  };
  const mk = (kind: FurnitureKind, name: string, x: number, z: number, rot: number,
    level: 1 | 2 | 3, opts: { w?: number; d?: number; h?: number; y?: number; color?: string } = {}): Obj => {
    const f = FURNITURE.find((x2) => x2.kind === kind)!;
    return {
      id: uid(), kind, name, x, z, rot,
      w: opts.w ?? f.w, d: opts.d ?? f.d, h: opts.h ?? f.h,
      color: opts.color ?? f.color, y: opts.y ?? 0, detail: true, detailLevel: level,
    };
  };
  /** Wall-resolve + placement checks. Returns false when the spot is
      blocked (door swing / furniture overlap / pushed too far). */
  const place = (o: Obj, opts: { maxMove?: number; ignoreFurniture?: boolean } = {}): boolean => {
    const res = pushOut(o, walls);
    if (maxPenetration({ ...o, x: res.x, z: res.z }, walls) > 2 / 304.8) return false;
    if (Math.hypot(res.x - o.x, res.z - o.z) > (opts.maxMove ?? 1.4)) return false;
    o.x = res.x; o.z = res.z;
    const floorLevel = (o.y ?? 0) < 0.5 && o.kind !== "rug";
    if (floorLevel && swings.some((sr) => rectsOverlap(objRect(o), sr, -0.05))) return false;
    if (floorLevel && !opts.ignoreFurniture) {
      const clash = [...main, ...out].some((q) => q.kind !== "rug" && (q.y ?? 0) < 0.5
        && rectsOverlap(objRect(o), objRect(q), -0.06));
      if (clash) return false;
    }
    out.push(o);
    return true;
  };
  const plantInCorner = (r: DetailRoom, level: 1 | 2 | 3) => {
    for (const [cx, cz] of [[r.x + 0.95, r.z + 0.95], [r.x + r.w - 0.95, r.z + 0.95],
      [r.x + 0.95, r.z + r.d - 0.95], [r.x + r.w - 0.95, r.z + r.d - 0.95]] as const) {
      if (place(mk("plant", "Plant", cx, cz, 0, level), { maxMove: 0.5 })) return;
    }
  };

  /* curtains on every bedroom/living/dining window */
  const curtainFor = (x: number, z: number, rot: number, width: number, head: number) => {
    const h = Math.min(H - 0.15, head + 150 / 304.8); // rod 150mm above head
    place(mk("curtain", "Curtains", x, z, rot, 1, { w: width + 1.5, d: 1.0, h }),
      { maxMove: 0.85, ignoreFurniture: true });
  };
  if (p.floor) {
    for (const op of p.floor.openings) {
      if (op.type !== "window") continue;
      const room = rooms.find((r) => ["bedroom", "living", "dining", "pooja", "other"].includes(r.kind)
        && inRoom(r, op.x, op.z));
      if (!room) continue;
      const horiz = Math.abs(((op.angleDeg % 180) + 180) % 180) < 45;
      // step into the room side of the wall, never outside
      const n: [number, number] = horiz ? [0, 1] : [1, 0];
      const candA: [number, number] = [op.x + n[0] * 0.62, op.z + n[1] * 0.62];
      const candB: [number, number] = [op.x - n[0] * 0.62, op.z - n[1] * 0.62];
      const inside = inRoom(room, candA[0], candA[1]) ? candA : candB;
      const { head } = effectiveSillHead(p.floor, op, H);
      curtainFor(inside[0], inside[1], horiz ? 0 : 90, op.width, head);
    }
  } else if (["bedroom", "living", "dining", "other"].includes(rooms[0]!.kind)) {
    for (const op of p.openings) {
      if (op.type !== "window") continue;
      const mid = op.offset + op.width / 2, head = op.sill + op.height;
      if (op.wall === "N") curtainFor(mid, 0.5, 0, op.width, head);
      else if (op.wall === "S") curtainFor(mid, p.roomD - 0.5, 0, op.width, head);
      else if (op.wall === "W") curtainFor(0.5, mid, 90, op.width, head);
      else curtainFor(p.roomW - 0.5, mid, 90, op.width, head);
    }
  }

  for (const r of rooms) {
    if (r.kind === "parking" || r.kind === "stairs" || r.kind === "balcony") {
      if (r.kind === "balcony") plantInCorner(r, 3);
      continue;
    }
    const cx = r.x + r.w / 2, cz = r.z + r.d / 2;
    /* ceiling: fan in bedroom/living, pendant over dining table, else light */
    const diningTable = objsIn(r, ["dining"])[0];
    if (r.kind === "dining" && diningTable) {
      place(mk("pendant", "Pendant light", diningTable.x, diningTable.z, 0, 2,
        { w: 1.8, d: 1.8, h: 3.1, y: Math.max(4.5, H - 3.1) }), { maxMove: 0.3 });
    } else if ((r.kind === "bedroom" || r.kind === "living") && Math.min(r.w, r.d) >= 6.5) {
      place(mk("fan", "Ceiling fan", cx, cz, 0, 1, { y: H - 0.95 }), { maxMove: 0.6 });
    } else if (r.kind !== "passage" || Math.min(r.w, r.d) >= 4) {
      place(mk("ceilinglight", "Ceiling light", cx, cz, 0, 1, { y: H - 0.5 }), { maxMove: 0.6 });
    }

    /* split AC high on a side wall (Standard+): never over a
       door/window, never behind a tall wardrobe, editable/removable */
    if ((r.kind === "bedroom" || r.kind === "living") && H >= 8.5 && Math.min(r.w, r.d) >= 7) {
      const opPts: [number, number][] = p.floor
        ? p.floor.openings.map((o) => [o.x, o.z] as [number, number])
        : p.openings.map((o) => {
            const mid = o.offset + o.width / 2;
            return (o.wall === "N" ? [mid, 0] : o.wall === "S" ? [mid, p.roomD]
              : o.wall === "W" ? [0, mid] : [p.roomW, mid]) as [number, number];
          });
      const anchor = objsIn(r, ["bed", "sofa"])[0];
      const anchorBack = anchor ? backWallForRot(anchor.rot) : "";
      const wallsTry: { wall: string; x: number; z: number; rot: number }[] = [
        { wall: "N", x: cx, z: r.z + 0.58, rot: 0 },
        { wall: "S", x: cx, z: r.z + r.d - 0.58, rot: 180 },
        { wall: "W", x: r.x + 0.58, z: cz, rot: 90 },
        { wall: "E", x: r.x + r.w - 0.58, z: cz, rot: 270 },
      ].sort((a, b2) => (a.wall === anchorBack ? 1 : 0) - (b2.wall === anchorBack ? 1 : 0));
      for (const cand of wallsTry) {
        const nearOpening = opPts.some(([ox, oz]) => Math.hypot(ox - cand.x, oz - cand.z) < 2.3);
        if (nearOpening) continue;
        const ac = mk("ac", "Split AC", cand.x, cand.z, cand.rot, 2, { y: Math.max(6.7, H - 1.55) });
        const tallClash = main.some((q) => q.h > 5 && rectsOverlap(objRect(ac), objRect(q), -0.05));
        if (tallClash) continue;
        if (place(ac, { maxMove: 0.85 })) break;
      }
    }
    /* vase + books on the TV console (tidy decor layer) */
    for (const tv of objsIn(r, ["tvunit"])) {
      const [vx, vz] = local(tv, -tv.w / 2 + 0.6, 0.1);
      place(mk("vase", "Vase", vx, vz, 0, 2, { y: tv.h * 0.36 }), { maxMove: 0.3 });
      const [bx2, bz2] = local(tv, tv.w / 2 - 0.65, 0.1);
      place(mk("book", "Books", bx2, bz2, tv.rot + 8, 2, { y: tv.h * 0.36 }), { maxMove: 0.3 });
    }

    if (r.kind === "bedroom") {
      for (const bed of objsIn(r, ["bed"])) {
        // side tables + bedside lamps, both sides when space allows
        for (const sgn of [-1, 1]) {
          const [sx, sz] = local(bed, sgn * (bed.w / 2 + 0.92), -bed.d / 2 + 0.72);
          const existing = main.find((o) => o.kind === "sidetable" && Math.hypot(o.x - sx, o.z - sz) < 1.7);
          let table: Obj | null = existing ?? null;
          if (!table) {
            const cand = mk("sidetable", "Side table", sx, sz, bed.rot, 1);
            if (place(cand, { maxMove: 0.55 })) table = cand;
          }
          if (table) {
            // lamp ON the side table: base at table top (550mm), 600mm tall
            place(mk("bedlamp", "Bedside lamp", table.x, table.z, bed.rot, 1,
              { y: table.h }), { maxMove: 0.3 });
          }
        }
        // rug under bed front (flat, 10mm pile in geometry)
        if (!objsIn(r, ["rug"]).length) {
          const [rx, rz] = local(bed, 0, bed.d * 0.16);
          place(mk("rug", "Rug", rx, rz, bed.rot, 1,
            { w: bed.w + 2.6, d: bed.d * 0.92 }), { maxMove: 0.8 });
        }
        // cushions + throw on the mattress (mattress top 520mm)
        for (const sgn of [-1, 1]) {
          const [px, pz] = local(bed, sgn * bed.w * 0.24, -bed.d / 2 + 1.75);
          place(mk("cushion", "Cushion", px, pz, bed.rot, 2,
            { y: 520 / 304.8, color: sgn < 0 ? "#bb8a6d" : "#cbb28a" }), { maxMove: 0.3 });
        }
        const [tx, tz] = local(bed, 0, bed.d / 2 - 0.85);
        place(mk("throw", "Throw", tx, tz, bed.rot, 2,
          { w: bed.w * 0.96, y: 560 / 304.8, color: "#e9dfcd" }), { maxMove: 0.3 });
        // wall frame above the headboard (only when bed is at a wall)
        const [ax, az] = local(bed, 0, -bed.d / 2 + 0.1);
        place(mk("wallart", "Wall frame", ax, az, bed.rot, 2,
          { y: bed.h + 0.55, w: Math.min(3.4, bed.w * 0.62) }), { maxMove: 0.55 });
      }
      plantInCorner(r, 2);
      // mirror on a clear wall (full density, if space)
      const ward = objsIn(r, ["wardrobe"])[0];
      if (ward) {
        const [mx, mz] = local(ward, ward.w / 2 + 1.15, -ward.d / 2 + 0.12);
        place(mk("mirror", "Mirror", mx, mz, ward.rot, 3, { y: 2.6 }), { maxMove: 0.5 });
      }
    }

    if (r.kind === "living") {
      const sofas = objsIn(r, ["sofa", "armchair"]);
      const mainSofa = sofas.find((o) => o.kind === "sofa") ?? sofas[0];
      for (const sofa of sofas) {
        const n = sofa.kind === "sofa" ? 3 : 1;
        for (let i = 0; i < n; i++) {
          const lx = n === 1 ? 0 : (i - 1) * sofa.w * 0.3;
          const [px, pz] = local(sofa, lx, -sofa.d / 2 + 1.0);
          place(mk("cushion", "Sofa cushion", px, pz, sofa.rot, 2,
            { y: 430 / 304.8, color: ["#e9dfcd", "#bb8a6d", "#cbb28a"][i % 3] }), { maxMove: 0.3 });
        }
        const [ax, az] = local(sofa, 0, -sofa.d / 2 + 0.1);
        place(mk("wallart", "Wall art", ax, az, sofa.rot, 2,
          { y: sofa.h + 0.9, w: Math.min(3.6, sofa.w * 0.6) }), { maxMove: 0.55 });
      }
      if (mainSofa) {
        let coffee = objsIn(r, ["coffeetable"])[0]
          ?? main.find((o) => o.kind === "desk" && /coffee/i.test(o.name) && inRoom(r, o.x, o.z));
        if (!coffee) {
          const [px, pz] = local(mainSofa, 0, mainSofa.d / 2 + 1.75);
          const cand = mk("coffeetable", "Coffee table", px, pz, mainSofa.rot, 2);
          if (place(cand, { maxMove: 0.7 })) coffee = cand;
        }
        if (coffee) {
          const topY = coffee.kind === "coffeetable" ? coffee.h : 1.48;
          const [vx, vz] = local(coffee, -coffee.w * 0.28, 0);
          place(mk("vase", "Vase", vx, vz, 0, 2, { y: topY }), { maxMove: 0.25 });
          const [bx, bz] = local(coffee, coffee.w * 0.26, 0.1);
          place(mk("book", "Books", bx, bz, coffee.rot + 12, 3, { y: topY }), { maxMove: 0.25 });
        }
        if (!objsIn(r, ["rug"]).length) {
          const [rx, rz] = local(mainSofa, 0, mainSofa.d / 2 + 1.9);
          place(mk("rug", "Rug", rx, rz, mainSofa.rot, 1,
            { w: mainSofa.w + 2.2, d: 5.6 }), { maxMove: 0.8 });
        }
        const [lx, lz] = local(mainSofa, -(mainSofa.w / 2 + 0.9), -mainSofa.d / 2 + 0.75);
        place(mk("lamp", "Floor lamp", lx, lz, 0, 3), { maxMove: 0.55 });
      }
      plantInCorner(r, 2);
    }

    if (r.kind === "dining" && diningTable) {
      place(mk("vase", "Table decor", diningTable.x, diningTable.z, 0, 2,
        { y: diningTable.h }), { maxMove: 0.25 });
    }

    if (r.kind === "kitchen") {
      for (const counter of objsIn(r, ["counter"])) {
        const [hx, hz] = local(counter, counter.w * 0.24, -counter.d / 2 + 0.85);
        place(mk("chimney", "Chimney", hx, hz, counter.rot, 2,
          { w: Math.min(3.3, counter.w * 0.5), y: 1900 / 304.8, h: Math.max(1.2, H - 1900 / 304.8) }),
          { maxMove: 0.45 });
        for (const sgn of [-1, 1]) {
          const [jx, jz] = local(counter, sgn * counter.w * 0.42, -counter.d / 2 + 0.42);
          place(mk("jar", sgn < 0 ? "Kettle" : "Counter jar", jx, jz, 0, 3,
            { y: counter.h }), { maxMove: 0.25 });
        }
      }
    }

    if (r.kind === "toilet" || r.kind === "bath") {
      for (const basin of objsIn(r, ["basin"])) {
        const [mx, mz] = local(basin, 0, -basin.d / 2 + 0.1);
        place(mk("mirror", "Mirror", mx, mz, basin.rot, 2,
          { y: 1100 / 304.8, w: Math.max(1.4, basin.w * 0.9) }), { maxMove: 0.5 });
        const [tx, tz] = local(basin, basin.w / 2 + 1.25, -basin.d / 2 + 0.22);
        place(mk("towelrail", "Towel rail", tx, tz, basin.rot, 2, { y: 2.62 }), { maxMove: 0.5 });
      }
      const wc = objsIn(r, ["wc"])[0];
      if (wc) {
        const [sx, sz] = local(wc, 0, -wc.d / 2 + 0.5);
        place(mk("shelf", "Shelf", sx, sz, wc.rot, 3, { y: 5.3, w: 2.2 }), { maxMove: 0.5 });
      }
    }
  }
  return out;
}
/** Replace auto details with a fresh set. A detail the designer touched
    — reference photo/link attached, real-model variant chosen, own
    GLB/OBJ/FBX fitted — is NEVER regenerated away: it is matched to the
    fresh piece of the same kind nearby and kept exactly as-is, so
    references and model swaps survive refresh, reload and re-detailing. */
function withFreshDetails(p: Project): Project {
  const oldDetails = p.objects.filter((o) => o.detail);
  const base = { ...p, objects: p.objects.filter((o) => !o.detail) };
  const fresh = generateDetails(base);
  const used = new Set<string>();
  const merged = fresh.map((f) => {
    let best: Obj | null = null; let bestD = Infinity;
    for (const o of oldDetails) {
      if (o.kind !== f.kind || used.has(o.id)) continue;
      const d = Math.hypot(o.x - f.x, o.z - f.z);
      if (d < bestD) { bestD = d; best = o; }
    }
    if (!best || bestD > 3) return f;
    used.add(best.id);
    const customized = !!(best.refImage || best.refLink || best.variant || best.meshId);
    return customized ? best : { ...f, id: best.id };
  });
  // Customized details with no fresh match (e.g. bed moved) are kept too.
  for (const o of oldDetails) {
    if (!used.has(o.id) && (o.refImage || o.refLink || o.variant || o.meshId)) merged.push(o);
  }
  return { ...base, objects: [...base.objects, ...merged] };
}

/* ===== stair solver: fit inside the zone, never protrude =====
   Zone = extracted stair bbox (or the stairs room), clamped inside the
   overall boundary — a hard gate on render and export. Riser ~170mm,
   tread 250-300mm, <=12 risers per flight, railing 900mm on open side.
   A drawn straight flight that cannot reach the next floor inside its
   zone is modelled honestly as one flight to a landing. */
export interface StairSolve {
  type: string; entrySide: string; upDir: string;
  risers: number; treadFt: number; riserFt: number; note: string;
  zone: Rect;
}
function stairZone(floor: FloorPlan, room: FloorRoom): { zone: Rect; spec: StairSpec | null } {
  const spec = (floor.stairs ?? []).find((st) =>
    st.x + st.w / 2 > room.x - 2 && st.x + st.w / 2 < room.x + room.w + 2
    && st.z + st.d / 2 > room.z - 2 && st.z + st.d / 2 < room.z + room.d + 2)
    ?? null;
  const raw = spec
    ? { x0: spec.x, z0: spec.z, x1: spec.x + spec.w, z1: spec.z + spec.d }
    : { x0: room.x, z0: room.z, x1: room.x + room.w, z1: room.z + room.d };
  // hard clamp inside boundary, small inset so steps never cross a wall
  const zone: Rect = {
    x0: clamp(raw.x0 + 0.12, 0.05, floor.overallW - 0.5),
    z0: clamp(raw.z0 + 0.12, 0.05, floor.overallD - 0.5),
    x1: clamp(raw.x1 - 0.12, 0.55, floor.overallW - 0.05),
    z1: clamp(raw.z1 - 0.12, 0.55, floor.overallD - 0.05),
  };
  if (zone.x1 - zone.x0 < 1.6) zone.x1 = Math.min(floor.overallW - 0.05, zone.x0 + 1.6);
  if (zone.z1 - zone.z0 < 1.6) zone.z1 = Math.min(floor.overallD - 0.05, zone.z0 + 1.6);
  return { zone, spec };
}
function solveStair(floor: FloorPlan, room: FloorRoom, floorH: number): StairSolve {
  const { zone, spec } = stairZone(floor, room);
  const zw = zone.x1 - zone.x0, zd = zone.z1 - zone.z0;
  let type = spec?.type && spec.type !== "unknown" ? spec.type : "";
  let upDir = spec?.upDir || "";
  let entrySide = spec?.entrySide || "";
  if (!upDir) upDir = zw >= zd ? "E" : "S";
  if (!entrySide) entrySide = upDir === "E" ? "W" : upDir === "W" ? "E" : upDir === "S" ? "N" : "S";
  if (!type) {
    // no drawn type: dog-leg when the zone is wide enough for two lanes
    const cross = upDir === "E" || upDir === "W" ? zd : zw;
    type = cross >= 5.25 ? "dogleg" : "straight";
  }
  const Hmm = clamp(floorH, 8, 14) * 304.8;
  const totalRisers = clamp(Math.round(Hmm / 170), Math.ceil(Hmm / 190), Math.floor(Hmm / 150));
  const riserFt = floorH / totalRisers;
  const runFt = upDir === "E" || upDir === "W" ? zw : zd;
  let risers = totalRisers, treadFt = 0.9, note = "";
  if (type === "straight") {
    // one flight: cap 12 risers; tread from the run, landing at the top
    const maxTreads = Math.max(3, Math.floor((runFt - 1.6) / 0.82));
    risers = Math.min(12, totalRisers, maxTreads + 1);
    const treads = Math.max(2, risers - 1);
    treadFt = clamp((runFt - 1.6) / treads, 0.62, 0.98);
    if (risers < totalRisers) note = `one flight to landing (${risers} of ${totalRisers} risers) — upper flight not on this plan`;
    if (treadFt * 304.8 < 250) note = [note, `tread ${Math.round(treadFt * 304.8)}mm below 250 norm — zone too small`].filter(Boolean).join("; ");
  } else {
    const perFlight = Math.ceil(totalRisers / 2);
    const treads = Math.max(2, perFlight - 1);
    const landing = type === "dogleg"
      ? clamp((upDir === "E" || upDir === "W" ? zd : zw) / 2, 2.4, 3.6)
      : 2.9;
    treadFt = clamp((runFt - landing) / treads, 0.62, 0.98);
    if (treadFt * 304.8 < 250) note = `tread ${Math.round(treadFt * 304.8)}mm below 250 norm — zone too small for ${fmtFt(floorH)} floor height`;
  }
  if (spec && spec.confidence < 0.7) note = [note, "stair direction read with low confidence — flip in Room panel if wrong"].filter(Boolean).join("; ");
  if (spec?.notes) note = [note, spec.notes].filter(Boolean).join("; ");
  return { type, entrySide, upDir, risers, treadFt, riserFt, note, zone };
}
function buildStairs(b: MeshBuilder, floor: FloorPlan, room: FloorRoom, floorH: number) {
  if ((floor.stairs?.length ?? 0) > 0) {
    const overlaps = (floor.stairs ?? []).some((st) =>
      st.x + st.w / 2 > room.x - 2 && st.x + st.w / 2 < room.x + room.w + 2
      && st.z + st.d / 2 > room.z - 2 && st.z + st.d / 2 < room.z + room.d + 2);
    if (!overlaps) return null;
  }
  const sol = solveStair(floor, room, floorH);
  const { zone } = sol;
  const zw = zone.x1 - zone.x0, zd = zone.z1 - zone.z0;
  const up = sol.upDir;
  const dir: [number, number] = up === "E" ? [1, 0] : up === "W" ? [-1, 0] : up === "S" ? [0, 1] : [0, -1];
  const perp: [number, number] = [Math.abs(dir[1]), Math.abs(dir[0])]; // across axis
  const runLen = Math.abs(dir[0]) ? zw : zd;
  const crossLen = Math.abs(dir[0]) ? zd : zw;
  const Hmm = clamp(floorH, 8, 14) * 304.8;
  const totalRisers = clamp(Math.round(Hmm / 170), Math.ceil(Hmm / 190), Math.floor(Hmm / 150));
  const riser = floorH / totalRisers;
  const stepCol = "#8d8578", landCol = "#7d7668", railCol = "#4a4238";
  // point from (along from entry end, across from zone min side)
  const entryAtMin = up === "E" || up === "S";
  const P = (along: number, across: number): [number, number] => {
    const a = entryAtMin ? along : runLen - along;
    const x = Math.abs(dir[0]) ? zone.x0 + a : zone.x0 + across;
    const z = Math.abs(dir[0]) ? zone.z0 + across : zone.z0 + a;
    return [x, z];
  };
  const stepBox = (along0: number, along1: number, across0: number, across1: number, topY: number, col: string) => {
    const [ax, az] = P(along0, across0);
    const [bx, bz] = P(along1, across1);
    const cx = clamp((ax + bx) / 2, zone.x0 + 0.05, zone.x1 - 0.05);
    const cz = clamp((az + bz) / 2, zone.z0 + 0.05, zone.z1 - 0.05);
    const w = Math.min(Math.abs(bx - ax), zone.x1 - zone.x0 - 0.04);
    const d = Math.min(Math.abs(bz - az), zone.z1 - zone.z0 - 0.04);
    if (w < 0.08 || d < 0.08 || topY < 0.05) return;
    b.box(cx, topY / 2, cz, w, topY, d, col);
  };
  const railBeam = (a: [number, number, number], c: [number, number, number]) => {
    // sloped handrail as a thin prism between two points
    const dx = c[0] - a[0], dz = c[2] - a[2];
    const len = Math.hypot(dx, dz) || 1;
    const px = (-dz / len) * 0.05, pz = (dx / len) * 0.05;
    const col: [number, number, number] = [0.29, 0.26, 0.22];
    const A: number[] = [a[0] + px, a[1], a[2] + pz], B: number[] = [c[0] + px, c[1], c[2] + pz];
    const C: number[] = [c[0] - px, c[1], c[2] - pz], D: number[] = [a[0] - px, a[1], a[2] - pz];
    const A2: number[] = [A[0]!, A[1]! - 0.14, A[2]!], B2: number[] = [B[0]!, B[1]! - 0.14, B[2]!];
    const C2: number[] = [C[0]!, C[1]! - 0.14, C[2]!], D2: number[] = [D[0]!, D[1]! - 0.14, D[2]!];
    b.quad(A, B, C, D, col); b.quad(D2, C2, B2, A2, col);
    b.quad(D, C, C2, D2, col); b.quad(B, A, A2, B2, col);
    b.quad(A, D, D2, A2, col); b.quad(C, B, B2, C2, col);
  };
  const flight = (alongStart: number, across0: number, across1: number,
    risers: number, startLevel: number, ascending: boolean, tread: number) => {
    const treads = Math.max(1, risers - 1);
    for (let i = 0; i < treads; i++) {
      const level = ascending ? startLevel + (i + 1) * riser : startLevel - (i + 1) * riser;
      const a0 = alongStart + i * tread;
      stepBox(a0, a0 + tread, across0, across1, Math.max(0.12, level), stepCol);
    }
    // railing on both lane edges: posts + sloped rail 900mm above nosing
    for (const edge of [across0 + 0.09, across1 - 0.09]) {
      const y0 = (ascending ? startLevel + riser : startLevel - riser) + 2.95;
      const y1 = (ascending ? startLevel + risers * riser : startLevel - risers * riser) + 2.95;
      const [rx0, rz0] = P(alongStart + 0.1, edge);
      const [rx1, rz1] = P(alongStart + treads * tread - 0.1, edge);
      railBeam([rx0, y0, rz0], [rx1, Math.max(3.1, y1), rz1]);
      for (let i = 0; i <= treads; i += 2) {
        const [px2, pz2] = P(alongStart + i * tread, edge);
        const baseY = ascending ? startLevel + i * riser : startLevel - i * riser;
        b.box(clamp(px2, zone.x0 + 0.06, zone.x1 - 0.06), baseY + 1.45,
          clamp(pz2, zone.z0 + 0.06, zone.z1 - 0.06), 0.09, 2.9, 0.09, railCol);
      }
    }
    return alongStart + treads * tread;
  };

  if (sol.type === "dogleg" && crossLen >= 4.6) {
    const gap = clamp(crossLen - 6.56, 0, 0.49);
    const laneW = (crossLen - gap) / 2;
    const n1 = Math.ceil(totalRisers / 2), n2 = totalRisers - n1;
    const tread = sol.treadFt;
    const landingDepth = clamp(runLen - Math.max(n1, n2) * tread + tread, laneW * 0.8, laneW + 0.6);
    const flightRun = runLen - landingDepth;
    const t1 = Math.max(0.62, flightRun / Math.max(1, n1 - 1));
    // flight 1 in lane A ascending toward landing, flight 2 returns
    flight(0, 0, laneW, n1, 0, true, Math.min(t1, 0.98));
    stepBox(runLen - landingDepth, runLen, 0, crossLen, n1 * riser, landCol);
    // flight 2: from landing back toward entry, ascending in -along
    const t2 = Math.min(0.98, Math.max(0.62, flightRun / Math.max(1, n2 - 1)));
    for (let i = 0; i < Math.max(1, n2 - 1); i++) {
      const level = (n1 + i + 1) * riser;
      const a1 = runLen - landingDepth - i * t2;
      stepBox(a1 - t2, a1, laneW + gap, crossLen, level, stepCol);
    }
    const [rx0, rz0] = P(runLen - landingDepth, laneW + gap + 0.09);
    const [rx1, rz1] = P(0.15, laneW + gap + 0.09);
    railBeam([rx0, n1 * riser + 2.95, rz0], [rx1, floorH + 2.6, rz1]);
  } else if (sol.type === "L") {
    const spec = (floor.stairs ?? [])[0];
    const turn = spec?.turnDir || (up === "N" || up === "S" ? "W" : "N");
    const laneW = clamp(Math.min(crossLen, runLen) * 0.46, 2.4, 3.6);
    const n1 = Math.ceil(totalRisers / 2), n2 = totalRisers - n1;
    // flight 1 along the side toward the turn's opposite edge (east lane
    // when ascending north then turning west, as drawn on the mm plan)
    const laneAtMax = (up === "N" && turn === "W") || (up === "S" && turn === "E")
      || (up === "E" && turn === "N") || (up === "W" && turn === "S");
    const a0 = laneAtMax ? crossLen - laneW : 0;
    const tread1 = clamp((runLen - laneW) / Math.max(1, n1 - 1), 0.62, 0.98);
    flight(0, a0, a0 + laneW, n1, 0, true, tread1);
    // corner landing at the top end of flight 1
    stepBox(runLen - laneW, runLen, a0, a0 + laneW, n1 * riser, landCol);
    // flight 2 perpendicular from the landing toward turnDir, inside zone:
    // modelled as steps leaving the landing across the zone
    const turnDirVec: [number, number] = turn === "E" ? [1, 0] : turn === "W" ? [-1, 0] : turn === "S" ? [0, 1] : [0, -1];
    const landC = P(runLen - laneW / 2, a0 + laneW / 2);
    const tread2 = 0.88;
    for (let i = 0; i < Math.max(1, n2 - 1); i++) {
      const level = (n1 + i + 1) * riser;
      const cx = landC[0] + turnDirVec[0] * (laneW / 2 + tread2 * (i + 0.5));
      const cz = landC[1] + turnDirVec[1] * (laneW / 2 + tread2 * (i + 0.5));
      const w = Math.abs(turnDirVec[0]) ? tread2 : laneW;
      const d = Math.abs(turnDirVec[0]) ? laneW : tread2;
      if (cx - w / 2 < zone.x0 - 0.01 || cx + w / 2 > zone.x1 + 0.01
        || cz - d / 2 < zone.z0 - 0.01 || cz + d / 2 > zone.z1 + 0.01) break;
      b.box(cx, level / 2, cz, w, level, d, stepCol);
    }
  } else {
    // straight flight (drawn, or fallback): entry at entrySide, ascending
    // toward upDir, landing at the far end, all inside the zone
    const laneW = clamp(crossLen, 2.4, 4.2);
    const across0 = (crossLen - laneW) / 2;
    const risers = sol.risers;
    const endAlong = flight(0, across0, across0 + laneW, risers, 0, true, sol.treadFt);
    if (endAlong < runLen - 0.25) {
      stepBox(endAlong, runLen, across0, across0 + laneW, risers * riser, landCol);
    }
  }
  void perp;
  return sol;
}

/* Wall-piece helpers shared by the renderer and the named-object
   export, so both build identical full-height walls with real
   door/window cuts — including angled walls. */
function segBoxInto(b: MeshBuilder, s: Seg, a0: number, a1: number, y0: number, y1: number, hex: string, thick: number, normalOffset = 0) {
  if (a1 - a0 < 0.02 || y1 - y0 < 0.02) return;
  const [dx, dz] = segDir(s);
  const [mx, mz] = segPoint(s, (a0 + a1) / 2);
  const cx = mx + -dz * normalOffset;
  const cz = mz + dx * normalOffset;
  b.box(cx, (y0 + y1) / 2, cz, a1 - a0, y1 - y0, thick, hex, Math.atan2(-dz, dx));
}
function doorInto(b: MeshBuilder, s: Seg, o0: number, o1: number, top: number, thick: number, op: FloorOpening) {
  segBoxInto(b, s, o0, o0 + 0.12, 0, top, "#8a6a4a", thick + 0.08);
  segBoxInto(b, s, o1 - 0.12, o1, 0, top, "#8a6a4a", thick + 0.08);
  segBoxInto(b, s, o0, o1, top - 0.12, top, "#8a6a4a", thick + 0.08);
  // Leaf on its hinge, CLOSED flush in its frame by default; click
  // door / Room panel opens it toward the swing side.
  const leafLen = Math.max(0.5, o1 - o0 - 0.14);
  const openRad = ((op.openDeg ?? 0) * Math.PI) / 180;
  const [dx, dz] = segDir(s);
  const compass: Record<string, [number, number]> = { N: [0, -1], S: [0, 1], E: [1, 0], W: [-1, 0] };
  const hingeVec = op.hinge ? compass[op.hinge] : undefined;
  const hingeAtStart = !hingeVec || (dx * hingeVec[0] + dz * hingeVec[1]) <= 0;
  const hingeAlong = hingeAtStart ? o0 + 0.07 : o1 - 0.07;
  const [hx, hz] = segPoint(s, hingeAlong);
  const closed: [number, number] = hingeAtStart ? [dx, dz] : [-dx, -dz];
  const normal: [number, number] = [-dz, dx];
  const swingVec = op.swing ? compass[op.swing] : undefined;
  const swingSign = swingVec && (normal[0] * swingVec[0] + normal[1] * swingVec[1]) < 0 ? -1 : 1;
  const toward: [number, number] = [normal[0] * swingSign, normal[1] * swingSign];
  const dirX = closed[0] * Math.cos(openRad) + toward[0] * Math.sin(openRad);
  const dirZ = closed[1] * Math.cos(openRad) + toward[1] * Math.sin(openRad);
  const leafCx = hx + (dirX * leafLen) / 2;
  const leafCz = hz + (dirZ * leafLen) / 2;
  const rotY = Math.atan2(-dirZ, dirX);
  b.box(leafCx, top / 2, leafCz, leafLen, top - 0.06, 0.14, "#e9dfcd", rotY); // ivory leaf, closed
  for (const sgn of [-1, 1]) { // raised panels on both faces
    const px = leafCx + toward[0] * 0.085 * sgn, pz = leafCz + toward[1] * 0.085 * sgn;
    b.box(px, top * 0.68, pz, leafLen * 0.66, top * 0.42, 0.035, "#ded0b8", rotY);
    b.box(px, top * 0.26, pz, leafLen * 0.66, top * 0.3, 0.035, "#ded0b8", rotY);
  }
  const handleX = hx + dirX * (leafLen - 0.32);
  const handleZ = hz + dirZ * (leafLen - 0.32);
  b.box(handleX, 3.2, handleZ, 0.3, 0.07, 0.07, "#b08d57", rotY);
}
function windowInto(b: MeshBuilder, glass: MeshBuilder, s: Seg, o0: number, o1: number, sill: number, top: number, thick: number) {
  const fr = "#f2ede2";
  segBoxInto(b, s, o0, o0 + 0.14, sill, top, fr, thick + 0.05);
  segBoxInto(b, s, o1 - 0.14, o1, sill, top, fr, thick + 0.05);
  segBoxInto(b, s, o0, o1, sill, sill + 0.14, fr, thick + 0.05);
  segBoxInto(b, s, o0, o1, top - 0.14, top, fr, thick + 0.05);
  segBoxInto(b, s, (o0 + o1) / 2 - 0.05, (o0 + o1) / 2 + 0.05, sill, top, fr, 0.1);
  const midY = sill + (top - sill) * 0.62;
  segBoxInto(b, s, o0, o1, midY - 0.045, midY + 0.045, fr, 0.1);
  segBoxInto(b, s, o0 - 0.06, o1 + 0.06, sill - 0.07, sill, "#e6ddcb", thick + 0.22); // sill ledge
  segBoxInto(glass, s, o0 + 0.08, o1 - 0.08, sill + 0.08, top - 0.08, "#9fd2e8", 0.05);
}

function buildFloor(p: Project, dollhouse: boolean, walk: boolean) {
  void dollhouse; // walls are full height everywhere — no half walls
  const floor = p.floor!;
  const b = new MeshBuilder();
  const glass = new MeshBuilder();
  const flat = new MeshBuilder();
  const ceiling = new MeshBuilder();
  const W = floor.overallW, D = floor.overallD, H = p.roomH;
  const boundary = floorBoundary(floor);
  // Floor slab = exact plan outline (L-shape / cut corner / angled),
  // never the bounding rectangle.
  polygonPrism(b, boundary, -0.22, 0, "#5d646b");
  polygonFlat(b, boundary, 0.02, "#cbb28a", true);
  for (const r of floor.rooms) {
    const col = r.isVoid ? "#6b7280" : r.kind === "bedroom" || r.kind === "living" || r.kind === "dining" ? p.floorColor : ROOM_FLOOR[r.kind];
    const floorCol = r.kind === "living" && !r.isVoid ? shadeHex(col, 1.08) : col;
    if (r.polygon && r.polygon.length >= 3) {
      polygonFlat(b, r.polygon, r.isVoid ? -0.03 : 0.045, floorCol, true);
    } else if (r.cells && r.cells.length) {
      for (const c of r.cells) {
        if (!pointInPolygon({ x: c.x + c.w / 2, z: c.z + c.d / 2 }, boundary)) continue;
        b.box(c.x + c.w / 2, r.isVoid ? -0.06 : 0.035, c.z + c.d / 2, c.w, 0.05, c.d, floorCol);
      }
    } else {
      b.box(r.x + r.w / 2, r.isVoid ? -0.06 : 0.035, r.z + r.d / 2, r.w, 0.05, r.d, floorCol);
    }
    if (r.isVoid) continue;
    if (r.kind === "stairs") {
      buildStairs(b, floor, r, H);
    }
    const hasObj = (kinds: string[]) => p.objects.some((o) => kinds.includes(o.kind)
      && o.x > r.x - 0.6 && o.x < r.x + r.w + 0.6 && o.z > r.z - 0.6 && o.z < r.z + r.d + 0.6);
    if ((r.kind === "toilet" || r.kind === "bath") && !hasObj(["wc", "basin"])) {
      b.box(r.x + 0.85, 0.75, r.z + 0.7, 1.1, 1.5, 0.55, "#eef1f2");
      b.cylinder(r.x + 0.85, 0.62, r.z + 1.45, 0.52, 1.05, "#f6f8f8", 12);
      b.box(r.x + r.w - 0.8, 1.35, r.z + 0.65, 1.3, 0.22, 0.95, "#eef1f2");
    }
    if (r.kind === "kitchen" && !hasObj(["counter"])) {
      b.box(r.x + r.w / 2, 1.45, r.z + 0.95, Math.max(2, r.w - 0.8), 2.9, 1.9, "#6e5138");
      b.box(r.x + r.w / 2, 2.98, r.z + 0.95, Math.max(2, r.w - 0.6), 0.16, 2.05, "#3e3a36");
    }
  }
  if (walk) {
    // Ceiling follows the exact outline too, with a stepped cove +
    // warm LED strip + recessed spots in the main rooms.
    polygonPrism(ceiling, boundary, H, H + 0.18, "#f5efe0");
    for (const r of floor.rooms) {
      if (r.isVoid || r.kind === "parking" || r.kind === "stairs") continue;
      if ((p.details ?? "standard") !== "off"
        && (r.kind === "bedroom" || r.kind === "living" || r.kind === "dining" || r.kind === "pooja")
        && r.w >= 6 && r.d >= 6) {
        coveCeiling(ceiling, r.x, r.z, r.w, r.d, H);
      } else {
        b.cylinder(r.x + r.w / 2, H - 0.12, r.z + r.d / 2, 0.6, 0.16, "#ffe3a8", 14);
      }
    }
  }
  if ((p.details ?? "standard") !== "off") {
    for (const r of floor.rooms) {
      if (r.isVoid || !["bedroom", "living", "dining", "pooja", "passage"].includes(r.kind)) continue;
      if (r.w >= 5 && r.d >= 5) corniceRect(b, r.x, r.z, r.w, r.d, H, 0.26);
    }
    featurePanels(b, p, floor.rooms.filter((r) => !r.isVoid)
      .map((r) => ({ kind: r.kind, x: r.x, z: r.z, w: r.w, d: r.d })));
  }
  const segs = deriveWalls(floor);
  const segOps = assignOpeningsToSegs(floor, segs);
  for (const s of segs) {
    const cap = H; // full height, single shared wall
    const thick = segThickness(floor, s);
    const ops = segOps.get(s) ?? [];
    let cursor = s.a0;
    for (const item of ops) {
      const op = item.op;
      let { o0, o1 } = item;
      if (o0 < cursor) {
        const shift = cursor - o0;
        o0 += shift; o1 += shift;
        if (o1 > s.a1 - 0.1) continue;
      }
      segBoxInto(b, s, cursor, o0, 0, cap, p.wallColor, thick);
      const win = op.type === "window" ? effectiveSillHead(floor, op, H) : null;
      const sill = win ? win.sill : 0;
      const top = win ? win.head : op.type === "door" ? Math.min(7, H - 0.5) : Math.min(8, H - 1);
      segBoxInto(b, s, o0, o1, 0, Math.min(sill, cap), p.wallColor, thick);
      segBoxInto(b, s, o0, o1, Math.min(top, cap), cap, p.wallColor, thick);
      cursor = o1;
      if (op.type === "door") doorInto(b, s, o0, o1, top, thick, op);
      else if (op.type === "window") windowInto(b, glass, s, o0, o1, sill, top, thick);
    }
    segBoxInto(b, s, cursor, s.a1, 0, cap, p.wallColor, thick);
    const wd2 = p.wallDesign;
    if (wd2 && (wd2.topFt < H - 0.05 || wd2.bottomFt > 0.02)) {
      const bandTop = Math.min(wd2.topFt, cap), bandBot = Math.min(wd2.bottomFt, bandTop);
      const pieces: [number, number][] = [];
      let cur = s.a0;
      for (const it of ops) {
        if (it.o0 > cur) pieces.push([cur, Math.min(it.o0, s.a1)]);
        cur = Math.max(cur, it.o1);
      }
      if (cur < s.a1) pieces.push([cur, s.a1]);
      for (const [a0, a1] of pieces) {
        segBoxInto(b, s, a0, a1, bandBot, bandTop, shadeHex(p.wallColor, 0.76), thick + 0.1);
        segBoxInto(b, s, a0, a1, bandTop - 0.07, bandTop, shadeHex(p.wallColor, 0.58), thick + 0.14);
      }
    }
    if ((p.details ?? "standard") !== "off") {
      const skirtCol = "#efe6d4";
      const gaps = ops.filter((it) => it.op.type !== "window")
        .map((it) => [it.o0, it.o1] as [number, number]).sort((a, b2) => a[0] - b2[0]);
      const pieces: [number, number][] = [];
      let cur = s.a0;
      for (const [g0, g1] of gaps) { if (g0 > cur) pieces.push([cur, Math.min(g0, s.a1)]); cur = Math.max(cur, g1); }
      if (cur < s.a1) pieces.push([cur, s.a1]);
      for (const [a0, a1] of pieces) {
        if (a1 - a0 < 0.05) continue;
        const off = thick / 2 + 0.035;
        for (const sgn of [-1, 1]) {
          segBoxInto(b, s, a0, a1, 0, 0.34, skirtCol, 0.07, sgn * off);
        }
      }
    }
  }
  const lines: number[] = [];
  const gc: [number, number, number] = [0.13, 0.2, 0.26];
  const pushLine = (a: number[], c: number[]) => {
    lines.push(a[0]!, a[1]!, a[2]!, 0, 1, 0, gc[0], gc[1], gc[2], c[0]!, c[1]!, c[2]!, 0, 1, 0, gc[0], gc[1], gc[2]);
  };
  for (let x = -14; x <= W + 14; x += 2) pushLine([x, -0.22, -14], [x, -0.22, D + 14]);
  for (let z = -14; z <= D + 14; z += 2) pushLine([-14, -0.22, z], [W + 14, -0.22, z]);
  return { main: b.build(), glass: glass.build(), flat: flat.build(), ceiling: ceiling.build(), lines: new Float32Array(lines) };
}

/** Warm point lights for the renderer: ceiling lights / fan light /
    pendants / lamps actually placed in the scene (nearest 4 to camera),
    plus a soft ceiling fill so interiors never read flat grey. */
function sceneLights(p: Project, eye: number[]): { pos: [number, number, number]; intensity: number }[] {
  const H = p.roomH;
  const cand: { pos: [number, number, number]; intensity: number }[] = [];
  for (const o of p.objects) {
    if (!detailVisible(p, o)) continue;
    if (o.kind === "ceilinglight" || o.kind === "fan") cand.push({ pos: [o.x, H - 0.7, o.z], intensity: 0.85 });
    else if (o.kind === "pendant") cand.push({ pos: [o.x, (o.y ?? H - o.h) + 0.35, o.z], intensity: 1.0 });
    else if (o.kind === "bedlamp") cand.push({ pos: [o.x, (o.y ?? 1.8) + 1.25, o.z], intensity: 0.55 });
    else if (o.kind === "lamp") cand.push({ pos: [o.x, 4.4, o.z], intensity: 0.7 });
  }
  cand.sort((a, b) =>
    Math.hypot(a.pos[0] - eye[0]!, a.pos[2] - eye[2]!) - Math.hypot(b.pos[0] - eye[0]!, b.pos[2] - eye[2]!));
  const out = cand.slice(0, 3);
  out.push({ pos: [p.roomW / 2, H - 0.8, p.roomD / 2], intensity: cand.length ? 0.35 : 0.85 });
  return out;
}

function objHalfExtents(o: Obj): [number, number] {
  const r = (o.rot * Math.PI) / 180;
  const c = Math.abs(Math.cos(r)), s = Math.abs(Math.sin(r));
  return [(o.w * c + o.d * s) / 2, (o.w * s + o.d * c) / 2];
}

/* ================= 3D editor canvas ================= */
/* Export: editable named objects for SketchUp / 3ds Max — every wall,
   floor, ceiling, door, window, stair and furniture item is its own
   named object/group (never one merged blob), full wall height, exact
   plan outline, real units per format. */
function buildArchitectureMeshes(p: Project): ExportMesh[] {
  const parts: ExportMesh[] = [];
  const add = (name: string, b: MeshBuilder) => {
    const data = b.build();
    if (data.length) parts.push({ name, data });
  };
  const H = p.roomH;
  if (p.floor && p.floor.rooms.length) {
    const floor = p.floor;
    const boundary = floorBoundary(floor);
    const slab = new MeshBuilder();
    polygonPrism(slab, boundary, -0.22, 0, "#5d646b");
    add("Floor slab", slab);
    const baseFloor = new MeshBuilder();
    polygonFlat(baseFloor, boundary, 0.02, "#cbb28a", true);
    add("Floor base", baseFloor);
    for (const r of floor.rooms) {
      const col = r.isVoid ? "#6b7280" : r.kind === "bedroom" || r.kind === "living" || r.kind === "dining" ? p.floorColor : ROOM_FLOOR[r.kind];
      const floorCol = r.kind === "living" && !r.isVoid ? shadeHex(col, 1.08) : col;
      const rb = new MeshBuilder();
      if (r.polygon && r.polygon.length >= 3) {
        polygonFlat(rb, r.polygon, r.isVoid ? -0.03 : 0.045, floorCol, true);
      } else if (r.cells && r.cells.length) {
        for (const c of r.cells) {
          if (!pointInPolygon({ x: c.x + c.w / 2, z: c.z + c.d / 2 }, boundary)) continue;
          rb.box(c.x + c.w / 2, r.isVoid ? -0.06 : 0.035, c.z + c.d / 2, c.w, 0.05, c.d, floorCol);
        }
      } else {
        rb.box(r.x + r.w / 2, r.isVoid ? -0.06 : 0.035, r.z + r.d / 2, r.w, 0.05, r.d, floorCol);
      }
      add(`Floor - ${r.name}`, rb);
      if (r.kind === "stairs" && !r.isVoid) {
        const sb = new MeshBuilder();
        buildStairs(sb, floor, r, H);
        add(`Stairs - ${r.name}`, sb);
      }
    }
    const ceil = new MeshBuilder();
    polygonPrism(ceil, boundary, H, H + 0.18, "#f5efe0");
    add("Ceiling", ceil);
    if ((p.details ?? "standard") !== "off") {
      const cove = new MeshBuilder();
      for (const r of floor.rooms) {
        if (r.isVoid) continue;
        if (["bedroom", "living", "dining", "pooja"].includes(r.kind) && r.w >= 6 && r.d >= 6)
          coveCeiling(cove, r.x, r.z, r.w, r.d, H);
        if (["bedroom", "living", "dining", "pooja", "passage"].includes(r.kind) && r.w >= 5 && r.d >= 5)
          corniceRect(cove, r.x, r.z, r.w, r.d, H, 0.26);
      }
      add("Ceiling cove + cornice", cove);
      const panel = new MeshBuilder();
      featurePanels(panel, p, floor.rooms.filter((r) => !r.isVoid)
        .map((r) => ({ kind: r.kind, x: r.x, z: r.z, w: r.w, d: r.d })));
      add("Feature wall panelling", panel);
    }
    const segs = deriveWalls(floor);
    const segOps = assignOpeningsToSegs(floor, segs);
    let doorN = 0, winN = 0;
    segs.forEach((s, si) => {
      const thick = segThickness(floor, s);
      const ops = segOps.get(s) ?? [];
      const wb = new MeshBuilder();
      let cursor = s.a0;
      const openingParts: { name: string; b: MeshBuilder; glass?: MeshBuilder }[] = [];
      for (const item of ops) {
        const op = item.op;
        let { o0, o1 } = item;
        if (o0 < cursor) {
          const shift = cursor - o0;
          o0 += shift; o1 += shift;
          if (o1 > s.a1 - 0.1) continue;
        }
        segBoxInto(wb, s, cursor, o0, 0, H, p.wallColor, thick);
        const win = op.type === "window" ? effectiveSillHead(floor, op, H) : null;
        const sill = win ? win.sill : 0;
        const top = win ? win.head : op.type === "door" ? Math.min(7, H - 0.5) : Math.min(8, H - 1);
        segBoxInto(wb, s, o0, o1, 0, sill, p.wallColor, thick);
        segBoxInto(wb, s, o0, o1, top, H, p.wallColor, thick);
        cursor = o1;
        if (op.type === "door") {
          const db = new MeshBuilder();
          doorInto(db, s, o0, o1, top, thick, op);
          openingParts.push({ name: `Door ${String(++doorN).padStart(2, "0")}`, b: db });
        } else if (op.type === "window") {
          const gb = new MeshBuilder();
          const glassB = new MeshBuilder();
          windowInto(gb, glassB, s, o0, o1, sill, top, thick);
          const n = String(++winN).padStart(2, "0");
          openingParts.push({ name: `Window ${n}`, b: gb, glass: glassB });
        }
      }
      segBoxInto(wb, s, cursor, s.a1, 0, H, p.wallColor, thick);
      const wd = p.wallDesign;
      if (wd && (wd.topFt < H - 0.05 || wd.bottomFt > 0.02)) {
        const bandTop = Math.min(wd.topFt, H), bandBot = Math.min(wd.bottomFt, bandTop);
        const pieces: [number, number][] = [];
        let cur = s.a0;
        for (const it of ops) {
          if (it.o0 > cur) pieces.push([cur, Math.min(it.o0, s.a1)]);
          cur = Math.max(cur, it.o1);
        }
        if (cur < s.a1) pieces.push([cur, s.a1]);
        for (const [a0, a1] of pieces) {
          segBoxInto(wb, s, a0, a1, bandBot, bandTop, shadeHex(p.wallColor, 0.76), thick + 0.1);
          segBoxInto(wb, s, a0, a1, bandTop - 0.07, bandTop, shadeHex(p.wallColor, 0.58), thick + 0.14);
        }
      }
      if ((p.details ?? "standard") !== "off") {
        const skirtCol = "#efe6d4";
        const gaps = ops.filter((it) => it.op.type !== "window")
          .map((it) => [it.o0, it.o1] as [number, number]).sort((a, b2) => a[0] - b2[0]);
        const pieces: [number, number][] = [];
        let cur = s.a0;
        for (const [g0, g1] of gaps) { if (g0 > cur) pieces.push([cur, Math.min(g0, s.a1)]); cur = Math.max(cur, g1); }
        if (cur < s.a1) pieces.push([cur, s.a1]);
        for (const [a0, a1] of pieces) {
          if (a1 - a0 < 0.05) continue;
          const off = thick / 2 + 0.035;
          for (const sgn of [-1, 1]) segBoxInto(wb, s, a0, a1, 0, 0.34, skirtCol, 0.07, sgn * off);
        }
      }
      add(`Wall ${String(si + 1).padStart(2, "0")}${s.exterior ? " (exterior)" : ""}`, wb);
      for (const part of openingParts) {
        add(part.name, part.b);
        if (part.glass) add(`${part.name} glass`, part.glass);
      }
    });
    return parts;
  }
  // Manual single room
  const W = p.roomW, D = p.roomD, t = 0.375;
  const rect: Pt2[] = [{ x: 0, z: 0 }, { x: W, z: 0 }, { x: W, z: D }, { x: 0, z: D }];
  const slab = new MeshBuilder();
  polygonPrism(slab, rect, -0.22, 0, shadeHex(p.floorColor, 0.7));
  add("Floor slab", slab);
  const fl = new MeshBuilder();
  polygonFlat(fl, rect, 0.03, p.floorColor, true);
  add(`Floor - ${p.name}`, fl);
  const ceil = new MeshBuilder();
  polygonPrism(ceil, rect, H, H + 0.18, "#f5efe0");
  add("Ceiling", ceil);
  if ((p.details ?? "standard") !== "off") {
    const cove = new MeshBuilder();
    coveCeiling(cove, 0, 0, W, D, H);
    corniceRect(cove, 0, 0, W, D, H, 0.05);
    add("Ceiling cove + cornice", cove);
    const panel = new MeshBuilder();
    featurePanels(panel, p, [{ kind: p.manualKind ?? "bedroom", x: 0, z: 0, w: W, d: D }]);
    add("Feature wall panelling", panel);
  }
  const wallDefs: { name: string; seg: Seg }[] = [
    { name: "Wall North", seg: segFromEndpoints(0, 0, W, 0, true) },
    { name: "Wall South", seg: segFromEndpoints(0, D, W, D, true) },
    { name: "Wall West", seg: segFromEndpoints(0, 0, 0, D, true) },
    { name: "Wall East", seg: segFromEndpoints(W, 0, W, D, true) },
  ];
  let doorN = 0, winN = 0;
  for (const { name, seg } of wallDefs) {
    const wallKey = name.replace("Wall ", "")[0] as Wall;
    const ops = p.openings.filter((o) => o.wall === wallKey).sort((a, c) => a.offset - c.offset);
    const wb = new MeshBuilder();
    let cursor = 0;
    const openingParts: { name: string; b: MeshBuilder; glass?: MeshBuilder }[] = [];
    for (const op of ops) {
      const o0 = clamp(op.offset, 0, seg.a1), o1 = clamp(op.offset + op.width, 0, seg.a1);
      segBoxInto(wb, seg, cursor, o0, 0, H, p.wallColor, t);
      segBoxInto(wb, seg, o0, o1, 0, op.sill, p.wallColor, t);
      segBoxInto(wb, seg, o0, o1, op.sill + op.height, H, p.wallColor, t);
      cursor = Math.max(cursor, o1);
      const fake: FloorOpening = {
        id: op.id, type: op.type, x: 0, z: 0, width: op.width,
        angleDeg: seg.horiz ? 0 : 90, confidence: 1, notes: "",
      };
      if (op.type === "door") {
        const db = new MeshBuilder();
        doorInto(db, seg, o0, o1, op.sill + op.height, t, fake);
        openingParts.push({ name: `Door ${String(++doorN).padStart(2, "0")}`, b: db });
      } else {
        const gb = new MeshBuilder();
        const glassB = new MeshBuilder();
        windowInto(gb, glassB, seg, o0, o1, op.sill, op.sill + op.height, t);
        const n = String(++winN).padStart(2, "0");
        openingParts.push({ name: `Window ${n}`, b: gb, glass: glassB });
      }
    }
    segBoxInto(wb, seg, cursor, seg.a1, 0, H, p.wallColor, t);
    add(name, wb);
    for (const part of openingParts) {
      add(part.name, part.b);
      if (part.glass) add(`${part.name} glass`, part.glass);
    }
  }
  return parts;
}
function buildExportMeshes(p: Project): { meshes: ExportMesh[]; skipped: number } {
  const meshes: ExportMesh[] = buildArchitectureMeshes(p);
  let skipped = 0;
  const nameCount = new Map<string, number>();
  for (const o of p.objects) {
    if (!detailVisible(p, o)) continue;
    let data: Float32Array | null = null;
    let scale: [number, number, number] = [1, 1, 1];
    if (o.meshId) {
      data = meshCache.get(o.meshId) ?? null;
      const raw = o.meshRaw ?? meshRawSize.get(o.meshId);
      if (data && raw) scale = [o.w / raw[0], o.h / raw[1], o.d / raw[2]];
    } else {
      data = buildFurniture(o.kind as FurnitureKind, o.w, o.d, o.h, o.color, o.variant);
    }
    if (!data) { skipped++; continue; }
    const rot = (o.rot * Math.PI) / 180;
    const c = Math.cos(rot), sn = Math.sin(rot);
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i += 9) {
      const x = data[i]! * scale[0], y = data[i + 1]! * scale[1], z = data[i + 2]! * scale[2];
      out[i] = c * x + sn * z + o.x;
      out[i + 1] = y + (o.y ?? 0);
      out[i + 2] = -sn * x + c * z + o.z;
      const nx = data[i + 3]!, nz = data[i + 5]!;
      out[i + 3] = c * nx + sn * nz;
      out[i + 4] = data[i + 4]!;
      out[i + 5] = -sn * nx + c * nz;
      out[i + 6] = data[i + 6]!; out[i + 7] = data[i + 7]!; out[i + 8] = data[i + 8]!;
    }
    const seen = (nameCount.get(o.name) ?? 0) + 1;
    nameCount.set(o.name, seen);
    meshes.push({ name: seen > 1 ? `${o.name} ${seen}` : o.name, data: out });
  }
  return { meshes, skipped };
}

type ViewMode = "orbit" | "top" | "walk";
interface CanvasProps {
  project: Project;
  selectedId: string | null;
  view: ViewMode;
  snap: boolean;
  dollhouse: boolean;
  meshVersion: number;
  onSelect: (id: string | null) => void;
  onMoveCommit: (id: string, x: number, z: number, snappedWall: string | null) => void;
  onDropKind: (kind: string, x: number, z: number) => void;
  onToggleDoor: (id: string) => void;
  onDropFiles: (files: File[]) => void;
  screenshotRef: React.MutableRefObject<(() => void) | null>;
  walkCamRef?: React.MutableRefObject<{ x: number; z: number; yaw: number } | null>;
  focusTarget?: { x: number; z: number; dist: number; nonce: number } | null;
  onNudgeSelected?: (dx: number, dz: number) => void;
  onRotateSelected?: () => void;
}

function EditorCanvas(props: CanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hudRef = useRef<HTMLDivElement>(null);
  const fpsRef = useRef<HTMLSpanElement>(null);
  const stateRef = useRef(props);
  stateRef.current = props;
  const cam = useRef({ az: 0.65, el: 0.58, dist: 24, tx: 6, tz: 5, walkX: 1.6, walkZ: 8, yaw: -2.4, pitch: -0.03 });
  const drag = useRef<null | { mode: "obj" | "orbit" | "look" | "pan"; id?: string; offX: number; offZ: number; lx: number; ly: number; sx: number; sy: number; moved: boolean }>(null);
  const dragPos = useRef<{ id: string; x: number; z: number; wall: string | null } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef(0);
  const keys = useRef(new Set<string>());
  const shotFlag = useRef(false);
  const labelRefs = useRef(new Map<string, HTMLDivElement>());
  const badgeRefs = useRef(new Map<string, HTMLDivElement>());

  const roomKey = useMemo(() => JSON.stringify([
    props.project.roomW, props.project.roomD, props.project.roomH, props.project.wallColor,
    props.project.floorColor, props.project.openings, props.project.floor ?? null, props.dollhouse, props.view === "walk", props.project.details ?? "standard", props.project.wallDesign ?? null,
    props.project.objects.filter((o) => ["wc", "basin", "counter"].includes(o.kind)).length,
  ]), [props.project, props.dollhouse, props.view]);
  const roomGeom = useMemo(
    () => buildRoom(props.project, props.dollhouse, props.view === "walk"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roomKey],
  );
  // Wall collision rects cached per room shape — rebuilding them on
  // every pointermove was the drag lag on multi-room floors.
  const wallRects = useMemo(
    () => buildWallRects(props.project),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roomKey],
  );
  const wallRectsRef = useRef(wallRects); wallRectsRef.current = wallRects;
  useEffect(() => {
    const f = props.focusTarget;
    if (!f) return;
    cam.current.tx = f.x; cam.current.tz = f.z;
    cam.current.dist = f.dist; cam.current.el = 0.85;
  }, [props.focusTarget]);
  const geomCache = useRef(new Map<string, Float32Array>());
  const objGeom = useCallback((o: Obj): Float32Array | null => {
    if (o.meshId) return meshCache.get(o.meshId) ?? null;
    const key = `${o.kind}|${o.variant ?? ""}|${o.w.toFixed(3)}|${o.d.toFixed(3)}|${o.h.toFixed(3)}|${o.color}`;
    let g = geomCache.current.get(key);
    if (!g) {
      g = buildFurniture(o.kind as FurnitureKind, o.w, o.d, o.h, o.color, o.variant);
      if (geomCache.current.size > 120) geomCache.current.clear();
      geomCache.current.set(key, g);
    }
    return g;
  }, []);

  useEffect(() => {
    const p = stateRef.current.project;
    cam.current.tx = p.roomW / 2; cam.current.tz = p.roomD / 2;
    cam.current.dist = Math.max(p.roomW, p.roomD) * 1.38 + 5;
    cam.current.walkX = clamp(p.roomW - 1.6, 1, p.roomW - 1);
    cam.current.walkZ = clamp(p.roomD - 1.4, 1, p.roomD - 1);
    cam.current.yaw = Math.atan2(-(p.roomW / 2 - cam.current.walkX), -(p.roomD / 2 - cam.current.walkZ));
  }, [props.project.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const canvas = canvasRef.current!;
    let renderer: Renderer;
    try { renderer = new Renderer(canvas); } catch { return; }
    props.screenshotRef.current = () => { shotFlag.current = true; };
    let raf = 0; let last = performance.now(); let fpsEma = 60; let fpsAt = 0;
    const edges = boxEdges(); const plane = planeGeom();
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(0.05, (now - last) / 1000); last = now;
      if (dt > 0) fpsEma = fpsEma * 0.92 + (1 / Math.max(dt, 0.001)) * 0.08;
      if (now - fpsAt > 500 && fpsRef.current) { fpsRef.current.textContent = `${Math.round(Math.min(fpsEma, 240))} fps`; fpsAt = now; }
      if (document.hidden) return;
      const s = stateRef.current; const p = s.project; const c = cam.current;
      // walk keys
      if (s.view === "walk" && keys.current.size) {
        const sp = 6 * dt;
        const fwd = [-Math.sin(c.yaw), -Math.cos(c.yaw)];
        const right = [Math.cos(c.yaw), -Math.sin(c.yaw)];
        let mx = 0, mz = 0;
        if (keys.current.has("w") || keys.current.has("arrowup")) { mx += fwd[0]!; mz += fwd[1]!; }
        if (keys.current.has("s") || keys.current.has("arrowdown")) { mx -= fwd[0]!; mz -= fwd[1]!; }
        if (keys.current.has("a") || keys.current.has("arrowleft")) { mx -= right[0]!; mz -= right[1]!; }
        if (keys.current.has("d") || keys.current.has("arrowright")) { mx += right[0]!; mz += right[1]!; }
        const l = Math.hypot(mx, mz) || 1;
        c.walkX = clamp(c.walkX + (mx / l) * sp, 0.7, p.roomW - 0.7);
        c.walkZ = clamp(c.walkZ + (mz / l) * sp, 0.7, p.roomD - 0.7);
      }
      const aspect = renderer.resize();
      let eye: number[], center: number[], up = [0, 1, 0];
      if (s.view === "walk") {
        eye = [c.walkX, 5.5, c.walkZ];
        const dir = [Math.sin(c.yaw) * Math.cos(c.pitch) * -1, Math.sin(c.pitch), Math.cos(c.yaw) * Math.cos(c.pitch) * -1];
        center = [eye[0]! + dir[0]!, eye[1]! + dir[1]!, eye[2]! + dir[2]!];
      } else if (s.view === "top") {
        eye = [c.tx, c.dist, c.tz + 0.01];
        center = [c.tx, 0, c.tz];
        up = [0, 0, -1];
      } else {
        eye = [
          c.tx + c.dist * Math.sin(c.az) * Math.cos(c.el),
          Math.max(1.2, c.dist * Math.sin(c.el)),
          c.tz + c.dist * Math.cos(c.az) * Math.cos(c.el),
        ];
        center = [c.tx, 1.2, c.tz];
      }
      const vp = matMultiply(matPerspective(s.view === "walk" ? 1.15 : 0.82, aspect, 0.1, 220), matLookAt(eye, center, up));
      const items: DrawItem[] = [];
      items.push({ key: `room|${roomKeyRef.current}`, data: roomGeomRef.current.main, matrix: matModel(0, 0, 0, 0) });
      items.push({ key: `lines|${roomKeyRef.current}`, data: roomGeomRef.current.lines, matrix: matModel(0, 0, 0, 0), mode: "lines", flat: true, alpha: 0.55 });
      for (const o of p.objects) {
        if (!detailVisible(p, o)) continue;
        const dp = dragPos.current && dragPos.current.id === o.id ? dragPos.current : null;
        const x = dp ? dp.x : o.x, z = dp ? dp.z : o.z;
        const rot = (o.rot * Math.PI) / 180;
        const [hx, hz] = objHalfExtents(o);
        if (o.kind !== "rug" && (o.y ?? 0) < 0.5) {
          // layered contact shadow (soft edge) under the sun shadow map
          items.push({ key: "blobshadow", data: plane, matrix: matModel(x, 0.04, z, rot, hx * 2.5, 1, hz * 2.5), alpha: 0.10, flat: true });
          items.push({ key: "blobshadow", data: plane, matrix: matModel(x, 0.045, z, rot, hx * 2.28, 1, hz * 2.28), alpha: 0.13, flat: true });
          items.push({ key: "blobshadow", data: plane, matrix: matModel(x, 0.05, z, rot, hx * 2.08, 1, hz * 2.08), alpha: 0.16, flat: true });
        }
        const g = objGeom(o);
        if (g) {
          const raw = o.meshRaw ?? (o.meshId ? meshRawSize.get(o.meshId) : undefined);
          const scale: [number, number, number] = o.meshId && raw
            ? [o.w / raw[0], o.h / raw[1], o.d / raw[2]]
            : [1, 1, 1];
          items.push({
            key: o.meshId ? `mesh|${o.meshId}` : `obj|${o.kind}|${o.variant ?? ""}|${o.w.toFixed(3)}|${o.d.toFixed(3)}|${o.h.toFixed(3)}|${o.color}`,
            data: g, matrix: matModel(x, o.y ?? 0, z, rot, scale[0], scale[1], scale[2]),
          });
        } else {
          // imported mesh not loaded yet: honest proxy box
          const proxy = buildFurniture("chair", o.w, o.d, o.h, "#54626e");
          items.push({ key: `proxy|${o.id}|${o.w}|${o.d}|${o.h}`, data: proxy, matrix: matModel(x, o.y ?? 0, z, rot) });
        }
        if (s.selectedId === o.id) {
          items.push({ key: "selbox", data: edges, matrix: matModel(x, (o.y ?? 0) + 0.02, z, rot, o.w + 0.16, o.h + 0.1, o.d + 0.16), mode: "lines", flat: true });
        }
      }
      if (roomGeomRef.current.flat.length) {
        items.push({ key: `flat|${roomKeyRef.current}`, data: roomGeomRef.current.flat, matrix: matModel(0, 0, 0, 0), flat: true });
      }
      if (roomGeomRef.current.ceiling.length) {
        items.push({ key: `ceiling|${roomKeyRef.current}`, data: roomGeomRef.current.ceiling, matrix: matModel(0, 0, 0, 0), noShadow: true });
      }
      if (roomGeomRef.current.glass.length) {
        items.push({ key: `glass|${roomKeyRef.current}`, data: roomGeomRef.current.glass, matrix: matModel(0, 0, 0, 0), alpha: 0.30, glass: true });
      }
      renderer.draw(items, vp, eye, s.view === "walk" ? [0.20, 0.18, 0.16] : [0.043, 0.059, 0.078], {
        center: [p.roomW / 2, p.roomD / 2],
        radius: Math.hypot(p.roomW, p.roomD) / 2 + 2,
        ceilingY: p.roomH,
        points: sceneLights(p, eye),
        indoor: s.view === "walk",
        shadowSize: 1024,
        exposure: 1.0,
      });
      // room name labels (multi-room floors), projected each frame
      if (p.floor) {
        const rect = canvas.getBoundingClientRect();
        for (const r of p.floor.rooms) {
          const el = labelRefs.current.get(r.id);
          if (!el) continue;
          if (s.view === "walk") { el.style.display = "none"; continue; }
          const pt = [r.labelX ?? r.x + r.w / 2, 0.4, r.labelZ ?? r.z + r.d / 2];
          const cx = vp[0]! * pt[0]! + vp[4]! * pt[1]! + vp[8]! * pt[2]! + vp[12]!;
          const cy = vp[1]! * pt[0]! + vp[5]! * pt[1]! + vp[9]! * pt[2]! + vp[13]!;
          const cw = vp[3]! * pt[0]! + vp[7]! * pt[1]! + vp[11]! * pt[2]! + vp[15]!;
          if (cw <= 0.1) { el.style.display = "none"; continue; }
          const sx = ((cx / cw) * 0.5 + 0.5) * rect.width;
          const sy = (0.5 - (cy / cw) * 0.5) * rect.height;
          if (sx < -60 || sy < -30 || sx > rect.width + 60 || sy > rect.height + 30) { el.style.display = "none"; continue; }
          el.style.display = "block";
          el.style.transform = `translate(-50%,-50%) translate(${sx.toFixed(1)}px,${sy.toFixed(1)}px)`;
        }
      }
      // reference badges: small thumbnail chip above every object that
      // has a reference photo, so the designer sees what is covered
      {
        const rect = canvas.getBoundingClientRect();
        for (const o of p.objects) {
          if (!o.refImage) continue;
          const el = badgeRefs.current.get(o.id);
          if (!el) continue;
          if (!detailVisible(p, o)) { el.style.display = "none"; continue; }
          const pt = [o.x, (o.y ?? 0) + o.h + 0.35, o.z];
          const cx = vp[0]! * pt[0]! + vp[4]! * pt[1]! + vp[8]! * pt[2]! + vp[12]!;
          const cy = vp[1]! * pt[0]! + vp[5]! * pt[1]! + vp[9]! * pt[2]! + vp[13]!;
          const cw = vp[3]! * pt[0]! + vp[7]! * pt[1]! + vp[11]! * pt[2]! + vp[15]!;
          if (cw <= 0.1) { el.style.display = "none"; continue; }
          const sx = ((cx / cw) * 0.5 + 0.5) * rect.width;
          const sy = (0.5 - (cy / cw) * 0.5) * rect.height;
          if (sx < -40 || sy < -40 || sx > rect.width + 40 || sy > rect.height + 40) { el.style.display = "none"; continue; }
          el.style.display = "flex";
          el.style.transform = `translate(-50%,-100%) translate(${sx.toFixed(1)}px,${sy.toFixed(1)}px)`;
        }
      }
      if (shotFlag.current) {
        shotFlag.current = false;
        const a = document.createElement("a");
        a.href = canvas.toDataURL("image/png");
        a.download = `${p.name.replace(/\s+/g, "-").toLowerCase()}-view.png`;
        a.click();
      }
      // store camera for picking
      pickRef.current = { eye, center, up, aspect, view: s.view };
      if (s.walkCamRef) s.walkCamRef.current = { x: c.walkX, z: c.walkZ, yaw: c.yaw };
    };
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); renderer.dispose(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const roomGeomRef = useRef(roomGeom); roomGeomRef.current = roomGeom;
  const roomKeyRef = useRef(roomKey); roomKeyRef.current = roomKey;
  const pickRef = useRef<{ eye: number[]; center: number[]; up: number[]; aspect: number; view: ViewMode } | null>(null);

  const rayFromEvent = (e: React.PointerEvent | React.DragEvent): { origin: number[]; dir: number[] } | null => {
    const canvas = canvasRef.current!; const pick = pickRef.current;
    if (!pick) return null;
    const rect = canvas.getBoundingClientRect();
    const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((e.clientY - rect.top) / rect.height) * 2;
    const fwd = norm3([pick.center[0]! - pick.eye[0]!, pick.center[1]! - pick.eye[1]!, pick.center[2]! - pick.eye[2]!]);
    const right = norm3(cross3(fwd, pick.up));
    const up2 = cross3(right, fwd);
    const tan = Math.tan((pick.view === "walk" ? 1.15 : 0.82) / 2);
    const dir = norm3([
      fwd[0]! + right[0]! * ndcX * tan * pick.aspect + up2[0]! * ndcY * tan,
      fwd[1]! + right[1]! * ndcX * tan * pick.aspect + up2[1]! * ndcY * tan,
      fwd[2]! + right[2]! * ndcX * tan * pick.aspect + up2[2]! * ndcY * tan,
    ]);
    return { origin: pick.eye, dir };
  };
  // Point on the horizontal plane at height y (object base height when
  // dragging, so Walk-view drags do not jump to the floor far away).
  const floorPoint = (e: React.PointerEvent | React.DragEvent, y = 0): [number, number] | null => {
    const ray = rayFromEvent(e); if (!ray) return null;
    if (Math.abs(ray.dir[1]!) < 0.04) return null;
    const t = (y - ray.origin[1]!) / ray.dir[1]!;
    if (t < 0 || t > 160) return null;
    return [ray.origin[0]! + ray.dir[0]! * t, ray.origin[2]! + ray.dir[2]! * t];
  };
  /* Exact picking: ray vs the object's actual triangles (local space),
     so clicking a bedside lamp, cushion, curtain fold or fan blade
     selects THAT piece — not the bed/sofa behind it. Imported meshes
     over 60k triangles fall back to their bounding box for speed. */
  const pickObject = (e: React.PointerEvent): Obj | null => {
    const ray = rayFromEvent(e); if (!ray) return null;
    const p = stateRef.current.project;
    let best: Obj | null = null; let bestT = Infinity;
    for (const o of p.objects) {
      if (!detailVisible(p, o)) continue;
      const rot = (-o.rot * Math.PI) / 180;
      const cos = Math.cos(rot), sin = Math.sin(rot);
      const ox = ray.origin[0]! - o.x, oz = ray.origin[2]! - o.z;
      const lo = [ox * cos - oz * sin, ray.origin[1]! - (o.y ?? 0), ox * sin + oz * cos];
      const ld = [
        ray.dir[0]! * cos - ray.dir[2]! * sin,
        ray.dir[1]!,
        ray.dir[0]! * sin + ray.dir[2]! * cos,
      ];
      // quick bounding-box reject / fallback distance
      const raw = o.meshRaw ?? (o.meshId ? meshRawSize.get(o.meshId) : undefined);
      const scale: [number, number, number] = o.meshId && raw
        ? [o.w / raw[0], o.h / raw[1], o.d / raw[2]] : [1, 1, 1];
      const mins = [-o.w / 2, 0, -o.d / 2], maxs = [o.w / 2, Math.max(o.h, 0.3), o.d / 2];
      let tmin = 0, tmax = Infinity, ok = true;
      for (let i = 0; i < 3; i++) {
        if (Math.abs(ld[i]!) < 1e-8) { if (lo[i]! < mins[i]! || lo[i]! > maxs[i]!) { ok = false; break; } }
        else {
          let t1 = (mins[i]! - lo[i]!) / ld[i]!, t2 = (maxs[i]! - lo[i]!) / ld[i]!;
          if (t1 > t2) [t1, t2] = [t2, t1];
          tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
          if (tmin > tmax) { ok = false; break; }
        }
      }
      if (!ok || tmin >= bestT) continue;
      const geom = objGeom(o);
      if (!geom || geom.length / 27 > 60000) {
        if (tmin < bestT) { bestT = tmin; best = o; }
        continue;
      }
      // ray into geometry-local space (undo mesh auto-fit scale)
      const go = [lo[0]! / scale[0], lo[1]! / scale[1], lo[2]! / scale[2]];
      const gd = [ld[0]! / scale[0], ld[1]! / scale[1], ld[2]! / scale[2]];
      let hitT = Infinity;
      for (let i = 0; i + 26 < geom.length; i += 27) {
        const ax = geom[i]!, ay = geom[i + 1]!, az = geom[i + 2]!;
        const e1x = geom[i + 9]! - ax, e1y = geom[i + 10]! - ay, e1z = geom[i + 11]! - az;
        const e2x = geom[i + 18]! - ax, e2y = geom[i + 19]! - ay, e2z = geom[i + 20]! - az;
        const px = gd[1]! * e2z - gd[2]! * e2y;
        const py = gd[2]! * e2x - gd[0]! * e2z;
        const pz = gd[0]! * e2y - gd[1]! * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-10) continue;
        const inv = 1 / det;
        const tx = go[0]! - ax, ty = go[1]! - ay, tz = go[2]! - az;
        const u = (tx * px + ty * py + tz * pz) * inv;
        if (u < -0.02 || u > 1.02) continue;
        const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
        const v = (gd[0]! * qx + gd[1]! * qy + gd[2]! * qz) * inv;
        if (v < -0.02 || u + v > 1.02) continue;
        const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (t > 0 && t < hitT) hitT = t;
      }
      if (hitT < bestT) { bestT = hitT; best = o; }
    }
    if (best) return best;
    // Small things (lamp stem, cushion, vase) are hard to hit exactly:
    // fall back to a slightly padded bounding box, nearest first.
    for (const o of p.objects) {
      if (!detailVisible(p, o)) continue;
      const pad = Math.max(0.16, 0.34 - Math.min(o.w, o.d));
      const rot = (-o.rot * Math.PI) / 180;
      const cos = Math.cos(rot), sin = Math.sin(rot);
      const ox = ray.origin[0]! - o.x, oz = ray.origin[2]! - o.z;
      const lo = [ox * cos - oz * sin, ray.origin[1]! - (o.y ?? 0), ox * sin + oz * cos];
      const ld = [ray.dir[0]! * cos - ray.dir[2]! * sin, ray.dir[1]!, ray.dir[0]! * sin + ray.dir[2]! * cos];
      const mins = [-o.w / 2 - pad, -pad, -o.d / 2 - pad];
      const maxs = [o.w / 2 + pad, Math.max(o.h, 0.3) + pad, o.d / 2 + pad];
      let tmin = 0, tmax = Infinity, ok = true;
      for (let i = 0; i < 3; i++) {
        if (Math.abs(ld[i]!) < 1e-8) { if (lo[i]! < mins[i]! || lo[i]! > maxs[i]!) { ok = false; break; } }
        else {
          let t1 = (mins[i]! - lo[i]!) / ld[i]!, t2 = (maxs[i]! - lo[i]!) / ld[i]!;
          if (t1 > t2) [t1, t2] = [t2, t1];
          tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
          if (tmin > tmax) { ok = false; break; }
        }
      }
      if (ok && tmin < bestT) { bestT = tmin; best = o; }
    }
    return best;
  };
  const setHud = (text: string) => { if (hudRef.current) hudRef.current.textContent = text; };

  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      drag.current = null; dragPos.current = null;
      return;
    }
    const s = stateRef.current;
    {
      // Furniture is selectable/draggable in every view, Walk included.
      const hit = pickObject(e);
      if (hit) {
        s.onSelect(hit.id);
        const fp = floorPoint(e, Math.min(hit.y ?? 0, 3));
        drag.current = { mode: "obj", id: hit.id, offX: fp ? fp[0] - hit.x : 0, offZ: fp ? fp[1] - hit.z : 0, lx: e.clientX, ly: e.clientY, sx: e.clientX, sy: e.clientY, moved: false };
        dragPos.current = { id: hit.id, x: hit.x, z: hit.z, wall: null };
        return;
      }
      if (s.view !== "walk") s.onSelect(null);
    }
    drag.current = {
      mode: s.view === "walk" ? "look" : s.view === "top" ? "pan" : "orbit",
      offX: 0, offZ: 0, lx: e.clientX, ly: e.clientY, sx: e.clientX, sy: e.clientY, moved: false,
    };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      if (pinch.current > 0) cam.current.dist = clamp(cam.current.dist * (pinch.current / d), 6, 160);
      pinch.current = d;
      return;
    }
    const dr = drag.current; if (!dr) return;
    const dx = e.clientX - dr.lx, dy = e.clientY - dr.ly;
    dr.lx = e.clientX; dr.ly = e.clientY;
    // 5px threshold: a tap selects, it never nudges the object.
    if (!dr.moved && Math.hypot(e.clientX - dr.sx, e.clientY - dr.sy) < 5) return;
    dr.moved = true;
    const s = stateRef.current; const p = s.project; const c = cam.current;
    if (dr.mode === "obj" && dr.id) {
      const o = p.objects.find((x) => x.id === dr.id); if (!o) return;
      const fp = floorPoint(e, Math.min(o.y ?? 0, 3)); if (!fp) return;
      let nx = clamp(fp[0] - dr.offX, -2, p.roomW + 2);
      let nz = clamp(fp[1] - dr.offZ, -2, p.roomD + 2);
      const walls = wallRectsRef.current;
      if (s.snap) {
        const snapped = snapToWalls(o, { x: nx, z: nz }, walls, 0.65);
        const movedSnap = Math.abs(snapped.x - nx) > 0.001 || Math.abs(snapped.z - nz) > 0.001;
        nx = snapped.x; nz = snapped.z;
        if (!movedSnap) { nx = Math.round(nx * 12) / 12; nz = Math.round(nz * 12) / 12; }
      }
      // swept from the last drag position: stops flush at walls,
      // slides along them, never tunnels or penetrates
      const from = dragPos.current && dragPos.current.id === o.id
        ? { x: dragPos.current.x, z: dragPos.current.z }
        : { x: o.x, z: o.z };
      const res = sweepMove(o, from, { x: nx, z: nz }, walls);
      nx = res.x; nz = res.z;
      const near = nearestWallGap({ ...o, x: nx, z: nz }, walls);
      const wall = near && near.gapFt <= 2 / 304.8 ? near.label : null;
      dragPos.current = { id: o.id, x: nx, z: nz, wall };
      const bb = aabbOf({ ...o, x: nx, z: nz });
      const swingHit = o.kind !== "rug" && (p.floor?.openings ?? []).some((op) => {
        const sr = doorSwingRect(op);
        return sr !== null && rectsOverlap(objRect({ ...o, x: nx, z: nz }), sr, -0.05);
      });
      const overlapHit = o.kind !== "rug" && p.objects.some((other) =>
        other.id !== o.id && other.kind !== "rug"
        && rectsOverlap(objRect({ ...o, x: nx, z: nz }), objRect(other), -0.02));
      setHud(
        `${o.name}  ${fmtFt(o.w)} × ${fmtFt(o.d)} · gap L ${fmtFt(Math.max(0, bb.x0))} · R ${fmtFt(Math.max(0, p.roomW - bb.x1))} · back ${fmtFt(Math.max(0, bb.z0))} · front ${fmtFt(Math.max(0, p.roomD - bb.z1))}${wall ? ` · flush: ${wall}` : ""}${swingHit ? " · ⚠ in door swing" : ""}${overlapHit ? " · ⚠ overlaps furniture" : ""}`,
      );
    } else if (dr.mode === "orbit") {
      c.az -= dx * 0.006; c.el = clamp(c.el + dy * 0.005, 0.12, 1.45);
    } else if (dr.mode === "look") {
      c.yaw -= dx * 0.005; c.pitch = clamp(c.pitch - dy * 0.004, -0.9, 0.9);
    } else if (dr.mode === "pan") {
      const scale = c.dist / 700;
      c.tx = clamp(c.tx - dx * scale, -4, p.roomW + 4);
      c.tz = clamp(c.tz - dy * scale, -4, p.roomD + 4);
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    const dr = drag.current;
    if (dr?.mode === "obj" && dr.id && dr.moved && dragPos.current) {
      const dp = dragPos.current;
      stateRef.current.onMoveCommit(dp.id, dp.x, dp.z, dp.wall);
      setHud(dp.wall ? `Snapped to ${dp.wall}` : "");
    } else if (dr && !dr.moved) {
      // tap (not drag) near a door leaf toggles it open/closed
      const fp = floorPoint(e);
      const doors = stateRef.current.project.floor?.openings.filter((o) => o.type === "door") ?? [];
      if (fp && doors.length) {
        let best: FloorOpening | null = null; let bestD = Infinity;
        for (const o of doors) {
          const d = Math.hypot(fp[0] - o.x, fp[1] - o.z);
          if (d < bestD) { bestD = d; best = o; }
        }
        if (best && bestD < Math.max(1.1, best.width * 0.75)) {
          stateRef.current.onToggleDoor(best.id);
          setHud((best.openDeg ?? 0) > 4 ? "Door closed" : "Door opened");
        }
      }
    }
    drag.current = null; dragPos.current = null;
  };

  useEffect(() => {
    const down = (e: KeyboardEvent) => keys.current.add(e.key.toLowerCase());
    const up = (e: KeyboardEvent) => keys.current.delete(e.key.toLowerCase());
    window.addEventListener("keydown", down); window.addEventListener("keyup", up);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); };
  }, []);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#0b0f14]">
      <canvas
        ref={canvasRef} className="editor-canvas" aria-label="3D room editor canvas"
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
        onWheel={(e) => { cam.current.dist = clamp(cam.current.dist * (e.deltaY > 0 ? 1.09 : 0.92), 6, 160); }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const kind = e.dataTransfer.getData("application/x-furniture");
          if (kind) {
            const fp = floorPoint(e);
            const p = stateRef.current.project;
            props.onDropKind(kind, fp ? fp[0] : p.roomW / 2, fp ? fp[1] : p.roomD / 2);
            return;
          }
          const files = Array.from(e.dataTransfer.files);
          if (files.length) props.onDropFiles(files);
        }}
      />
      <div className="pointer-events-none absolute left-2 top-2 flex items-center gap-2">
        <span ref={fpsRef} className="mono rounded bg-black/55 px-2 py-1 text-[11px] text-cyan-200">— fps</span>
        <span className="mono rounded bg-black/55 px-2 py-1 text-[11px] text-slate-300">
          {fmtFt(props.project.roomW)} × {fmtFt(props.project.roomD)} × {fmtFt(props.project.roomH)}
        </span>
      </div>
      {props.project.floor?.rooms.map((r) => (
        <div key={r.id} ref={(el) => { if (el) labelRefs.current.set(r.id, el); else labelRefs.current.delete(r.id); }}
          className="pointer-events-none absolute left-0 top-0 whitespace-nowrap rounded bg-black/55 px-1.5 py-0.5 text-center">
          <span className="block text-[10px] font-bold leading-tight text-cyan-100">{r.name}</span>
          <span className="mono block text-[9px] leading-tight text-slate-300">{fmtFt(r.clearW ?? r.w)} × {fmtFt(r.clearD ?? r.d)}</span>
          {r.labelW !== null && r.labelD !== null
            && (Math.abs((r.clearW ?? r.w) - r.labelW) > 0.2 || Math.abs((r.clearD ?? r.d) - r.labelD) > 0.2) && (
            <span className="mono block text-[9px] font-bold leading-tight text-amber-300">printed {fmtFt(r.labelW)} × {fmtFt(r.labelD)}</span>
          )}
        </div>
      ))}
      {props.project.objects.filter((o) => o.refImage).map((o) => (
        <div key={`badge-${o.id}`} ref={(el) => { if (el) badgeRefs.current.set(o.id, el); else badgeRefs.current.delete(o.id); }}
          className="pointer-events-none absolute left-0 top-0 items-center gap-1 rounded-full border border-cyan-300/70 bg-black/70 py-0.5 pl-0.5 pr-2">
          <img src={o.refImage} alt="" className="h-5 w-5 rounded-full object-cover" />
          <span className="text-[9px] font-extrabold tracking-wide text-cyan-200">REF</span>
        </div>
      ))}
      <div ref={hudRef} aria-live="polite" className="mono pointer-events-none absolute bottom-2 left-1/2 w-max max-w-[96%] -translate-x-1/2 truncate rounded bg-black/65 px-3 py-1.5 text-[11px] text-cyan-100 empty:hidden" />
      {props.selectedId && props.onNudgeSelected && (
        <div className="absolute bottom-12 left-3 flex items-center gap-1" role="group" aria-label="Move selected object">
          <button type="button" aria-label="Move selected object left" onClick={() => props.onNudgeSelected!(-0.25, 0)}
            className="h-11 w-11 rounded-lg bg-black/65 text-lg text-cyan-100 active:bg-cyan-700">←</button>
          <button type="button" aria-label="Move selected object back" onClick={() => props.onNudgeSelected!(0, -0.25)}
            className="h-11 w-11 rounded-lg bg-black/65 text-lg text-cyan-100 active:bg-cyan-700">↑</button>
          <button type="button" aria-label="Move selected object front" onClick={() => props.onNudgeSelected!(0, 0.25)}
            className="h-11 w-11 rounded-lg bg-black/65 text-lg text-cyan-100 active:bg-cyan-700">↓</button>
          <button type="button" aria-label="Move selected object right" onClick={() => props.onNudgeSelected!(0.25, 0)}
            className="h-11 w-11 rounded-lg bg-black/65 text-lg text-cyan-100 active:bg-cyan-700">→</button>
          {props.onRotateSelected && (
            <button type="button" aria-label="Rotate selected object 15 degrees" onClick={props.onRotateSelected}
              className="h-11 w-11 rounded-lg bg-black/65 text-lg text-amber-200 active:bg-amber-700">⟳</button>
          )}
        </div>
      )}
      {props.view === "walk" && (
        <div className="absolute bottom-12 right-3 grid grid-cols-3 gap-1">
          <span />
          <WalkBtn label="Walk forward" k="w" keys={keys}>↑</WalkBtn>
          <span />
          <WalkBtn label="Walk left" k="a" keys={keys}>←</WalkBtn>
          <WalkBtn label="Walk back" k="s" keys={keys}>↓</WalkBtn>
          <WalkBtn label="Walk right" k="d" keys={keys}>→</WalkBtn>
        </div>
      )}
      <div className="pointer-events-none absolute bottom-2 right-2 hidden text-[11px] text-slate-400 md:block">
        {props.view === "walk" ? "Tap furniture to edit · tap door to open/close · drag empty space to look · WASD to walk" : "Drag object to move · tap door to open/close · drag empty space to orbit · scroll to zoom"}
      </div>
    </div>
  );
}
function WalkBtn({ label, k, keys, children }: { label: string; k: string; keys: React.MutableRefObject<Set<string>>; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label}
      className="h-11 w-11 rounded-lg bg-black/60 text-lg text-cyan-100 active:bg-cyan-700"
      onPointerDown={() => keys.current.add(k)} onPointerUp={() => keys.current.delete(k)} onPointerLeave={() => keys.current.delete(k)}>
      {children}
    </button>
  );
}

/* ================= shared UI ================= */
function DimInput({ label, value, onCommit, small, allowZero }: { label: string; value: number; onCommit: (ft: number) => void; small?: boolean; allowZero?: boolean }) {
  // text is local only while editing; otherwise the field always shows
  // the real (possibly wall-clamped) value
  const [editing, setEditing] = useState<string | null>(null);
  const [err, setErr] = useState(false);
  const text = editing ?? fmtFt(value);
  const commit = () => {
    const v = parseDim(text);
    setEditing(null);
    if (v === null || (v < 0 && !allowZero) || (v === 0 && !allowZero) || v > 80) { setErr(true); return; }
    setErr(false); onCommit(v);
  };
  return (
    <label className="block">
      <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">{label}</span>
      <input aria-label={label} value={text}
        onChange={(e) => setEditing(e.target.value)}
        onFocus={() => setEditing(fmtFt(value))}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        className={`mono w-full rounded-lg border bg-[#0d141c] px-2 ${small ? "py-1.5 text-[13px]" : "py-2 text-sm"} ${err ? "border-red-400" : "border-[var(--border)]"}`} />
      {err && <span className="text-[11px] text-red-300">Type like 5'6" or 1676mm</span>}
    </label>
  );
}
function Btn({ children, onClick, kind = "ghost", label, disabled }: {
  children: React.ReactNode; onClick?: () => void; kind?: "primary" | "ghost" | "danger" | "amber"; label?: string; disabled?: boolean;
}) {
  const cls = kind === "primary" ? "bg-[var(--accent)] text-[var(--on-accent)] font-bold"
    : kind === "danger" ? "bg-red-500/15 text-red-300 border border-red-500/40"
    : kind === "amber" ? "bg-amber-500/15 text-amber-200 border border-amber-500/40"
    : "bg-[var(--surface2)] text-[var(--text)] border border-[var(--border)]";
  return (
    <button type="button" aria-label={label} disabled={disabled} onClick={onClick}
      className={`rounded-lg px-3 py-2 text-sm transition active:scale-[0.98] disabled:opacity-40 ${cls}`}>
      {children}
    </button>
  );
}
function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 sm:items-center sm:p-4" role="dialog" aria-label={title}>
      <div className={`max-h-[92dvh] w-full overflow-y-auto rounded-t-2xl border border-[var(--border)] bg-[var(--surface)] p-4 pb-safe sm:rounded-2xl ${wide ? "sm:max-w-2xl" : "sm:max-w-md"}`}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-bold">{title}</h2>
          <button type="button" aria-label="Close" onClick={onClose} className="h-9 w-9 rounded-lg bg-[var(--surface2)] text-lg">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}
function Swatches({ colors, value, onPick, label }: { colors: string[]; value: string; onPick: (c: string) => void; label: string }) {
  return (
    <div>
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">{label}</div>
      <div className="flex flex-wrap items-center gap-1.5">
        {colors.map((c) => (
          <button key={c} type="button" aria-label={`${label} ${c}`} onClick={() => onPick(c)}
            className={`h-8 w-8 rounded-lg border-2 ${value === c ? "border-cyan-300" : "border-white/15"}`} style={{ background: c }} />
        ))}
        <input type="color" aria-label={`${label} custom color`} value={value} onChange={(e) => onPick(e.target.value)}
          className="h-8 w-10 cursor-pointer rounded-lg border border-[var(--border)] bg-transparent" />
      </div>
    </div>
  );
}

/* ================= sign-in / account ================= */
function LockScreen({ onSignIn }: {
  onSignIn: (a: Account, token: string, serverProjects: PilotServerProject[]) => void;
}) {
  const [name, setName] = useState("");
  const [pin, setPin] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    if (!name.trim()) { setErr("Enter your name."); return; }
    if (!/^\d{4}$/.test(pin)) {
      setErr("Name or PIN is wrong. Check both and try again.");
      setPin(""); return;
    }
    // Only Darshit / Neel exist as sign-ins; the PIN is checked on the
    // server and the client never sees it. Any other name fails the
    // same generic way.
    setBusy(true); setErr("");
    try {
      const res = await api.pilotLogin({ name: name.trim(), pin });
      if (res.ok && res.token && res.userId && res.name) {
        onSignIn(
          { id: res.userId, name: res.name, mobile: "", pilot: true },
          res.token, res.projects,
        );
        return;
      }
      setErr(res.error ?? "Name or PIN is wrong. Check both and try again.");
      setPin("");
    } catch {
      setErr("Sign-in could not reach the server. Check your connection and try again.");
    } finally { setBusy(false); }
  };
  return (
    <div className="blueprint min-h-dvh bg-[var(--bg)]">
      <div className="mx-auto grid min-h-dvh max-w-5xl items-center gap-6 px-4 py-8 md:grid-cols-2">
        <div>
          <div className="mono text-xs font-semibold uppercase tracking-[0.25em] text-cyan-300">Interior Builder · V1 prototype</div>
          <h1 className="mt-3 text-3xl font-extrabold leading-tight sm:text-4xl">2D plan → editable 3D room.<br />Game-easy, inch-accurate.</h1>
          <ul className="mt-5 space-y-2 text-sm text-slate-300">
            <li>▸ Upload a plan — every room, size, door &amp; window is read and overlaid for your check</li>
            <li>▸ Drag-drop furniture with wall snap + exact ft/inch sizes</li>
            <li>▸ Import your own GLB / OBJ / FBX / DAE chair, bed, decor</li>
            <li>▸ Unlimited interiors — make as many as you want, no credit limit</li>
          </ul>
          <svg viewBox="0 0 320 220" className="mt-6 w-full max-w-sm" role="img" aria-label="Sample bedroom plan sketch">
            <rect x="20" y="20" width="280" height="180" fill="none" stroke="#22d3ee" strokeWidth="5" />
            <rect x="120" y="14" width="80" height="12" fill="#0b0f14" stroke="#7dd3fc" strokeWidth="2" />
            <rect x="215" y="194" width="55" height="12" fill="#0b0f14" stroke="#f59e0b" strokeWidth="2" />
            <rect x="95" y="30" width="130" height="95" fill="rgba(34,211,238,.12)" stroke="#22d3ee" />
            <rect x="105" y="36" width="48" height="26" fill="none" stroke="#e6edf3" />
            <rect x="167" y="36" width="48" height="26" fill="none" stroke="#e6edf3" />
            <rect x="28" y="60" width="34" height="120" fill="rgba(245,158,11,.15)" stroke="#f59e0b" />
            <rect x="110" y="168" width="110" height="24" fill="rgba(52,211,153,.14)" stroke="#34d399" />
            <text x="160" y="12" fill="#7dd3fc" fontSize="11" textAnchor="middle" fontFamily="monospace">WINDOW 5'0"</text>
            <text x="160" y="215" fill="#8b9bab" fontSize="11" textAnchor="middle" fontFamily="monospace">BEDROOM 12'0" × 10'6"</text>
          </svg>
        </div>
        <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
          <h2 className="text-xl font-bold">Sign in</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Enter your name and your 4-digit PIN. Only Darshit and Neel have a sign-in. Your projects stay in your own workspace — unlimited interiors.
          </p>
          <div className="mt-4 space-y-3">
            <label className="block"><span className="mb-1 block text-xs font-semibold text-[var(--dim)]">SIGN-IN NAME</span>
              <input {...FIELDS.saveProject.name} aria-label="Sign-in name" value={name} autoComplete="username"
                onChange={(e) => setName(e.target.value)} placeholder="Your name"
                onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
                className="w-full rounded-lg border border-[var(--border)] bg-[#0d141c] px-3 py-2.5" /></label>
            <label className="block"><span className="mb-1 block text-xs font-semibold text-[var(--dim)]">PIN</span>
              <input aria-label="PIN" value={pin} inputMode="numeric" type="password" maxLength={4} autoComplete="current-password"
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
                onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
                placeholder="••••" className="mono w-full rounded-lg border border-[var(--border)] bg-[#0d141c] px-3 py-3 text-center text-2xl tracking-[0.6em]" /></label>
            {err && <p role="alert" className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-300">{err}</p>}
            <button type="button" onClick={() => void submit()} disabled={busy} className="w-full rounded-lg bg-[var(--accent)] py-3 font-bold text-[var(--on-accent)] active:scale-[0.99] disabled:opacity-60">
              {busy ? "Signing in…" : "Sign in"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ================= guide ================= */
function GuideModal({ ext, onClose }: { ext?: string; onClose: () => void }) {
  return (
    <Modal title="SketchUp / 3ds Max / AutoCAD file guide" onClose={onClose} wide>
      {ext && <p className="mb-3 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
        A <b>.{ext}</b> file cannot open directly in a browser — that is a format limit, not your mistake. Export it once like below, then upload the exported file. It will work exactly like a normal plan / library furniture.
      </p>}
      <div className="space-y-4 text-sm leading-relaxed">
        <section>
          <h3 className="font-bold text-cyan-200">2D plan from SketchUp (.skp)</h3>
          <ol className="mt-1 list-decimal space-y-1 pl-5 text-slate-300">
            <li>Open the plan view (Top view, parallel projection) so the full floor plan is visible with dimensions.</li>
            <li><b>File → Export → 2D Graphic → PDF</b> — then upload that PDF in <b>2D plan → 3D floor</b>. Multi-page PDF is fine: you pick the plan page.</li>
            <li>No PDF option? Export <b>PNG / JPG</b> at the largest size, or save the drawing as <b>DXF</b> (Pro) and upload the DXF.</li>
          </ol>
        </section>
        <section>
          <h3 className="font-bold text-cyan-200">3D model from SketchUp (.skp)</h3>
          <ol className="mt-1 list-decimal space-y-1 pl-5 text-slate-300">
            <li>Select the chair / object.</li>
            <li><b>File → Export → 3D Model → DAE</b> (works in Go/Pro) or <b>GLB</b> (Pro). DAE import is supported here.</li>
            <li>SketchUp Free only exports SKP/STL/PNG — use the web exporter or upgrade path; STL loses color.</li>
            <li>Drag the exported DAE/GLB file into the editor, confirm its real size, place it.</li>
          </ol>
        </section>
        <section>
          <h3 className="font-bold text-cyan-200">2D plan from AutoCAD (.dwg)</h3>
          <p className="mt-1 text-slate-300"><b>File → Save As → DXF</b> (ASCII) and upload the DXF, or <b>Plot → PDF</b> and upload the PDF. Both open in 2D plan → 3D floor. DWG itself is a closed binary format and cannot be read in a browser.</p>
        </section>
        <section>
          <h3 className="font-bold text-cyan-200">From 3ds Max (.max)</h3>
          <ol className="mt-1 list-decimal space-y-1 pl-5 text-slate-300">
            <li>Select the object → File → Export → Export Selected.</li>
            <li>Max 2023+: choose <b>glTF Binary (.glb)</b> — best result.</li>
            <li>Older Max: choose <b>FBX</b> and tick <b>Embed Media</b>.</li>
            <li>V-Ray / Corona materials never survive FBX/GLB export — shape and size come, material must be re-applied here (one tap color).</li>
          </ol>
        </section>
        <section>
          <h3 className="font-bold text-cyan-200">What opens directly here</h3>
          <p className="mt-1 text-slate-300">
            <b>2D plan:</b> PNG, JPG, WEBP, PDF (pick the plan page), DXF.<br />
            <b>3D model:</b> GLB (best), DAE (SketchUp), OBJ, FBX (ASCII + binary geometry).
            Very heavy models (over ~400k triangles) are refused with a clear message — heavy models are the No.1 cause of lag.
          </p>
        </section>
      </div>
    </Modal>
  );
}

/* ================= plan reading / correction ================= */
interface PlanResult {
  name: string; roomH: number; floor: FloorPlan; planImage: string | null;
}
const ROOM_KINDS: RoomKind[] = ["bedroom", "living", "dining", "kitchen", "toilet", "bath", "parking", "stairs", "passage", "balcony", "pooja", "store", "other"];

// Snap near-identical wall coordinates together so shared walls line up,
// clamp everything inside the overall outline. Label sizes stay untouched.
function snapPlan(floor: FloorPlan): FloorPlan {
  const f = clone(floor);
  if (f.wallSegs && f.wallSegs.length >= 4) {
    for (const o of f.openings) {
      o.x = clamp(o.x, 0, f.overallW);
      o.z = clamp(o.z, 0, f.overallD);
      o.width = clamp(o.width, 0.8, 16);
    }
    return materialiseWindowHeights(f);
  }
  const cluster = (vals: number[]): Map<number, number> => {
    const sorted = [...new Set(vals.map((v) => Math.round(v * 20) / 20))].sort((a, b) => a - b);
    const map = new Map<number, number>();
    let group: number[] = [];
    const flush = () => {
      if (!group.length) return;
      const mid = group[Math.floor(group.length / 2)]!;
      for (const v of group) map.set(v, mid);
      group = [];
    };
    for (const v of sorted) {
      if (group.length && v - group[group.length - 1]! > 0.8) flush();
      group.push(v);
    }
    flush();
    return map;
  };
  const xs = cluster(f.rooms.flatMap((r) => [r.x, r.x + r.w]));
  const zs = cluster(f.rooms.flatMap((r) => [r.z, r.z + r.d]));
  const snapV = (m: Map<number, number>, v: number) => m.get(Math.round(v * 20) / 20) ?? v;
  for (const r of f.rooms) {
    const x1 = snapV(xs, r.x + r.w), z1 = snapV(zs, r.z + r.d);
    r.x = clamp(snapV(xs, r.x), 0, f.overallW - 1);
    r.z = clamp(snapV(zs, r.z), 0, f.overallD - 1);
    r.w = clamp(x1 - r.x, 1.5, f.overallW - r.x);
    r.d = clamp(z1 - r.z, 1.5, f.overallD - r.z);
  }
  for (const o of f.openings) {
    o.x = clamp(o.x, 0, f.overallW);
    o.z = clamp(o.z, 0, f.overallD);
    o.width = clamp(o.width, 0.8, 16);
  }
  return materialiseWindowHeights(f);
}


/* Intake: crop to plan ink (dimension strings included, title block cut
   when separable), place on a square 1536px canvas with faint 0-1000
   coordinate rulers for the vision call. Display image stays the
   original; meta maps reader coordinates back onto it. */
interface PreparedPlan {
  display: string; aspect: number; sendBase64: string; hash: string; meta: string; qualityNote: string;
}
async function preparePlanImage(img: HTMLImageElement): Promise<PreparedPlan> {
  const W = img.naturalWidth, H = img.naturalHeight;
  // display copy (original framing, max 1600 long edge)
  const dScale = Math.min(1, 1600 / Math.max(W, H));
  const dc = document.createElement("canvas");
  dc.width = Math.max(1, Math.round(W * dScale)); dc.height = Math.max(1, Math.round(H * dScale));
  dc.getContext("2d")!.drawImage(img, 0, 0, dc.width, dc.height);
  const display = dc.toDataURL("image/jpeg", 0.88);
  // ink bbox on a small scan copy
  const scanScale = Math.min(1, 700 / Math.max(W, H));
  const sc = document.createElement("canvas");
  sc.width = Math.max(1, Math.round(W * scanScale)); sc.height = Math.max(1, Math.round(H * scanScale));
  const sg = sc.getContext("2d")!;
  sg.drawImage(img, 0, 0, sc.width, sc.height);
  let cx0 = 0, cy0 = 0, cx1 = 1, cy1 = 1;
  let qualityNote = "";
  try {
    const data = sg.getImageData(0, 0, sc.width, sc.height).data;
    const rowInk = new Float64Array(sc.height);
    let minX = sc.width, minY = sc.height, maxX = 0, maxY = 0, total = 0;
    for (let y = 0; y < sc.height; y++) {
      for (let x = 0; x < sc.width; x++) {
        const k = (y * sc.width + x) * 4;
        const lum = 0.299 * data[k]! + 0.587 * data[k + 1]! + 0.114 * data[k + 2]!;
        if (lum < 205) {
          if (x > sc.width * 0.02 && x < sc.width * 0.98) rowInk[y]! += 1;
          total++;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
    }
    const whiteFrac = 1 - total / (sc.width * sc.height);
    if (whiteFrac < 0.45) {
      qualityNote = "This looks like a photo / hand-drawn / dark-background plan — auto-reading works best on a clean computer-drawn plan (CAD export or flat scan on white). Reading anyway; check the amber items carefully, or use a manual room.";
    } else if (Math.max(W, H) < 700) {
      qualityNote = "This plan image is low resolution — dimension text may misread. A bigger/clearer export will read more precisely. Reading anyway; check amber items.";
    }
    if (total > 200) {
      // title block: big white horizontal gap in lower half, little ink below
      let cutY = maxY;
      let gapStart = -1;
      for (let y = Math.floor(sc.height * 0.45); y < sc.height; y++) {
        if (rowInk[y]! < sc.width * 0.002) { if (gapStart < 0) gapStart = y; }
        else {
          if (gapStart >= 0 && y - gapStart > sc.height * 0.055) {
            let below = 0;
            for (let yy = y; yy < sc.height; yy++) below += rowInk[yy]!;
            if (below < total * 0.16) { cutY = gapStart; break; }
          }
          gapStart = -1;
        }
      }
      const mx = sc.width * 0.015, my = sc.height * 0.015;
      cx0 = clamp((minX - mx) / sc.width, 0, 1);
      cx1 = clamp((maxX + mx) / sc.width, 0, 1);
      cy0 = clamp((minY - my) / sc.height, 0, 1);
      cy1 = clamp((cutY + my) / sc.height, 0, 1);
      if (cx1 - cx0 < 0.35 || cy1 - cy0 < 0.35) { cx0 = 0; cy0 = 0; cx1 = 1; cy1 = 1; }
    }
  } catch { /* scan failed: use full image */ }
  // square canvas, ruler margin, contrast
  const S = 1536, M = 64, avail = S - M * 2;
  const cropW = (cx1 - cx0) * W, cropH = (cy1 - cy0) * H;
  const fit = Math.min(avail / cropW, avail / cropH);
  const drawW = cropW * fit, drawH = cropH * fit;
  const dx = (S - drawW) / 2, dy = (S - drawH) / 2;
  const cv = document.createElement("canvas");
  cv.width = S; cv.height = S;
  const g = cv.getContext("2d")!;
  g.fillStyle = "#ffffff"; g.fillRect(0, 0, S, S);
  try { g.filter = "contrast(1.14) saturate(1.06)"; } catch { /* older canvas */ }
  g.drawImage(img, cx0 * W, cy0 * H, cropW, cropH, dx, dy, drawW, drawH);
  try { g.filter = "none"; } catch { /* ignore */ }
  // CV snap layer: ink projection profiles find long straight wall
  // lines deterministically; the converter snaps model wall coords to
  // these (printed dimensions still win). Candidates only — no walls
  // are invented from CV alone.
  let cvLines: number[][] = [];
  try {
    const px = g.getImageData(0, 0, S, S).data;
    const rowInk = new Float64Array(S);
    const colInk = new Float64Array(S);
    const inkAt = (x: number, y: number) => {
      const k = (y * S + x) * 4;
      return 0.299 * px[k]! + 0.587 * px[k + 1]! + 0.114 * px[k + 2]! < 190;
    };
    const x0 = Math.max(0, Math.floor(dx)), x1 = Math.min(S, Math.ceil(dx + drawW));
    const y0 = Math.max(0, Math.floor(dy)), y1 = Math.min(S, Math.ceil(dy + drawH));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      if (inkAt(x, y)) { rowInk[y]! += 1; colInk[x]! += 1; }
    }
    const bands = (profile: Float64Array, thresh: number, horiz: boolean, cross: number) => {
      const out: number[][] = [];
      let i = 0;
      while (i < S) {
        if (profile[i]! < thresh) { i++; continue; }
        let last = i, j = i;
        while (j < S && (profile[j]! >= thresh || j - last <= 3)) {
          if (profile[j]! >= thresh) last = j;
          j++;
        }
        let peak = 0, peakAt = i;
        for (let k = i; k <= last; k++) if (profile[k]! > peak) { peak = profile[k]!; peakAt = k; }
        // centre of the band's core (rows near peak ink), not the
        // ink-weighted mean — door arcs/text in the band skew the mean
        let coreLo = peakAt, coreHi = peakAt;
        while (coreLo > i && profile[coreLo - 1]! >= peak * 0.65) coreLo--;
        while (coreHi < last && profile[coreHi + 1]! >= peak * 0.65) coreHi++;
        const centre = (coreLo + coreHi) / 2;
        // span: extent of ink within the band's core rows/cols
        let spanA = S, spanB = 0;
        const spanLo = Math.max(0, Math.floor(centre) - 2), spanHi = Math.min(S - 1, Math.ceil(centre) + 2);
        for (let k = spanLo; k <= spanHi; k++) {
          for (let t = 0; t < S; t++) {
            const ink = horiz ? inkAt(t, k) : inkAt(k, t);
            if (ink) { if (t < spanA) spanA = t; if (t > spanB) spanB = t; }
          }
        }
        const u = (v: number) => Math.round((v / S) * 1000);
        out.push([horiz ? 1 : 0, u(centre), u(spanA), u(spanB),
          Math.round((peak / Math.max(1, cross)) * 100), Math.round(((last - i + 1) / S) * 1000)]);
        i = last + 1;
      }
      return out;
    };
    cvLines = [
      ...bands(rowInk, drawW * 0.12, true, drawW),
      ...bands(colInk, drawH * 0.12, false, drawH),
    ].sort((a2, b2) => b2[4]! - a2[4]!).slice(0, 70);
  } catch { cvLines = []; }
  // faint 0-1000 grid + ruler labels
  g.strokeStyle = "rgba(0,110,255,0.16)";
  g.lineWidth = 1;
  g.setLineDash([4, 6]);
  for (let u = 100; u < 1000; u += 100) {
    const px = (u / 1000) * S;
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, S); g.stroke();
    g.beginPath(); g.moveTo(0, px); g.lineTo(S, px); g.stroke();
  }
  g.setLineDash([]);
  g.fillStyle = "rgba(0,90,220,0.85)";
  g.font = "bold 19px sans-serif";
  g.textAlign = "center";
  for (let u = 0; u <= 1000; u += 100) {
    const px = (u / 1000) * S;
    g.fillText(String(u), clamp(px, 30, S - 30), 30);
    g.fillText(String(u), clamp(px, 30, S - 30), S - 12);
    g.save();
    g.translate(26, clamp(px, 30, S - 30));
    g.rotate(-Math.PI / 2);
    g.fillText(String(u), 0, 0);
    g.restore();
  }
  const sendDataUrl = cv.toDataURL("image/jpeg", 0.9);
  const sendBase64 = sendDataUrl.split(",")[1] ?? "";
  let hash = "";
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sendBase64));
    hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch { hash = ""; }
  return {
    display, aspect: W / H, sendBase64, hash, qualityNote,
    meta: JSON.stringify({ dx, dy, drawW, drawH, S, cx0, cy0, cx1, cy1, cv: cvLines }),
  };
}

/* Renders one PDF page off-screen at high resolution via the SDK
   PdfViewer (platform-bundled PDF.js) and hands back a canvas copy
   plus the total page count. Password/corrupt PDFs surface as a
   clear English error. */
function PdfRenderHost({ url, page, onReady, onError }: {
  url: string; page: number;
  onReady: (canvas: HTMLCanvasElement, totalPages: number) => void;
  onError: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const totalRef = useRef(1);
  const doneRef = useRef(false);
  useEffect(() => {
    doneRef.current = false;
    const started = Date.now();
    const timer = setInterval(() => {
      if (doneRef.current) return;
      const host = hostRef.current;
      if (!host) return;
      const alert = host.querySelector('[role="alert"]');
      if (alert) {
        doneRef.current = true;
        clearInterval(timer);
        onError();
        return;
      }
      const canvas = host.querySelector("canvas");
      const busy = canvas?.getAttribute("aria-busy");
      if (canvas && canvas.width > 50 && busy !== "true" && Date.now() - started > 350) {
        doneRef.current = true;
        clearInterval(timer);
        // copy + cap long side at 2400px (dimension text stays legible)
        const scale = Math.min(1, 2400 / Math.max(canvas.width, canvas.height));
        const out = document.createElement("canvas");
        out.width = Math.max(1, Math.round(canvas.width * scale));
        out.height = Math.max(1, Math.round(canvas.height * scale));
        const ctx = out.getContext("2d")!;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.drawImage(canvas, 0, 0, out.width, out.height);
        onReady(out, totalRef.current);
        return;
      }
      if (Date.now() - started > 45_000) {
        doneRef.current = true;
        clearInterval(timer);
        onError();
      }
    }, 180);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, page]);
  return (
    <div ref={hostRef} aria-hidden
      style={{ position: "fixed", left: -12000, top: 0, width: 2000, visibility: "hidden", pointerEvents: "none" }}>
      <PdfViewer
        key={`${url}-${page}`}
        src={url}
        initialPage={page}
        ariaLabel="PDF plan page"
        labels={{
          loading: "Opening PDF…",
          loadError: "PDF could not be opened.",
          pageError: "PDF page could not be rendered.",
          pageIndicator: (_p, total) => { totalRef.current = total; return `Page ${_p} of ${total}`; },
        }}
      />
    </div>
  );
}

function PlanScreen({ sessionToken, onBack, onGenerate }: {
  sessionToken: string | null;
  onBack: () => void;
  onGenerate: (r: PlanResult) => void;
}) {
  const [image, setImage] = useState<string | null>(null);
  const [imgAspect, setImgAspect] = useState(4 / 3);
  const [reading, setReading] = useState(false);
  const [readSecs, setReadSecs] = useState(0);
  const [stage, setStage] = useState("");
  const jobRef = useRef<string | null>(null);
  const tokenRef = useRef(0);
  const restoredRef = useRef(false);
  const [error, setError] = useState("");
  const [floor, setFloor] = useState<FloorPlan | null>(null);
  const [outline, setOutline] = useState({ x0: 0.05, y0: 0.05, x1: 0.95, y1: 0.95 });
  const [name, setName] = useState("");
  const [roomH, setRoomH] = useState(10);
  const [confirmed, setConfirmed] = useState(false);
  const [selRoom, setSelRoom] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const dragOutline = useRef<string | null>(null);
  const dragBoundary = useRef<number | null>(null);
  // PDF page picker + source-file hints (PDF text / DXF text+dims)
  const [pdfInfo, setPdfInfo] = useState<{ url: string; fileName: string; numPages: number } | null>(null);
  const [pdfJob, setPdfJob] = useState<{ url: string; fileName: string; page: number; probe: boolean } | null>(null);
  const [pdfPageInput, setPdfPageInput] = useState("");
  const [pdfBusy, setPdfBusy] = useState("");
  const [guideExt, setGuideExt] = useState<string | null>(null);
  const hintsRef = useRef<string[]>([]);
  const sourceNoteRef = useRef("");

  useEffect(() => {
    if (!reading) return;
    setReadSecs(0);
    const t = setInterval(() => setReadSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [reading]);

  type PlanData = NonNullable<Awaited<ReturnType<typeof api.getPlanRead>>["plan"]>;

  const applyPlan = (p: PlanData) => {
    const fl: FloorPlan = snapPlan({
      title: p.title,
      overallW: clamp(p.overallWidthFt, 6, 120),
      overallD: clamp(p.overallDepthFt, 6, 160),
      rooms: p.rooms.map((r) => ({
        id: uid(), name: r.name, kind: r.kind as RoomKind,
        x: r.xFt, z: r.yFt, w: r.widthFt, d: r.depthFt,
        labelW: r.labelWidthFt, labelD: r.labelDepthFt,
        confidence: r.confidence, notes: r.notes,
        cells: r.cells, clearW: r.clearWidthFt, clearD: r.clearDepthFt,
        isVoid: r.isVoid, labelX: r.labelXFt, labelZ: r.labelZFt,
        polygon: r.polygon,
      })),
      wallSegs: p.wallSegs,
      boundary: p.boundary,
      wallLines: p.wallLines,
      ceilingHeightFt: p.ceilingHeightFt ?? null,
      ceilingHeightSource: p.ceilingHeightSource ?? "",
      openings: p.openings.map((o) => ({
        id: uid(), type: o.type, x: o.xFt, z: o.yFt, width: o.widthFt,
        angleDeg: o.wallAngleDeg, confidence: o.confidence, notes: o.notes,
        hinge: o.hinge || undefined, swing: o.swing || undefined,
      })),
      furniture: (p.furniture ?? []).map((f) => ({
        type: f.type, x: f.xFt, z: f.yFt, w: f.widthFt, d: f.depthFt,
        backWall: f.backWall, seats: f.seats, confidence: f.confidence,
      })),
      stairs: (p.stairs ?? []).map((st) => ({
        type: st.type, x: st.xFt, z: st.yFt, w: st.widthFt, d: st.depthFt,
        entrySide: st.entrySide, upDir: st.upDir, turnDir: st.turnDir,
        confidence: st.confidence, notes: st.notes,
      })),
      warnings: [...p.warnings, `Scale: ${p.scaleSource}. Read in ${p.readSeconds}s.`],
    });
    setFloor(fl);
    setOutline({
      x0: clamp(p.outline.x0, 0, 0.9), y0: clamp(p.outline.y0, 0, 0.9),
      x1: clamp(p.outline.x1, 0.1, 1), y1: clamp(p.outline.y1, 0.1, 1),
    });
    setName(p.title ? p.title.replace(/\s+/g, " ").trim() : "Floor from plan");
    setSelRoom(fl.rooms[0]?.id ?? null);
    setConfirmed(false);
    // Wall height: printed height wins; otherwise regular 10 ft.
    if (p.ceilingHeightFt && p.ceilingHeightFt >= 7 && p.ceilingHeightFt <= 16) {
      setRoomH(Math.round(p.ceilingHeightFt * 100) / 100);
    } else {
      setRoomH(10);
    }
  };

  // Drive the single-step reading job: start (cache hit returns at once),
  // advance once, poll alongside so a lost response or reload recovers.
  // No blind client retries — the server retries once on parse failure.
  const pollJob = async (jobId: string, token: number) => {
    const deadline = Date.now() + 30 * 60_000;
    let advanced = false;
    while (tokenRef.current === token && Date.now() < deadline) {
      let state: Awaited<ReturnType<typeof api.getPlanRead>> | null = null;
      try { state = await api.getPlanRead({ jobId }); } catch { /* keep polling */ }
      if (tokenRef.current !== token) return;
      if (state) {
        setStage(state.stage);
        if (state.status === "done" && state.plan) {
          applyPlan(state.plan);
          setReading(false); setStage("");
          return;
        }
        if (state.status === "error" || state.status === "missing") {
          setError(state.error ?? "Plan reading failed. Press Re-read image to try again.");
          setReading(false); setStage("");
          return;
        }
        if (state.status === "cancelled") { setReading(false); setStage(""); return; }
        if (state.status === "queued" && !advanced) {
          advanced = true;
          void api.advancePlanRead({ jobId }).catch(() => undefined);
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (tokenRef.current === token) {
      setError("Plan reading could not finish in 30 minutes. Your plan is saved on this screen — press Re-read image to try again, or use a manual room / trace.");
      setReading(false); setStage("");
    }
  };

  const readPrepared = async (prep: PreparedPlan, bypassCache: boolean) => {
    const token = ++tokenRef.current;
    setReading(true); setFloor(null); setConfirmed(false);
    setError([sourceNoteRef.current, prep.qualityNote].filter(Boolean).join(" "));
    setStage("Sending plan to the reader");
    let meta = prep.meta;
    try {
      const parsed = JSON.parse(prep.meta) as Record<string, unknown>;
      if (hintsRef.current.length) parsed.hints = hintsRef.current.slice(0, 160);
      meta = JSON.stringify(parsed);
    } catch { /* keep original meta */ }
    try {
      const res = await api.startPlanRead({
        dataBase64: prep.sendBase64, mimeType: "image/jpeg",
        imageHash: prep.hash || undefined, meta, bypassCache,
        token: sessionToken ?? undefined,
      });
      if (tokenRef.current !== token) return;
      if (!res.ok || !res.jobId) throw new Error(res.error ?? "reader did not start");
      jobRef.current = res.jobId;
      setStage(res.cached ? "Same plan read before — loading saved result" : "Reading walls, rooms, doors, windows & printed sizes");
      void pollJob(res.jobId, token);
    } catch (e) {
      if (tokenRef.current !== token) return;
      const msg = e instanceof Error ? e.message : "network error";
      setError(`Plan reading could not start (${msg}). Check your connection and press Re-read image.`);
      setReading(false); setStage("");
    }
  };

  const readFromDisplay = (dataUrl: string, bypassCache: boolean) => {
    const img = new Image();
    img.onload = () => { void preparePlanImage(img).then((prep) => readPrepared(prep, bypassCache)); };
    img.onerror = () => setError("Could not open that image.");
    img.src = dataUrl;
  };

  const cancelReading = () => {
    tokenRef.current++;
    const jobId = jobRef.current;
    jobRef.current = null;
    setReading(false); setStage("");
    setError("Reading cancelled. Press Re-read image when you want to try again.");
    if (jobId) void api.cancelPlanRead({ jobId }).catch(() => undefined);
  };

  // Restore an unfinished reading job from the server after a
  // reload / reopening this screen (scoped to the signed-in workspace).
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    void (async () => {
      try {
        const res = await api.getActivePlanRead({ token: sessionToken ?? undefined });
        const job = res.job;
        if (!job) return;
        if (job.status === "error") {
          setError(job.error ?? "Plan reading failed. Upload the plan again to retry.");
          return;
        }
        if (job.imageBase64) {
          const dataUrl = `data:${job.mimeType};base64,${job.imageBase64}`;
          const img = new Image();
          img.onload = () => {
            if (img.naturalHeight > 0) setImgAspect(img.naturalWidth / img.naturalHeight);
          };
          img.src = dataUrl;
          setImage(dataUrl);
        }
        jobRef.current = job.jobId;
        const token = ++tokenRef.current;
        setReading(true);
        setStage("Recovering your saved plan reading");
        void pollJob(job.jobId, token);
      } catch { /* nothing to restore: start fresh */ }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const readCanvas = (canvas: HTMLCanvasElement) => {
    const img = new Image();
    img.onload = () => {
      void preparePlanImage(img).then((prep) => {
        setImgAspect(prep.aspect);
        setImage(prep.display);
        void readPrepared(prep, false);
      });
    };
    img.onerror = () => setError("Could not open that plan image. Try PNG, JPG, WEBP, PDF or DXF.");
    img.src = canvas.toDataURL("image/png");
  };

  const pickPdfPage = (page: number) => {
    if (!pdfInfo) return;
    const p = clamp(Math.round(page) || 1, 1, pdfInfo.numPages);
    setPdfBusy(`Rendering page ${p} of ${pdfInfo.numPages} at high resolution…`);
    setError("");
    setPdfJob({ url: pdfInfo.url, fileName: pdfInfo.fileName, page: p, probe: false });
  };

  const onPdfReady = (canvas: HTMLCanvasElement, totalPages: number) => {
    const job = pdfJob;
    if (!job) return;
    if (job.probe && totalPages > 1) {
      setPdfInfo({ url: job.url, fileName: job.fileName, numPages: totalPages });
      setPdfJob(null);
      setPdfBusy("");
      return;
    }
    hintsRef.current = [];
    sourceNoteRef.current = `PDF page ${job.page} of ${totalPages} rendered at ${Math.max(canvas.width, canvas.height)}px so dimension text stays readable.`;
    setPdfJob(null);
    setPdfInfo(null);
    setPdfBusy("");
    URL.revokeObjectURL(job.url);
    readCanvas(canvas);
  };

  const onPdfError = () => {
    if (pdfJob) URL.revokeObjectURL(pdfJob.url);
    setPdfJob(null);
    setPdfInfo(null);
    setPdfBusy("");
    setError("This PDF could not be opened — it may be password-protected, damaged, or empty. Remove the password or export the plan PDF again (SketchUp: File > Export > 2D Graphic > PDF) and upload the new file.");
  };

  const loadFile = (f: File) => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    setError("");
    if (ext === "skp" || ext === "dwg") {
      // Proprietary binary formats — honest guide, never faked.
      setGuideExt(ext);
      setError(ext === "skp"
        ? "SketchUp .skp cannot open directly. In SketchUp: File > Export > 2D Graphic > PDF for the plan (or Export > 3D Model > DAE for a model), then upload that file here."
        : "AutoCAD .dwg cannot open directly. In AutoCAD: Save As DXF, or Plot to PDF, then upload that file here.");
      return;
    }
    if (ext === "pdf" || f.type === "application/pdf") {
      if (f.size === 0) {
        setError("This PDF file is empty (0 bytes). Export the plan again and upload the new file.");
        return;
      }
      setPdfBusy("Opening PDF…");
      const url = URL.createObjectURL(f);
      setPdfJob({ url, fileName: f.name, page: 1, probe: true });
      return;
    }
    if (ext === "dxf") {
      setPdfBusy("Reading DXF drawing…");
      void (async () => {
        try {
          const text = await f.text();
          const dxf = parseDxf(text);
          const canvas = renderDxfPlan(dxf, 2400);
          hintsRef.current = dxfHints(dxf);
          sourceNoteRef.current = `DXF plan read: ${dxf.entityCount} drawing entities, ${dxf.texts.length} labels and ${dxf.dims.length} dimensions extracted as hints for the reader.`;
          readCanvas(canvas);
        } catch (e) {
          setError(e instanceof Error ? e.message : "This DXF could not be read. Save it as ASCII DXF and upload again.");
        } finally {
          setPdfBusy("");
        }
      })();
      return;
    }
    if (["png", "jpg", "jpeg", "webp"].includes(ext) || ["image/png", "image/jpeg", "image/webp"].includes(f.type)) {
      hintsRef.current = [];
      sourceNoteRef.current = "";
      const url = URL.createObjectURL(f);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        void preparePlanImage(img).then((prep) => {
          setImgAspect(prep.aspect);
          setImage(prep.display);
          void readPrepared(prep, false);
        });
      };
      img.onerror = () => setError("Could not open that image file. Upload PNG, JPG or WEBP — or a PDF / DXF plan.");
      img.src = url;
      return;
    }
    setError(`"${f.name}" is not a supported plan file. Upload PNG, JPG, WEBP, PDF or DXF. SketchUp users: File > Export > 2D Graphic > PDF. AutoCAD users: Save As DXF or Plot PDF.`);
  };

  const loadSample = () => {
    hintsRef.current = [];
    sourceNoteRef.current = "";
    const img = new Image();
    img.onload = () => {
      void preparePlanImage(img).then((prep) => {
        setImgAspect(prep.aspect);
        setImage(prep.display);
        void readPrepared(prep, false);
      });
    };
    img.src = samplePlanImage();
  };

  // feet -> image fraction via outline box
  const fx = (xFt: number) => outline.x0 + (floor ? xFt / floor.overallW : 0) * (outline.x1 - outline.x0);
  const fz = (zFt: number) => outline.y0 + (floor ? zFt / floor.overallD : 0) * (outline.y1 - outline.y0);

  const patchRoom = (id: string, patch: Partial<FloorRoom>) =>
    setFloor((f) => {
      if (!f) return f;
      const geometryEdit = patch.x !== undefined || patch.z !== undefined || patch.w !== undefined || patch.d !== undefined;
      return {
        ...f,
        wallSegs: geometryEdit ? undefined : f.wallSegs,
        rooms: f.rooms.map((r) => (r.id === id
          ? { ...r, ...patch, ...(geometryEdit ? { cells: undefined, clearW: patch.w ?? r.clearW, clearD: patch.d ?? r.clearD } : {}) }
          : r)),
      };
    });
  const patchOpening = (id: string, patch: Partial<FloorOpening>) =>
    setFloor((f) => (f ? { ...f, openings: f.openings.map((o) => (o.id === id ? { ...o, ...patch } : o)) } : f));

  const roomFlag = (r: FloorRoom): string | null => {
    if (r.isVoid) return "void — check";
    if (r.confidence < 0.8) return "check this";
    if (r.labelW !== null && Math.abs((r.clearW ?? r.w) - r.labelW) > 0.2) return `printed ${fmtFt(r.labelW)} wide`;
    if (r.labelD !== null && Math.abs((r.clearD ?? r.d) - r.labelD) > 0.2) return `printed ${fmtFt(r.labelD)} deep`;
    return null;
  };

  const generate = () => {
    if (!floor || !floor.rooms.length) { setError("Read a plan first — no rooms detected yet."); return; }
    if (!confirmed) { setError("Tick the confirm box after checking the overlay against your plan — wrong sizes must never go silently."); return; }
    onGenerate({
      name: name.trim() || "Floor from plan",
      roomH,
      floor: snapPlan(floor),
      planImage: image && image.length < 900_000 ? image : null,
    });
  };

  const outlineDrag = (e: React.PointerEvent) => {
    if (!boxRef.current) return;
    const r = boxRef.current.getBoundingClientRect();
    const px = clamp((e.clientX - r.left) / r.width, 0, 1);
    const py = clamp((e.clientY - r.top) / r.height, 0, 1);
    if (dragBoundary.current !== null && floor) {
      const idx = dragBoundary.current;
      const xFt = clamp(((px - outline.x0) / Math.max(0.01, outline.x1 - outline.x0)) * floor.overallW, 0, floor.overallW);
      const zFt = clamp(((py - outline.y0) / Math.max(0.01, outline.y1 - outline.y0)) * floor.overallD, 0, floor.overallD);
      setFloor((f) => (f && f.boundary
        ? { ...f, boundary: f.boundary.map((pt, i) => (i === idx ? { x: xFt, z: zFt } : pt)) }
        : f));
      return;
    }
    if (!dragOutline.current) return;
    const corner = dragOutline.current;
    setOutline((o) => ({
      x0: corner.includes("l") ? Math.min(px, o.x1 - 0.1) : o.x0,
      x1: corner.includes("r") ? Math.max(px, o.x0 + 0.1) : o.x1,
      y0: corner.includes("t") ? Math.min(py, o.y1 - 0.1) : o.y0,
      y1: corner.includes("b") ? Math.max(py, o.y0 + 0.1) : o.y1,
    }));
  };

  return (
    <div className="mx-auto max-w-6xl px-3 py-4 pb-safe">
      <div className="flex flex-wrap items-center gap-2">
        <Btn onClick={onBack}>← Projects</Btn>
        <h1 className="text-xl font-extrabold">2D plan → 3D floor</h1>
        <span className="mono rounded bg-emerald-500/15 px-2 py-1 text-xs font-semibold text-emerald-200">Unlimited interiors</span>
      </div>
      <p className="mt-2 text-sm text-[var(--dim)]">
        Upload your 2D plan — <b className="text-[var(--text)]">{PLAN_FORMATS_LABEL}</b>. The reader fetches walls, room labels, doors, windows and <b className="text-[var(--text)]">printed dimensions</b>, then sizes are calculated from those printed numbers (never guessed),
        and overlays them on your plan. The 3D floor follows the exact plan shape — L-shape, cut corner and angled walls included. Check the overlay, fix anything highlighted amber, then generate.
      </p>
      <p className="mt-1 text-xs text-[var(--dim)]">
        SketchUp user? File → Export → 2D Graphic → <b className="text-slate-200">PDF</b>, then upload the PDF here.
        AutoCAD user? Save As <b className="text-slate-200">DXF</b> or Plot <b className="text-slate-200">PDF</b>.
        <button type="button" className="ml-1 text-cyan-300 underline" onClick={() => setGuideExt("")}>File guide</button>
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label className="cursor-pointer rounded-lg bg-[var(--accent)] px-4 py-2.5 text-sm font-bold text-[var(--on-accent)]">
          {image ? "Upload another plan" : "Upload 2D plan"}
          <input aria-label="Upload 2D plan file (PNG, JPG, WEBP, PDF or DXF)" type="file" accept={PLAN_ACCEPT} className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) loadFile(f); e.target.value = ""; }} />
        </label>
        <span className="mono rounded bg-white/5 px-2 py-1 text-xs font-semibold text-slate-200">{PLAN_FORMATS_LABEL}</span>
        <Btn onClick={loadSample}>Use sample bedroom plan</Btn>
        {image && !reading && <Btn onClick={() => readFromDisplay(image, true)}>↻ Re-read plan</Btn>}
      </div>
      {pdfBusy && (
        <p role="status" className="mt-3 flex items-center gap-3 rounded-xl border border-cyan-400/40 bg-cyan-400/10 px-4 py-3 text-sm">
          <span className="h-5 w-5 flex-none animate-spin rounded-full border-2 border-cyan-300 border-t-transparent" />
          {pdfBusy}
        </p>
      )}
      {pdfJob && (
        <PdfRenderHost url={pdfJob.url} page={pdfJob.page} onReady={onPdfReady} onError={onPdfError} />
      )}
      {pdfInfo && !pdfJob && (
        <div className="mt-3 rounded-xl border border-cyan-400/40 bg-cyan-400/5 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <b className="text-sm">This PDF has {pdfInfo.numPages} pages — tap the floor-plan page</b>
            <span className="text-xs text-[var(--dim)]">{pdfInfo.fileName}</span>
            <Btn onClick={() => { URL.revokeObjectURL(pdfInfo.url); setPdfInfo(null); }}>Cancel</Btn>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6">
            {Array.from({ length: Math.min(pdfInfo.numPages, 24) }, (_, i) => (
              <button key={i} type="button" aria-label={`Use PDF page ${i + 1} as the plan`}
                onClick={() => pickPdfPage(i + 1)}
                className="overflow-hidden rounded-lg border border-[var(--border)] bg-white text-left hover:border-cyan-300">
                <span className="pointer-events-none block h-28 overflow-hidden">
                  <PdfViewer
                    key={`${pdfInfo.url}-thumb-${i + 1}`}
                    src={pdfInfo.url}
                    initialPage={i + 1}
                    ariaLabel={`PDF page ${i + 1} preview`}
                    labels={{ loading: "Loading…", loadError: "Could not load.", pageError: "Could not render." }}
                  />
                </span>
                <span className="block bg-[#0d141c] px-2 py-1 text-center text-xs font-bold text-slate-100">Page {i + 1}</span>
              </button>
            ))}
          </div>
          {pdfInfo.numPages > 24 && (
            <p className="mt-2 text-xs text-[var(--dim)]">Showing first 24 pages. For a later page, type its number below.</p>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <label className="text-sm text-[var(--dim)]" htmlFor="pdf-page-number">Plan is on page</label>
            <input id="pdf-page-number" aria-label="PDF plan page number" type="number" min={1} max={pdfInfo.numPages}
              value={pdfPageInput} onChange={(e) => setPdfPageInput(e.target.value)}
              className="w-24 rounded-lg border border-[var(--border)] bg-[#0d141c] px-3 py-2" />
            <Btn kind="primary" label="Use typed PDF page as plan" onClick={() => pickPdfPage(parseInt(pdfPageInput, 10) || 1)}>
              Use this page
            </Btn>
          </div>
        </div>
      )}
      {guideExt !== null && <GuideModal ext={guideExt || undefined} onClose={() => setGuideExt(null)} />}

      {reading && (
        <div role="status" className="mt-3 flex items-center gap-3 rounded-xl border border-cyan-400/40 bg-cyan-400/10 px-4 py-3">
          <span className="h-5 w-5 flex-none animate-spin rounded-full border-2 border-cyan-300 border-t-transparent" />
          <span className="flex-1 text-sm"><b>Reading your plan…</b> {stage || "detecting rooms, printed sizes, doors & windows"} ({readSecs}s).
            Walls, doors/windows and printed dimensions are read for you — usually a few minutes. You can reload the page and reopen this screen, the result is saved. Or cancel and use a manual room / trace.</span>
          <Btn onClick={cancelReading}>Cancel reading</Btn>
        </div>
      )}
      {error && <p role="alert" className="mt-3 rounded-xl border border-red-400/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">{error}</p>}

      <div className="mt-4 grid gap-4 lg:grid-cols-[1.35fr_1fr]">
        <div>
          <div ref={boxRef}
            className="blueprint relative w-full touch-none select-none overflow-hidden rounded-xl border border-[var(--border)] bg-[#10161e]"
            style={{ aspectRatio: String(imgAspect), maxHeight: "72dvh", margin: imgAspect < 1 ? "0 auto" : undefined, maxWidth: imgAspect < 1 ? "min(100%, 54dvh)" : undefined }}
            onPointerMove={outlineDrag}
            onPointerUp={() => { dragOutline.current = null; dragBoundary.current = null; }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) loadFile(f); }}>
            {image
              ? <img src={image} alt="Uploaded 2D plan" className="absolute inset-0 h-full w-full object-fill" draggable={false} />
              : <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-[var(--dim)]">
                  Drop your plan file here — {PLAN_FORMATS_LABEL}.<br />Single room or full floor, any shape — clean CAD / SketchUp PDF export reads best.
                </div>}
            {floor && (
              <>
                <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
                  <rect x={outline.x0 * 100} y={outline.y0 * 100} width={(outline.x1 - outline.x0) * 100} height={(outline.y1 - outline.y0) * 100}
                    fill="none" stroke="#f59e0b" strokeWidth="0.5" strokeDasharray="2 1.4" vectorEffect="non-scaling-stroke" />
                  {floor.boundary && floor.boundary.length >= 3 && (
                    <polygon
                      points={floor.boundary.map((pt) => `${fx(pt.x) * 100},${fz(pt.z) * 100}`).join(" ")}
                      fill="none" stroke="#34d399" strokeWidth="0.7" vectorEffect="non-scaling-stroke" />
                  )}
                  {floor.rooms.flatMap((r) => (r.cells && r.cells.length ? r.cells : [{ x: r.x, z: r.z, w: r.w, d: r.d }]).map((c, ci) => (
                    <rect key={`${r.id}-${ci}`}
                      x={fx(c.x) * 100} y={fz(c.z) * 100}
                      width={(fx(c.x + c.w) - fx(c.x)) * 100} height={(fz(c.z + c.d) - fz(c.z)) * 100}
                      fill={r.isVoid ? "rgba(107,114,128,.35)" : roomFlag(r) ? "rgba(245,158,11,.20)" : "rgba(34,211,238,.16)"}
                      stroke={selRoom === r.id ? "#ffffff" : roomFlag(r) ? "#f59e0b" : "#22d3ee"}
                      strokeWidth={selRoom === r.id ? 0.9 : 0.55} vectorEffect="non-scaling-stroke" />
                  )))}
                </svg>
                {floor.rooms.map((r) => (
                  <button key={`lbl-${r.id}`} type="button" aria-label={`Select room ${r.name}`}
                    onClick={() => setSelRoom(r.id)}
                    className={`absolute -translate-x-1/2 -translate-y-1/2 rounded px-1 py-0.5 text-center leading-tight ${roomFlag(r) ? "bg-amber-400/90 text-black" : "bg-cyan-500/85 text-black"}`}
                    style={{ left: `${fx(r.labelX ?? r.x + r.w / 2) * 100}%`, top: `${fz(r.labelZ ?? r.z + r.d / 2) * 100}%`, maxWidth: "34%" }}>
                    <span className="block truncate text-[10px] font-extrabold">{r.name}</span>
                    <span className="mono block text-[9px] font-semibold">{fmtFt(r.clearW ?? r.w)}×{fmtFt(r.clearD ?? r.d)}</span>
                  </button>
                ))}
                {floor.openings.map((o) => (
                  <span key={o.id} title={`${o.type} ${fmtFt(o.width)}${o.notes ? ` — ${o.notes}` : ""}`}
                    className={`mono absolute flex h-5 w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border text-[9px] font-extrabold ${
                      o.type === "door" ? "border-amber-200 bg-amber-500 text-black"
                      : o.type === "window" ? "border-sky-200 bg-sky-400 text-black"
                      : "border-emerald-200 bg-emerald-500 text-black"} ${o.confidence < 0.7 ? "ring-2 ring-red-400" : ""}`}
                    style={{ left: `${fx(o.x) * 100}%`, top: `${fz(o.z) * 100}%` }}>
                    {o.type === "door" ? "D" : o.type === "window" ? "W" : "⇥"}
                  </span>
                ))}
                {floor.boundary && floor.boundary.length >= 3 && floor.boundary.map((pt, i) => (
                  <span key={`bp-${i}`} role="button" aria-label={`Drag boundary point ${i + 1}`}
                    className="absolute flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 cursor-move items-center justify-center rounded-full border-2 border-emerald-200 bg-emerald-500/85 text-[10px] font-extrabold text-black"
                    style={{ left: `${fx(pt.x) * 100}%`, top: `${fz(pt.z) * 100}%` }}
                    onPointerDown={(e) => { dragBoundary.current = i; (e.target as HTMLElement).setPointerCapture(e.pointerId); }}>
                    {i + 1}
                  </span>
                ))}
                {(["tl", "tr", "bl", "br"] as const).map((c) => (
                  <span key={c} role="button" aria-label={`Drag outline corner ${c}`}
                    className="absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 cursor-move rounded-full border-2 border-amber-300 bg-amber-500/70"
                    style={{
                      left: `${(c.includes("l") ? outline.x0 : outline.x1) * 100}%`,
                      top: `${(c.includes("t") ? outline.y0 : outline.y1) * 100}%`,
                    }}
                    onPointerDown={(e) => { dragOutline.current = c; (e.target as HTMLElement).setPointerCapture(e.pointerId); }} />
                ))}
              </>
            )}
          </div>
          {floor && (
            <p className="mt-2 text-xs text-[var(--dim)]">
              Overlay check: cyan = room as read · amber = check it · <span className="text-amber-300 font-bold">D</span> door ·{" "}
              <span className="text-sky-300 font-bold">W</span> window · <span className="text-emerald-300 font-bold">⇥</span> open passage.
              If the whole overlay is shifted, drag the amber outline corners onto the building's outer walls.
              The <span className="font-bold text-emerald-300">green outline</span> is the exact plan shape the 3D floor will follow — drag its numbered points if a corner was read wrong.
            </p>
          )}
          {floor && floor.boundary && floor.boundary.length >= 3 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[var(--dim)]">
                Plan shape: {boundaryIsRectangular(floor) ? "rectangle" : "non-rectangular (exact outline kept)"} · {floor.boundary.length} boundary points
              </span>
              <Btn label="Add boundary point" onClick={() => setFloor((f) => {
                if (!f?.boundary || f.boundary.length < 2) return f;
                let bestI = 0, bestLen = -1;
                for (let i = 0; i < f.boundary.length; i++) {
                  const a = f.boundary[i]!, b = f.boundary[(i + 1) % f.boundary.length]!;
                  const len = Math.hypot(b.x - a.x, b.z - a.z);
                  if (len > bestLen) { bestLen = len; bestI = i; }
                }
                const a = f.boundary[bestI]!, b = f.boundary[(bestI + 1) % f.boundary.length]!;
                const boundary = [...f.boundary];
                boundary.splice(bestI + 1, 0, { x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 });
                return { ...f, boundary };
              })}>+ Boundary point</Btn>
              {floor.boundary.length > 3 && (
                <Btn label="Remove last boundary point" onClick={() => setFloor((f) => (
                  f?.boundary && f.boundary.length > 3 ? { ...f, boundary: f.boundary.slice(0, -1) } : f
                ))}>− Boundary point</Btn>
              )}
            </div>
          )}
          {floor && floor.rooms.some((r) => roomFlag(r)) && (
            <div className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
              <div className="text-sm font-bold text-amber-200">
                Check list — {floor.rooms.filter((r) => roomFlag(r)).length} item(s) to verify before generating
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {floor.rooms.filter((r) => roomFlag(r)).map((r) => (
                  <button key={r.id} type="button" aria-label={`Check ${r.name}`} onClick={() => setSelRoom(r.id)}
                    className="rounded-lg bg-amber-400/90 px-2 py-1.5 text-xs font-bold text-black">
                    {r.name}: {roomFlag(r)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {floor && floor.warnings.length > 0 && (
            <div className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
              <div className="text-sm font-bold text-amber-200">Reader warnings — check these</div>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-amber-100">
                {floor.warnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            </div>
          )}
        </div>

        <div className="space-y-4">
          {!floor && !reading && (
            <div className="rounded-xl border border-dashed border-[var(--border)] p-5 text-sm text-[var(--dim)]">
              No plan read yet. Upload a plan file above ({PLAN_FORMATS_LABEL}) — rooms, sizes, doors and windows will appear here for checking before any 3D is made.
            </div>
          )}
          {floor && (
            <>
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
                <h2 className="font-bold">Detected: {floor.rooms.length} rooms · {floor.openings.filter((o) => o.type === "door").length} doors ·{" "}
                  {floor.openings.filter((o) => o.type === "window").length} windows · {floor.openings.filter((o) => o.type === "open").length} open passages</h2>
                <p className="mt-1 text-xs text-[var(--dim)]">
                  {(floor.furniture?.length ?? 0) > 0
                    ? `${floor.furniture!.length} furniture symbol(s) read from the plan (bed/sofa facing as drawn). `
                    : "No furniture symbols read — furniture will be assumed defaults, marked as such. "}
                  {(floor.stairs?.length ?? 0) > 0
                    ? `Stairs: ${floor.stairs!.map((st) => `${st.type}, entry ${st.entrySide || "?"}, up ${st.upDir || "?"}`).join("; ")}.`
                    : "No stair zone read."}
                  {" "}Door hinge/swing shown in the openings list — amber means check.
                </p>
                <p className="mt-1 text-xs text-[var(--dim)]">
                  Confirm scale: overall <b className="text-slate-200">{fmtFt(floor.overallW)} × {fmtFt(floor.overallD)}</b> from the printed dimensions.
                  If that one size is wrong, fix Overall width/depth below — everything rescales from it.
                </p>
                <label className="mt-3 block"><span className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Project name</span>
                  <input {...FIELDS.saveProject.name} aria-label="Project name" value={name} onChange={(e) => setName(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border)] bg-[#0d141c] px-3 py-2" /></label>
                <div className="mt-3 grid grid-cols-3 gap-2">
                  <DimInput small label="Overall width" value={floor.overallW} onCommit={(v) => setFloor((f) => (f ? { ...f, overallW: clamp(v, 6, 120) } : f))} />
                  <DimInput small label="Overall depth" value={floor.overallD} onCommit={(v) => setFloor((f) => (f ? { ...f, overallD: clamp(v, 6, 160) } : f))} />
                  <DimInput small label="Ceiling ht" value={roomH} onCommit={(v) => setRoomH(clamp(v, 7, 16))} />
                </div>
                <p className="mt-2 rounded-lg bg-white/5 px-3 py-2 text-xs text-slate-200">
                  {floor.ceilingHeightFt
                    ? <>Wall height <b>{fmtFt(roomH)}</b> — {floor.ceilingHeightSource || "height printed on the plan"}. Confirm or tap Ceiling ht to change. Walls are full height everywhere.</>
                    : <>Height not in plan — using regular <b>10 ft</b> wall height. Tap Ceiling ht to change. Walls are full height everywhere.</>}
                </p>
              </div>

              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
                <div className="flex items-center justify-between">
                  <h2 className="font-bold">Rooms — tap label on plan, fix here</h2>
                  <Btn onClick={() => {
                    const r: FloorRoom = { id: uid(), name: "New room", kind: "other", x: 1, z: 1, w: 8, d: 8, labelW: null, labelD: null, confidence: 1, notes: "" };
                    setFloor((f) => (f ? { ...f, rooms: [...f.rooms, r] } : f));
                    setSelRoom(r.id);
                  }}>+ Room</Btn>
                </div>
                <div className="mt-2 space-y-2">
                  {floor.rooms.map((r) => {
                    const flag = roomFlag(r);
                    const open = selRoom === r.id;
                    return (
                      <div key={r.id} className={`rounded-lg p-2 ${flag ? "bg-amber-500/10 border border-amber-500/40" : "bg-[var(--surface2)]"}`}>
                        <button type="button" aria-label={`Edit room ${r.name}`} onClick={() => setSelRoom(open ? null : r.id)}
                          className="flex w-full items-center gap-2 text-left">
                          <span className="min-w-0 flex-1 truncate font-bold">{r.name}</span>
                          <span className="mono text-xs text-[var(--dim)]">{fmtFt(r.clearW ?? r.w)} × {fmtFt(r.clearD ?? r.d)}</span>
                          {flag && <span className="rounded bg-amber-400 px-1.5 py-0.5 text-[10px] font-extrabold text-black">{flag}</span>}
                          <span className="text-[var(--dim)]">{open ? "▾" : "▸"}</span>
                        </button>
                        {open && (
                          <div className="mt-2 space-y-2">
                            <div className="flex gap-2">
                              <input aria-label="Room name" value={r.name} onChange={(e) => patchRoom(r.id, { name: e.target.value })}
                                className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[#0d141c] px-2 py-2 font-bold" />
                              <select aria-label="Room type" value={r.kind} onChange={(e) => patchRoom(r.id, { kind: e.target.value as RoomKind })}
                                className="rounded-lg bg-[#0d141c] px-2 py-2 text-sm capitalize">
                                {ROOM_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                              </select>
                              <button type="button" aria-label={`Delete room ${r.name}`} className="h-10 w-10 flex-none rounded-lg bg-red-500/15 text-red-300"
                                onClick={() => setFloor((f) => (f ? { ...f, rooms: f.rooms.filter((x) => x.id !== r.id) } : f))}>✕</button>
                            </div>
                            <div className="grid grid-cols-4 gap-1.5">
                              <DimInput small allowZero label="X from left" value={r.x} onCommit={(v) => patchRoom(r.id, { x: clamp(v, 0, floor.overallW - 1) })} />
                              <DimInput small allowZero label="Y from top" value={r.z} onCommit={(v) => patchRoom(r.id, { z: clamp(v, 0, floor.overallD - 1) })} />
                              <DimInput small label="Width" value={r.w} onCommit={(v) => patchRoom(r.id, { w: clamp(v, 1.5, 60) })} />
                              <DimInput small label="Depth" value={r.d} onCommit={(v) => patchRoom(r.id, { d: clamp(v, 1.5, 60) })} />
                            </div>
                            {(r.labelW !== null || r.labelD !== null || r.notes) && (
                              <p className="text-xs text-[var(--dim)]">
                                {r.labelW !== null && r.labelD !== null ? `Printed on plan: ${fmtFt(r.labelW)} × ${fmtFt(r.labelD)}. ` : "No printed size. "}
                                {r.notes}
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
                <div className="flex items-center justify-between">
                  <h2 className="font-bold">Doors / windows / openings</h2>
                  <div className="flex gap-1">
                    {(["door", "window", "open"] as const).map((t) => (
                      <Btn key={t} onClick={() => setFloor((f) => (f ? materialiseWindowHeights({
                        ...f,
                        openings: [...f.openings, { id: uid(), type: t, x: f.overallW / 2, z: 0, width: t === "door" ? 3 : 4, angleDeg: 0, confidence: 1, notes: "added manually" }],
                      }, roomH) : f))}>+ {t}</Btn>
                    ))}
                  </div>
                </div>
                <div className="mt-2 max-h-72 space-y-1.5 overflow-y-auto pr-1">
                  {floor.openings.map((o) => (
                    <div key={o.id} className={`flex flex-wrap items-center gap-2 rounded-lg px-2 py-1.5 ${o.confidence < 0.7 ? "bg-amber-500/10 border border-amber-500/40" : "bg-[var(--surface2)]"}`}>
                      <span className={`rounded px-1.5 py-0.5 text-[10px] font-extrabold text-black ${o.type === "door" ? "bg-amber-400" : o.type === "window" ? "bg-sky-300" : "bg-emerald-300"}`}>
                        {o.type.toUpperCase()}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-xs text-[var(--dim)]" title={o.notes}>
                        {o.type === "door"
                          ? (o.hinge ? `hinge ${o.hinge}, swings ${o.swing} · ` : "hinge/swing not read · ")
                          : ""}
                        {o.notes || `at ${fmtFt(o.x)} , ${fmtFt(o.z)}`}
                      </span>
                      <span className="w-20 flex-none">
                        <DimInput small label="Width" value={o.width} onCommit={(v) => patchOpening(o.id, { width: clamp(v, 0.8, 16) })} />
                      </span>
                      {o.type === "window" && (() => {
                        const eff = effectiveSillHead(floor, o, roomH);
                        return (
                          <>
                            <span className="w-20 flex-none">
                              <DimInput small allowZero label="Sill ht" value={eff.sill}
                                onCommit={(v) => patchOpening(o.id, { sill: clamp(v, 0, eff.head - 300 / 304.8) })} />
                            </span>
                            <span className="w-20 flex-none">
                              <DimInput small label="Head ht" value={eff.head}
                                onCommit={(v) => patchOpening(o.id, { head: clamp(v, eff.sill + 300 / 304.8, roomH) })} />
                            </span>
                          </>
                        );
                      })()}
                      <button type="button" aria-label={`Delete ${o.type} opening`} className="h-8 w-8 flex-none rounded bg-red-500/15 text-red-300"
                        onClick={() => setFloor((f) => (f ? { ...f, openings: f.openings.filter((x) => x.id !== o.id) } : f))}>✕</button>
                    </div>
                  ))}
                  {!floor.openings.length && <p className="text-sm text-[var(--dim)]">No openings detected — add doors/windows manually above.</p>}
                </div>
              </div>

              <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm">
                <input type="checkbox" aria-label="I checked the detected rooms sizes doors and windows against the plan" checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)} className="mt-1 h-5 w-5 flex-none accent-emerald-400" />
                <span>I checked the overlay — rooms, sizes, doors &amp; windows match my plan (amber items fixed or accepted).</span>
              </label>
              <button type="button" onClick={generate}
                className="w-full rounded-xl bg-[var(--accent)] py-3.5 text-base font-extrabold text-[var(--on-accent)] active:scale-[0.99]">
                Generate editable 3D floor ({floor.rooms.length} rooms) →
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function samplePlanImage(): string {
  const cv = document.createElement("canvas"); cv.width = 960; cv.height = 760;
  const g = cv.getContext("2d")!;
  g.fillStyle = "#f7f4ec"; g.fillRect(0, 0, 960, 760);
  g.strokeStyle = "#222"; g.lineWidth = 10;
  g.strokeRect(150, 110, 660, 540);
  g.lineWidth = 2; g.strokeStyle = "#999";
  g.strokeRect(162, 122, 636, 516);
  // window top, door bottom right
  g.fillStyle = "#f7f4ec"; g.fillRect(380, 100, 220, 22);
  g.strokeStyle = "#2277aa"; g.lineWidth = 4;
  g.beginPath(); g.moveTo(380, 110); g.lineTo(600, 110); g.moveTo(380, 122); g.lineTo(600, 122); g.stroke();
  g.fillStyle = "#f7f4ec"; g.fillRect(660, 640, 110, 22);
  g.strokeStyle = "#222"; g.lineWidth = 3;
  g.beginPath(); g.moveTo(660, 650); g.lineTo(660, 545); g.stroke();
  g.beginPath(); g.arc(660, 650, 105, -Math.PI / 2, 0); g.stroke();
  // bed + wardrobe outlines
  g.strokeStyle = "#666"; g.lineWidth = 3;
  g.strokeRect(330, 150, 300, 330);
  g.strokeRect(345, 165, 125, 70); g.strokeRect(490, 165, 125, 70);
  g.strokeRect(175, 200, 70, 360);
  g.fillStyle = "#222"; g.font = "600 30px monospace"; g.textAlign = "center";
  g.fillText("BED ROOM", 480, 545);
  g.font = "26px monospace";
  g.fillText("12'0\" x 10'6\"", 480, 585);
  g.fillText("W 5'0\"", 490, 88);
  g.fillText("D 3'0\"", 715, 700);
  g.save(); g.translate(105, 380); g.rotate(-Math.PI / 2); g.fillText("10'6\"", 0, 0); g.restore();
  g.fillText("12'0\"", 480, 705);
  return cv.toDataURL("image/png");
}

/* v8 migration for saved projects (any workspace): objects saved inside a
   wall are clamped flush out, windows get proper sill/head by room type.
   Warm-look restyle (once, flagged): pieces still wearing the OLD
   default colour take the new warm neutral default; anything the
   designer recoloured, gave a variant/reference/model to is untouched.
   Missing split AC / plant decor is added once at Standard+ density. */
const OLD_DEFAULT_COLORS: Record<string, [string, string]> = {
  bed: ["#7a5638", "#c9b8a3"], wardrobe: ["#8f6f52", "#ddd0ba"],
  tvunit: ["#5b4632", "#cbb79b"], sidetable: ["#7a5c40", "#d3c2a6"],
  sofa: ["#97836e", "#c4b096"], armchair: ["#8d7a66", "#bfae97"],
  dining: ["#8a6a4a", "#a97e56"], chair: ["#96684a", "#c4ae94"],
  desk: ["#8a6a4a", "#a97e56"], bookshelf: ["#6e5138", "#8a6a4a"],
  counter: ["#6e5138", "#8a6a4a"], rug: ["#a08b74", "#d8cbb4"],
  lamp: ["#d9b26a", "#e8dcc4"], bedlamp: ["#d9b26a", "#e8dcc4"],
  curtain: ["#cbbfa9", "#d6c3a3"], fan: ["#e8e2d6", "#a97e56"],
  cushion: ["#b0765a", "#bb8a6d"], throw: ["#b98a5e", "#e9dfcd"],
  wallart: ["#7d8a7c", "#c9b8a3"], coffeetable: ["#6e5138", "#e9e2d2"],
  vase: ["#8a7a68", "#a08b74"], pendant: ["#2b2b2b", "#b08d57"],
};
function migrateProjects(raw: Project[]): Project[] {
  return raw.map((proj) => {
    let migrated: Project = {
      ...proj,
      openings: (proj.openings ?? []).map((op) =>
        op.type === "window" && Math.abs(op.sill - 2.5) < 0.01 && Math.abs(op.height - 4) < 0.01
          ? { ...op, sill: 900 / 304.8, height: 1200 / 304.8 }
          : op),
      floor: proj.floor ? materialiseWindowHeights(clone(proj.floor), proj.roomH) : proj.floor,
    };
    if (!migrated.warmLook) {
      migrated = {
        ...migrated,
        warmLook: true,
        wallColor: migrated.wallColor === "#e6dbc8" ? "#f0e7d8" : migrated.wallColor,
        floorColor: migrated.floorColor === "#a87c50" ? "#e7dfd0" : migrated.floorColor,
        objects: migrated.objects.map((o) => {
          if (o.variant || o.refImage || o.refLink || o.meshId) return o;
          const pair = OLD_DEFAULT_COLORS[o.kind];
          if (pair && o.color === pair[0]) return { ...o, color: pair[1] };
          if (o.kind === "cushion" && o.color === "#c2a15c") return { ...o, color: "#cbb28a" };
          if (o.kind === "cushion" && o.color === "#93a48b") return { ...o, color: "#e9dfcd" };
          return o;
        }),
      };
      // add the new Standard decor (split AC, plant) once, only where
      // the room has none nearby and nothing tall/floor piece clashes
      if ((migrated.details ?? "standard") === "standard" || migrated.details === "full") {
        const fresh = generateDetails({ ...migrated, objects: migrated.objects.filter((o) => !o.detail) });
        const additions = fresh.filter((f) => {
          if (f.kind !== "ac" && f.kind !== "plant") return false;
          if (migrated.objects.some((o) => o.kind === f.kind && Math.hypot(o.x - f.x, o.z - f.z) < 3.5)) return false;
          if (f.kind === "plant" && migrated.objects.some((o) => o.kind !== "rug" && (o.y ?? 0) < 0.5
            && rectsOverlap(objRect(f), objRect(o), -0.06))) return false;
          return true;
        });
        if (additions.length) migrated = { ...migrated, objects: [...migrated.objects, ...additions] };
      }
    }
    return resolveAllObjects(migrated);
  });
}

/* ================= main app ================= */
type Screen = "home" | "trace" | "editor" | "render";
interface PendingImport { mesh: ImportedMesh; fileName: string; ft: [number, number, number]; unit: string }

export function App() {
  // Who is signed in right now (Darshit or Neel). Null = login page.
  // Accounts and projects are server-side; nothing is kept on-device.
  const [session, setSession] = useState<Account | null>(null);
  // Projects of the signed-in workspace only; loaded on sign-in, cleared on
  // logout so one user's interiors never show in another's workspace.
  const [projects, setProjects] = useState<Project[]>([]);
  const pilotTokenRef = useRef<string | null>(null);
  const [screen, setScreen] = useState<Screen>("home");
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<ViewMode>("orbit");
  const [snap, setSnap] = useState(true);
  const [dollhouse] = useState(false); // walls always full height
  const [panel, setPanel] = useState<"library" | "edit" | "room">("library");
  const [notice, setNotice] = useState("");
  const [guideExt, setGuideExt] = useState<string | null>(null);
  const [showGuide, setShowGuide] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [savedAt, setSavedAt] = useState<string>("");
  const [meshVersion, setMeshVersion] = useState(0);
  const history = useRef<{ past: Project[]; future: Project[] }>({ past: [], future: [] });
  const [, forceHist] = useState(0);
  const screenshotRef = useRef<(() => void) | null>(null);
  const walkCamRef = useRef<{ x: number; z: number; yaw: number } | null>(null);
  // Render-page reference flow: go to the exact thing, then come back
  // to the same Render page position with that row highlighted.
  const [renderReturn, setRenderReturn] = useState<null | { label: string; rowKey: string }>(null);
  const [highlightRow, setHighlightRow] = useState<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<{ x: number; z: number; dist: number; nonce: number } | null>(null);
  const renderScrollRef = useRef<HTMLDivElement>(null);
  const renderScrollTop = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const project = projects.find((p) => p.id === currentId) ?? null;
  const selected = project?.objects.find((o) => o.id === selectedId) ?? null;

  // Save one project into the signed-in pilot workspace on the server
  // (enforced server-side from the token).
  const saveProjectToServer = useCallback((proj: Project, acct: Account, token: string | null) => {
    const data = JSON.stringify({ ...proj, planImage: null });
    if (acct.ownerWorkspace) {
      api.saveProject({ id: proj.id, name: proj.name, data }).catch(() => { /* retried on next edit/sign-out */ });
    } else if (token) {
      api.pilotSaveProject({ token, id: proj.id, name: proj.name, data }).catch(() => { /* retried on next edit/sign-out */ });
    }
  }, []);
  // Token to scope server data (plan jobs, meshes, render queue):
  // omitted for the owner workspace so the server uses the verified
  // owner identity, exactly as before.
  const scopedToken = useCallback(
    () => (session?.ownerWorkspace ? null : pilotTokenRef.current),
    [session],
  );

  const signIn = useCallback((acct: Account, token: string, serverProjects: PilotServerProject[]) => {
    pilotTokenRef.current = token;
    const parsed: Project[] = [];
    for (const sp of serverProjects) {
      try { parsed.push(JSON.parse(sp.data) as Project); } catch { /* skip unreadable copy */ }
    }
    parsed.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    setProjects(migrateProjects(parsed));
    setSession(acct);
    setScreen("home"); setCurrentId(null); setSelectedId(null); setNotice("");
    history.current = { past: [], future: [] };
  }, []);
  const signOut = useCallback(() => {
    // Flush the current workspace to the server, then clear the session
    // (projects stay saved in the workspace).
    const token = pilotTokenRef.current;
    if (session) {
      for (const proj of projects) saveProjectToServer(proj, session, token);
    }
    if (token) api.pilotLogout({ token }).catch(() => { /* token expires server-side anyway */ });
    pilotTokenRef.current = null;
    setSession(null); setProjects([]);
    setScreen("home"); setCurrentId(null); setSelectedId(null); setNotice("");
    history.current = { past: [], future: [] };
  }, [projects, session, saveProjectToServer]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(""), 5200);
    return () => clearTimeout(t);
  }, [notice]);

  // Load imported meshes for the current project from the server +
  // autosave the project into the signed-in workspace (debounced).
  useEffect(() => {
    if (!project) return;
    let alive = true;
    (async () => {
      let loaded = false;
      for (const o of project.objects) {
        if (o.meshId && !meshCache.has(o.meshId)) {
          const d = await meshLoad(o.meshId, scopedToken());
          if (d) loaded = true;
        }
      }
      if (alive && loaded) setMeshVersion((v) => v + 1);
    })();
    const t = setTimeout(() => {
      if (!session) return;
      saveProjectToServer(project, session, pilotTokenRef.current);
      setSavedAt(new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    }, 600);
    return () => { alive = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.updatedAt, currentId]);

  // Flush the open project when the tab is hidden/closed so the last
  // edit is not lost with the debounce.
  useEffect(() => {
    if (!project || !session) return;
    const flush = () => saveProjectToServer(project, session, pilotTokenRef.current);
    const onVis = () => { if (document.visibilityState === "hidden") flush(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pagehide", flush);
    };
  }, [project, session, saveProjectToServer]);

  const updateProject = useCallback((next: Project, commit: boolean) => {
    setProjects((ps) => {
      const cur = ps.find((p) => p.id === next.id);
      if (commit && cur) {
        history.current.past.push(clone(cur));
        if (history.current.past.length > 100) history.current.past.shift();
        history.current.future = [];
        forceHist((v) => v + 1);
      }
      return ps.map((p) => (p.id === next.id ? { ...next, updatedAt: Date.now() } : p));
    });
  }, []);
  const mutate = useCallback((fn: (p: Project) => Project, commit = true) => {
    if (!project) return;
    updateProject(fn(clone(project)), commit);
  }, [project, updateProject]);

  const undo = useCallback(() => {
    if (!project || !history.current.past.length) return;
    const prev = history.current.past.pop()!;
    history.current.future.push(clone(project));
    setProjects((ps) => ps.map((p) => (p.id === project.id ? { ...prev, updatedAt: Date.now() } : p)));
    forceHist((v) => v + 1);
  }, [project]);
  const redo = useCallback(() => {
    if (!project || !history.current.future.length) return;
    const next = history.current.future.pop()!;
    history.current.past.push(clone(project));
    setProjects((ps) => ps.map((p) => (p.id === project.id ? { ...next, updatedAt: Date.now() } : p)));
    forceHist((v) => v + 1);
  }, [project]);

  useEffect(() => {
    if (screen !== "editor") return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
      else if ((e.key === "Delete" || e.key === "Backspace") && selectedId) {
        mutate((p) => ({ ...p, objects: p.objects.filter((o) => o.id !== selectedId) }));
        setSelectedId(null);
      } else if (e.key.toLowerCase() === "r" && selectedId) {
        mutate((p) => ({ ...p, objects: p.objects.map((o) => o.id === selectedId ? resolveObject(p, { ...o, rot: (o.rot + 15) % 360 }) : o) }));
      } else if (selectedId && view !== "walk" && e.key.startsWith("Arrow")) {
        // arrow nudge: 1 inch (Shift = 6 inch), stops flush at walls
        e.preventDefault();
        const step = e.shiftKey ? 0.5 : 1 / 12;
        const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const dz = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
        mutate((p) => ({
          ...p,
          objects: p.objects.map((o) => o.id === selectedId
            ? resolveObject(p, { ...o, x: o.x + dx, z: o.z + dz }, { x: o.x, z: o.z })
            : o),
        }));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [screen, undo, redo, selectedId, mutate, view]);

  const openProject = (p: Project) => {
    history.current = { past: [], future: [] };
    setCurrentId(p.id); setSelectedId(null); setView("orbit"); setScreen("editor");
  };
  const createFromPlan = (r: PlanResult) => {
    if (!session) return;
    const p = newProject(r.name, r.floor.overallW, r.floor.overallD, r.roomH, "plan");
    p.floor = r.floor;
    p.openings = [];
    p.planImage = r.planImage;
    p.objects = r.floor.rooms.length > 1 || (r.floor.furniture?.length ?? 0) > 0
      ? starterFloorFurniture(r.floor)
      : starterFurniture({ ...p, roomW: r.floor.rooms[0]?.w ?? p.roomW, roomD: r.floor.rooms[0]?.d ?? p.roomD })
          .map((o) => ({ ...o, x: o.x + (r.floor.rooms[0]?.x ?? 0), z: o.z + (r.floor.rooms[0]?.z ?? 0) }));
    const resolved = withFreshDetails(resolveAllObjects(p));
    setProjects((ps) => [resolved, ...ps]);
    const symbolCount = p.objects.filter((o) => !o.assumed).length;
    const assumedCount = p.objects.filter((o) => o.assumed).length;
    const detailCount = resolved.objects.filter((o) => o.detail).length;
    setNotice(`3D floor generated — ${r.floor.rooms.length} rooms, ${symbolCount} furniture piece(s) as drawn on plan${assumedCount ? `, ${assumedCount} assumed (marked in Selected panel)` : ""}, ${detailCount} room details added (lamps, curtains, rug…). Density control in Room panel.`);
    openProject(resolved);
  };
  const createManual = (name: string, w: number, d: number, h: number, kind: RoomKind = "bedroom") => {
    const p = newProject(name, w, d, h, "manual");
    p.manualKind = kind;
    p.objects = starterFurniture(p);
    const resolved = withFreshDetails(resolveAllObjects(p));
    setProjects((ps) => [resolved, ...ps]);
    setShowManual(false);
    openProject(resolved);
  };

  const addFurniture = (kind: string, x?: number, z?: number) => {
    if (!project) return;
    const f = FURNITURE.find((x2) => x2.kind === kind);
    if (!f) return;
    const yByKind: Record<string, number> = {
      bedlamp: 1.8, cushion: 430 / 304.8, throw: 560 / 304.8, wallart: 4.6, mirror: 3.2,
      towelrail: 2.62, shelf: 5.3, vase: 1.48, book: 1.48, jar: 2.82, chimney: 1900 / 304.8,
      fan: project.roomH - 0.95, ceilinglight: project.roomH - 0.5, pendant: project.roomH - 2.3,
    };
    const o: Obj = {
      id: uid(), kind: f.kind, name: f.name,
      x: x ?? project.roomW / 2, z: z ?? project.roomD / 2,
      rot: 0, w: f.w, d: f.d, h: f.h, color: f.color, y: yByKind[f.kind] ?? 0,
    };
    mutate((p) => ({ ...p, objects: [...p.objects, resolveObject(p, o)] }));
    setSelectedId(o.id);
    setNotice(`${f.name} added — drag it, wall snap is ${snap ? "on" : "off"}.`);
  };

  const handleFiles = async (files: File[]) => {
    const file = files[0];
    if (!file) return;
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (["skp", "max", "dwg", "3ds", "stl"].includes(ext)) { setGuideExt(ext); setShowGuide(true); return; }
    setImportBusy(true);
    try {
      const mesh = await importFile(file);
      const guess = guessFeet(mesh.size);
      setPendingImport({ mesh, fileName: file.name, ft: guess.ft, unit: guess.unit });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Import failed.");
    } finally { setImportBusy(false); }
  };
  const placeImport = async (ft: [number, number, number]) => {
    if (!pendingImport || !project) return;
    const meshId = uid();
    meshRawSize.set(meshId, pendingImport.mesh.size);
    const meshSaved = await meshStore(meshId, pendingImport.mesh.data, scopedToken());
    const name = pendingImport.fileName.replace(/\.[^.]+$/, "").slice(0, 40) || "Imported model";
    const o: Obj = {
      id: uid(), kind: "imported", name, meshId, meshRaw: pendingImport.mesh.size,
      x: project.roomW / 2, z: project.roomD / 2, rot: 0,
      w: Math.max(0.2, ft[0]), h: Math.max(0.2, ft[1]), d: Math.max(0.2, ft[2]),
      color: "#b8a48c",
    };
    mutate((p) => ({ ...p, objects: [...p.objects, resolveObject(p, o)] }));
    setSelectedId(o.id);
    setMeshVersion((v) => v + 1);
    setNotice(`${name} placed on floor at ${fmtFt(o.w)} × ${fmtFt(o.d)} × ${fmtFt(o.h)}. Drag / rotate / resize like library furniture.${meshSaved ? "" : " Note: this model is too large to save — re-import it after a reload."}`);
    setPendingImport(null);
  };

  /** Fit the designer's own GLB/OBJ/FBX onto ONE existing object (even a
      lamp): same place, same footprint/height, wall collision respected. */
  const replaceObjectModel = async (objId: string, file: File) => {
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (["skp", "max", "dwg", "3ds", "stl"].includes(ext)) { setGuideExt(ext); setShowGuide(true); return; }
    setImportBusy(true);
    try {
      const mesh = await importFile(file);
      const meshId = uid();
      meshRawSize.set(meshId, mesh.size);
      const meshSaved = await meshStore(meshId, mesh.data, scopedToken());
      mutate((p) => ({
        ...p,
        objects: p.objects.map((o) => o.id === objId
          ? resolveObject(p, { ...o, meshId, meshRaw: mesh.size, variant: undefined })
          : o),
      }));
      setMeshVersion((v) => v + 1);
      const target = project?.objects.find((o) => o.id === objId);
      setNotice(`Real model fitted to ${target?.name ?? "object"} — same place and size (${mesh.triangles.toLocaleString()} triangles). Resize above if needed.${meshSaved ? "" : " Note: this model is too large to save — re-import it after a reload."}`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Model import failed.");
    } finally { setImportBusy(false); }
  };

  const patchObj = (id: string, patch: Partial<Obj>, commit = true) => {
    let warning = "";
    mutate((p) => ({
      ...p,
      objects: p.objects.map((o) => {
        if (o.id !== id) return o;
        const merged = { ...o, ...patch };
        const geomChanged = patch.x !== undefined || patch.z !== undefined
          || patch.rot !== undefined || patch.w !== undefined || patch.d !== undefined;
        if (!geomChanged) return merged;
        const from = patch.x !== undefined || patch.z !== undefined ? { x: o.x, z: o.z } : undefined;
        const resolved = resolveObject(p, merged, from);
        const walls = buildWallRects(p);
        if (maxPenetration(resolved, walls) > 2 / 304.8) {
          warning = `${resolved.name} is bigger than the clear space here — it cannot fit without crossing a wall. Reduce its size or move it to a bigger room.`;
        } else if (resolved.kind !== "rug" && (resolved.y ?? 0) < 0.5 && (p.floor?.openings ?? []).some((op) => {
          const sr = doorSwingRect(op);
          return sr !== null && rectsOverlap(objRect(resolved), sr, -0.05);
        })) {
          warning = `${resolved.name} is in a door swing — the door will hit it.`;
        } else if (resolved.kind !== "rug" && (resolved.y ?? 0) < 0.5 && p.objects.some((other) =>
          other.id !== id && other.kind !== "rug" && (other.y ?? 0) < 0.5 && detailVisible(p, other) && rectsOverlap(objRect(resolved), objRect(other), -0.02))) {
          warning = `${resolved.name} overlaps another furniture piece.`;
        }
        return resolved;
      }),
    }), commit);
    if (warning) setNotice(warning);
  };

  const backToRender = useCallback(() => {
    setScreen("render");
    requestAnimationFrame(() => {
      if (renderScrollRef.current) renderScrollRef.current.scrollTop = renderScrollTop.current;
    });
  }, []);
  // From the Render checklist: go back to that exact thing in the editor,
  // selected + camera focused, reference panel open.
  const goToThing = useCallback((rowKey: string, label: string, objId?: string) => {
    renderScrollTop.current = renderScrollRef.current?.scrollTop ?? 0;
    setHighlightRow(rowKey);
    setRenderReturn({ label, rowKey });
    if (objId) {
      setSelectedId(objId);
      setPanel("edit");
      setView((v) => (v === "walk" ? "orbit" : v));
      const o = project?.objects.find((x) => x.id === objId);
      if (o) setFocusTarget({ x: o.x, z: o.z, dist: clamp(Math.max(o.w, o.d) * 2.8, 7, 22), nonce: Date.now() });
    } else {
      setPanel("room");
    }
    setScreen("editor");
    setNotice(`Add the reference for ${label} here, then tap Back to Render.`);
  }, [project]);

  if (!session) {
    return <LockScreen onSignIn={signIn} />;
  }

  /* ---------- trace ---------- */
  if (screen === "trace") {
    return (
      <>
        <PlanScreen sessionToken={scopedToken()} onBack={() => setScreen("home")} onGenerate={createFromPlan} />
        {notice && <Notice text={notice} />}
      </>
    );
  }

  /* ---------- home ---------- */
  if (screen === "home" || !project) {
    return (
      <div className="min-h-dvh bg-[var(--bg)] pb-safe">
        <header className="sticky top-0 z-20 border-b border-[var(--border)] bg-[var(--bg)]/95 pt-safe backdrop-blur">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-3 py-3">
            <div className="mr-auto">
              <div className="font-extrabold">Interior Builder <span className="text-cyan-300">V1</span></div>
              <div className="text-xs text-[var(--dim)]">Signed in as <b className="text-[var(--text)]">{session.name}</b> · {session.pilot ? "pilot workspace" : "owner workspace"}</div>
            </div>
            <span className="mono rounded-lg bg-emerald-500/15 px-3 py-2 text-sm font-semibold text-emerald-200">
              ∞ unlimited interiors
            </span>
            <Btn onClick={() => { setGuideExt(null); setShowGuide(true); }}>SKP/MAX guide</Btn>
            <Btn onClick={signOut} label="Log out / switch user">⇄ Log out</Btn>
          </div>
        </header>
        <main className="mx-auto max-w-6xl px-3 py-5">
          <div className="grid gap-3 sm:grid-cols-2">
            <button type="button" onClick={() => setScreen("trace")}
              className="blueprint rounded-2xl border border-cyan-400/40 bg-cyan-400/5 p-5 text-left active:scale-[0.99]">
              <div className="text-2xl">🗺️ → 🛋️</div>
              <div className="mt-2 text-lg font-extrabold">2D plan → 3D floor</div>
              <p className="mt-1 text-sm text-[var(--dim)]">Upload a single-room or full-floor plan — PNG, JPG, WEBP, PDF or DXF. Rooms, printed sizes, doors &amp; windows are read automatically, overlaid on your plan for checking, then generated as editable 3D in the exact plan shape. Unlimited.</p>
            </button>
            <button type="button" onClick={() => setShowManual(true)}
              className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 text-left active:scale-[0.99]">
              <div className="text-2xl">📐</div>
              <div className="mt-2 text-lg font-extrabold">Manual room — exact size</div>
              <p className="mt-1 text-sm text-[var(--dim)]">Type room W × D × H in ft/inch and start editing.</p>
            </button>
          </div>

          <h2 className="mt-7 text-lg font-bold">Your projects</h2>
          {projects.length === 0 ? (
            <p className="mt-2 rounded-xl border border-dashed border-[var(--border)] p-5 text-sm text-[var(--dim)]">
              No projects yet. Start from a plan or a manual room — a starter bedroom layout is placed for you, every piece editable.
            </p>
          ) : (
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {projects.map((p) => (
                <div key={p.id} className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-3">
                  <button type="button" onClick={() => openProject(p)} className="block w-full text-left" aria-label={`Open ${p.name}`}>
                    <svg viewBox={`0 0 ${p.roomW} ${p.roomD}`} className="h-32 w-full rounded-lg bg-[#0d141c]" role="img" aria-label={`Top view of ${p.name}`}>
                      <rect x="0.15" y="0.15" width={p.roomW - 0.3} height={p.roomD - 0.3} fill="none" stroke="#22d3ee" strokeWidth="0.18" />
                      {p.floor?.rooms.map((r) => (
                        <rect key={r.id} x={r.x} y={r.z} width={r.w} height={r.d}
                          fill="rgba(52,211,153,.14)" stroke="#34d399" strokeWidth="0.09" />
                      ))}
                      {p.objects.map((o) => (
                        <rect key={o.id} x={o.x - o.w / 2} y={o.z - o.d / 2} width={o.w} height={o.d}
                          fill="rgba(34,211,238,.25)" stroke="#22d3ee" strokeWidth="0.05"
                          transform={`rotate(${o.rot} ${o.x} ${o.z})`} />
                      ))}
                    </svg>
                    <div className="mt-2 font-bold">{p.name}</div>
                    <div className="mono text-xs text-[var(--dim)]">
                      {fmtFt(p.roomW)} × {fmtFt(p.roomD)}{p.floor ? ` · ${p.floor.rooms.length} rooms` : ""} · {p.objects.length} objects · {p.source === "plan" ? "from plan" : "manual"} · {new Date(p.updatedAt).toLocaleDateString()}
                    </div>
                  </button>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Btn kind="primary" label={`Render photo for ${p.name}`} onClick={() => { openProject(p); setScreen("render"); }}>📷 Render</Btn>
                    <Btn onClick={() => openProject(p)}>Open</Btn>
                    <Btn onClick={() => {
                      const copy = clone(p); copy.id = uid(); copy.name = `${p.name} copy`; copy.updatedAt = Date.now();
                      setProjects((ps) => [copy, ...ps]);
                      saveProjectToServer(copy, session, pilotTokenRef.current);
                    }}>Duplicate</Btn>
                    <Btn kind="danger" onClick={() => {
                      setProjects((ps) => ps.filter((x) => x.id !== p.id));
                      if (session.ownerWorkspace) {
                        api.deleteProject({ id: p.id }).catch(() => { /* delete retried never; project already gone here */ });
                      } else if (pilotTokenRef.current) {
                        api.pilotDeleteProject({ token: pilotTokenRef.current, id: p.id }).catch(() => { /* project already gone here */ });
                      }
                    }}>Delete</Btn>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="mt-7 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 text-sm leading-relaxed">
            <h3 className="font-bold">V1 honest limits (no fake claims)</h3>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-slate-300">
              <li>2D→3D reads PNG / JPG / WEBP / PDF (pick the plan page) / DXF automatically (rooms, printed sizes, doors, windows, printed ceiling height) and always shows a correction overlay first — check amber items, the reader can misread faint symbols.</li>
              <li>The 3D floor follows the exact plan outline — L-shape, cut corner, angled walls, open areas, void. Walls are full height (printed height, else regular 10 ft). SKP/DWG need one export step (PDF/DXF/DAE) — guide inside.</li>
              <li>GLB / OBJ / FBX / DAE (SketchUp) import works in-browser. SKP / MAX / DWG need one export step — guide inside.</li>
              <li>Sign-in (name + PIN) is checked on the server; each workspace keeps its own projects on the server, separate from the others. No payment yet.</li>
              <li>Export ZIP from the Room panel: GLB + DAE (SketchUp) + FBX + OBJ/MTL (3ds Max) + DXF plan, real size, room detailing included. Render page (big 📷 Render button): camera, reference checklist for every object including lamps, then the AI render photo.</li>
            </ul>
          </div>
        </main>
        {notice && <Notice text={notice} />}
        {showGuide && <GuideModal ext={guideExt ?? undefined} onClose={() => setShowGuide(false)} />}
        {showManual && <ManualModal onClose={() => setShowManual(false)} onCreate={createManual} />}
      </div>
    );
  }

  /* ---------- render page (separate full screen) ---------- */
  if (screen === "render") {
    const steps = [
      { id: "render-step-1", label: "1 · Camera" },
      { id: "render-step-2", label: "2 · References" },
      { id: "render-step-3", label: "3 · Render photo" },
      { id: "render-step-4", label: "4 · Result" },
    ];
    return (
      <div className="flex h-dvh flex-col bg-[var(--bg)]">
        <header className="z-20 border-b border-[var(--border)] bg-[var(--surface)] pt-safe">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-3 py-2.5">
            <Btn label="Back to design" onClick={() => { setRenderReturn(null); setScreen("editor"); }}>← Back to design</Btn>
            <div className="mr-auto min-w-0">
              <div className="truncate font-extrabold">📷 Render photo</div>
              <div className="truncate text-xs text-[var(--dim)]">{project.name} · {fmtFt(project.roomW)} × {fmtFt(project.roomD)} × {fmtFt(project.roomH)} high</div>
            </div>
            <span className="text-xs font-semibold text-[var(--dim)]">{session.name}</span>
          </div>
          <nav className="mx-auto flex max-w-6xl gap-1.5 overflow-x-auto px-3 pb-2.5" aria-label="Render steps">
            {steps.map((st) => (
              <button key={st.id} type="button" aria-label={`Go to ${st.label}`}
                onClick={() => document.getElementById(st.id)?.scrollIntoView({ behavior: "smooth", block: "start" })}
                className="shrink-0 rounded-full bg-[var(--surface2)] px-3.5 py-2 text-sm font-bold ring-1 ring-[var(--border)] active:bg-[var(--accent)] active:text-[var(--on-accent)]">
                {st.label}
              </button>
            ))}
          </nav>
        </header>
        <div ref={renderScrollRef} className="min-h-0 flex-1 overflow-y-auto pb-safe">
          <main className="mx-auto max-w-6xl px-3 py-4">
            <RenderPanel project={project} walkCamRef={walkCamRef}
              onCamera={(c) => mutate((p) => ({ ...p, camera: c }), false)}
              onWallRefs={(refs) => mutate((p) => ({ ...p, wallRefs: refs }))}
              onWallDesign={(d) => mutate((p) => ({ ...p, wallDesign: d }))}
              onGoToThing={goToThing}
              highlightKey={highlightRow}
              onPatchObject={patchObj}
              pilotToken={scopedToken()}
              notify={setNotice} />
          </main>
        </div>
        {notice && <Notice text={notice} />}
      </div>
    );
  }

  /* ---------- editor ---------- */
  return (
    <div className="flex h-dvh flex-col bg-[var(--bg)]">
      <header className="z-20 border-b border-[var(--border)] bg-[var(--surface)] pt-safe">
        <div className="flex flex-wrap items-center gap-1.5 px-2 py-2">
          <Btn onClick={() => setScreen("home")} label="Back to projects">←</Btn>
          <input {...FIELDS.saveProject.name} aria-label="Project name" value={project.name}
            onChange={(e) => mutate((p) => ({ ...p, name: e.target.value }), false)}
            className="min-w-0 flex-1 rounded-lg border border-transparent bg-transparent px-2 py-1.5 font-bold focus:border-[var(--border)] sm:max-w-56" />
          <span className="mono hidden text-[11px] text-[var(--dim)] md:inline">{savedAt ? `autosaved ${savedAt}` : "autosave on"}</span>
          <Btn label="Undo" disabled={!history.current.past.length} onClick={undo}>↩ Undo</Btn>
          <Btn label="Redo" disabled={!history.current.future.length} onClick={redo}>↪ Redo</Btn>
          <div className="flex overflow-hidden rounded-lg border border-[var(--border)]" role="group" aria-label="View mode">
            {(["top", "orbit", "walk"] as ViewMode[]).map((v) => (
              <button key={v} type="button" aria-label={`${v} view`} onClick={() => setView(v)}
                className={`px-3 py-2 text-sm font-semibold capitalize ${view === v ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)]"}`}>
                {v === "orbit" ? "3D" : v}
              </button>
            ))}
          </div>
          <button type="button" aria-label="Open Render page" onClick={() => setScreen("render")}
            className="rounded-lg bg-[var(--accent)] px-4 py-2.5 text-sm font-extrabold text-[var(--on-accent)] active:scale-[0.98]">
            📷 Render
          </button>
          <Btn onClick={() => screenshotRef.current?.()} label="Save PNG of current view">PNG</Btn>
          <span className="text-xs font-semibold text-[var(--dim)]">{session.name}</span>
          <Btn onClick={signOut} label="Log out / switch user">⇄ Log out</Btn>
        </div>
      </header>

      {renderReturn && (
        <div className="flex flex-wrap items-center gap-2 border-b border-emerald-400/40 bg-emerald-400/10 px-3 py-2">
          <span className="min-w-0 flex-1 text-sm font-bold">Adding reference: {renderReturn.label}</span>
          <button type="button" aria-label="Back to Render page" onClick={backToRender}
            className="rounded-lg bg-[var(--accent)] px-4 py-2.5 text-sm font-extrabold text-[var(--on-accent)]">
            ← Back to Render
          </button>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="relative min-h-[46dvh] flex-1 lg:min-h-0">
          <EditorCanvas
            project={project} selectedId={selectedId} view={view} snap={snap} dollhouse={dollhouse}
            meshVersion={meshVersion} screenshotRef={screenshotRef} walkCamRef={walkCamRef}
            focusTarget={focusTarget}
            onNudgeSelected={(dx, dz) => { if (selected) patchObj(selected.id, { x: selected.x + dx, z: selected.z + dz }); }}
            onRotateSelected={() => { if (selected) patchObj(selected.id, { rot: (selected.rot + 15) % 360 }); }}
            onSelect={(id) => { setSelectedId(id); if (id) setPanel("edit"); }}
            onMoveCommit={(id, x, z, wall) => {
              patchObj(id, { x, z });
              if (wall) setNotice(`Snapped flush to ${wall}.`);
            }}
            onDropKind={(kind, x, z) => addFurniture(kind, x, z)}
            onToggleDoor={(id) => mutate((p) => ({
              ...p,
              floor: p.floor ? { ...p.floor, openings: p.floor.openings.map((o) => (o.id === id ? { ...o, openDeg: (o.openDeg ?? 0) > 4 ? 0 : 75 } : o)) } : p.floor,
            }))}
            onDropFiles={handleFiles}
          />
        </div>

        <aside className="flex max-h-[54dvh] w-full flex-col border-t border-[var(--border)] bg-[var(--surface)] pb-safe lg:max-h-none lg:w-80 lg:border-l lg:border-t-0">
          <div className="flex gap-1 p-2" role="tablist" aria-label="Editor panels">
            {(["library", "edit", "room"] as const).map((t) => (
              <button key={t} type="button" role="tab" aria-selected={panel === t} aria-label={`${t} panel`} onClick={() => setPanel(t)}
                className={`flex-1 rounded-lg py-2.5 text-sm font-bold ${panel === t ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)]"}`}>
                {t === "library" ? "Add" : t === "edit" ? "Selected" : "Room"}
              </button>
            ))}
            <button type="button" aria-label="Open Render page from panel" onClick={() => setScreen("render")}
              className="flex-1 rounded-lg bg-emerald-400/20 py-2.5 text-sm font-extrabold text-emerald-200 ring-1 ring-emerald-400/50">
              📷 Render
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
            {panel === "library" && (
              <div>
                <p className="text-xs text-[var(--dim)]">Tap to add, or drag onto the room. Everything is lightweight procedural geometry — no heavy textures, drag stays smooth.</p>
                <div className="mt-2 grid grid-cols-3 gap-2 lg:grid-cols-2">
                  {FURNITURE.map((f) => (
                    <button key={f.kind} type="button" draggable aria-label={`Add ${f.name}`}
                      onDragStart={(e) => e.dataTransfer.setData("application/x-furniture", f.kind)}
                      onClick={() => addFurniture(f.kind)}
                      className="rounded-xl border border-[var(--border)] bg-[var(--surface2)] p-2 text-left active:scale-[0.98]">
                      <span className="block h-8 rounded" style={{ background: `linear-gradient(135deg, ${shadeHex(f.color, 1.25)}, ${shadeHex(f.color, 0.75)})` }} />
                      <span className="mt-1 block text-[13px] font-bold">{f.name}</span>
                      <span className="mono block text-[10px] text-[var(--dim)]">{fmtFt(f.w)}×{fmtFt(f.d)}×{fmtFt(f.h)}</span>
                    </button>
                  ))}
                </div>
                <div className="mt-4 rounded-xl border border-dashed border-cyan-400/40 bg-cyan-400/5 p-3">
                  <div className="font-bold">Import your own 3D file</div>
                  <p className="mt-1 text-xs text-[var(--dim)]">GLB / OBJ / FBX / DAE — your SketchUp/3ds Max chair etc. SketchUp: File &gt; Export &gt; 3D Model &gt; DAE. Drag the file onto the room, or:</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Btn kind="primary" onClick={() => fileInputRef.current?.click()}>{importBusy ? "Reading…" : "Choose file"}</Btn>
                    <Btn onClick={() => { setGuideExt(null); setShowGuide(true); }}>SKP / MAX guide</Btn>
                  </div>
                  <input ref={fileInputRef} aria-label="Import 3D file" type="file" accept=".glb,.obj,.fbx,.skp,.max,.dwg,.dae,.stl" className="hidden"
                    onChange={(e) => { const files = Array.from(e.target.files ?? []); if (files.length) void handleFiles(files); e.target.value = ""; }} />
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Btn onClick={() => {
                    const objs: Obj[] = [];
                    for (let i = 0; i < 40; i++) {
                      const f = FURNITURE.find((x) => x.kind === "chair")!;
                      objs.push({
                        id: uid(), kind: "chair", name: `Chair ${i + 1}`,
                        x: 1.2 + (i % 8) * ((project.roomW - 2.4) / 7),
                        z: 1.2 + Math.floor(i / 8) * ((project.roomD - 2.4) / 4),
                        rot: (i * 37) % 360, w: f.w, d: f.d, h: f.h, color: OBJ_COLORS[i % OBJ_COLORS.length]!,
                      });
                    }
                    mutate((p) => ({ ...p, objects: [...p.objects, ...objs.map((o) => resolveObject(p, o))] }));
                    setNotice("Stress test: 40 chairs added. Drag one and watch the FPS meter — it should stay smooth.");
                  }}>Stress test: +40 chairs</Btn>
                  <Btn kind="danger" onClick={() => { mutate((p) => ({ ...p, objects: [] })); setSelectedId(null); }}>Clear furniture</Btn>
                </div>
              </div>
            )}

            {panel === "edit" && (
              selected ? (
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <input aria-label="Object name" value={selected.name}
                      onChange={(e) => patchObj(selected.id, { name: e.target.value })}
                      className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[#0d141c] px-2 py-2 font-bold" />
                    {selected.meshId && <span className="rounded bg-cyan-400/15 px-2 py-1 text-[11px] font-bold text-cyan-200">IMPORTED</span>}
                    {selected.assumed && <span className="rounded bg-amber-400/20 px-2 py-1 text-[11px] font-bold text-amber-200">ASSUMED</span>}
                    {selected.detail && <span className="rounded bg-emerald-400/20 px-2 py-1 text-[11px] font-bold text-emerald-200">DETAIL</span>}
                  </div>
                  {selected.assumed && (
                    <p className="rounded-lg bg-amber-500/10 px-2 py-1.5 text-xs text-amber-200">
                      Assumed placement — this piece was not drawn on the plan. Drag/rotate it freely.
                    </p>
                  )}
                  {!selected.assumed && selected.backWall && (
                    <p className="text-xs text-[var(--dim)]">Facing as drawn on plan: back/head against the {selected.backWall === "N" ? "north" : selected.backWall === "E" ? "east" : selected.backWall === "S" ? "south" : "west"} wall.</p>
                  )}
                  <div className="rounded-xl border border-cyan-400/40 bg-cyan-400/5 p-3">
                    <div className="text-sm font-extrabold">1 · Change with real model</div>
                    <p className="mt-0.5 text-xs text-[var(--dim)]">Pick a ready design, or fit your own GLB / OBJ / FBX / DAE file on this exact {selected.name.toLowerCase()} — same place, same size.</p>
                    {(VARIANTS[selected.kind as FurnitureKind] ?? []).length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={`Real model designs for ${selected.name}`}>
                        {(VARIANTS[selected.kind as FurnitureKind] ?? []).map((v) => {
                          const active = !selected.meshId && (selected.variant ?? VARIANTS[selected.kind as FurnitureKind]![0]!.id) === v.id;
                          return (
                            <button key={v.id} type="button" aria-label={`Use ${v.name} model for ${selected.name}`} aria-pressed={active}
                              onClick={() => patchObj(selected.id, { variant: v.id, color: v.color, meshId: undefined, meshRaw: undefined })}
                              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13px] font-bold ${active ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)]"}`}>
                              <span className="h-3.5 w-3.5 rounded-full border border-black/30" style={{ background: v.color }} />
                              {v.name}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <label className="cursor-pointer rounded-lg bg-[var(--surface2)] px-3 py-2 text-sm font-bold ring-1 ring-[var(--border)]">
                        {importBusy ? "Reading model…" : selected.meshId ? "Replace with my model file" : "Import my model file"}
                        <input aria-label={`Import real model file for ${selected.name}`} type="file" accept=".glb,.obj,.fbx,.skp,.max,.dwg,.dae,.stl" className="hidden"
                          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void replaceObjectModel(selected.id, f); }} />
                      </label>
                      {selected.meshId && (
                        <Btn kind="danger" label={`Remove imported model from ${selected.name}`}
                          onClick={() => patchObj(selected.id, { meshId: undefined, meshRaw: undefined })}>Remove model</Btn>
                      )}
                    </div>
                    {selected.meshId && <p className="mt-1.5 text-xs text-cyan-200">Your imported model is fitted to this size. It keeps its file colours.</p>}
                  </div>
                  <div id="reference-box" className={`rounded-xl border bg-emerald-400/5 p-3 ${renderReturn ? "border-emerald-300 ring-2 ring-emerald-400/60" : "border-emerald-400/40"}`}>
                    <div className="flex items-center gap-2">
                      <div className="text-sm font-extrabold">2 · Give reference image</div>
                      {selected.refImage
                        ? <span className="rounded bg-emerald-400/20 px-2 py-0.5 text-[11px] font-extrabold text-emerald-200">REFERENCE ✓</span>
                        : <span className="rounded bg-amber-400/20 px-2 py-0.5 text-[11px] font-extrabold text-amber-200">NO REFERENCE</span>}
                    </div>
                    <p className="mt-0.5 text-xs text-[var(--dim)]">Photo of the exact {selected.name.toLowerCase()} you want — the AI render will copy this design on this object.</p>
                    {selected.refImage && (
                      <img src={selected.refImage} alt={`Reference for ${selected.name}`} className="mt-2 max-h-44 w-full rounded-lg object-contain bg-black/30" />
                    )}
                    <div className="mt-2 flex flex-wrap gap-2">
                      <label className="cursor-pointer rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-bold text-[var(--on-accent)]">
                        {selected.refImage ? "Change reference photo" : "Attach reference photo"}
                        <input aria-label={`Attach reference photo for ${selected.name}`} type="file" accept="image/*" className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0]; e.target.value = "";
                            if (!f) return;
                            void downscaleImage(f).then((dataUrl) => {
                              patchObj(selected.id, { refImage: dataUrl });
                              setNotice(`Reference attached to ${selected.name}. Tap Back to Render to continue.`);
                            }).catch(() => setNotice("Could not read that image."));
                          }} />
                      </label>
                      {selected.refImage && <Btn kind="danger" label={`Remove reference photo from ${selected.name}`} onClick={() => patchObj(selected.id, { refImage: undefined })}>Remove photo</Btn>}
                    </div>
                    <input aria-label="Reference link" placeholder="Reference link (optional) https://…"
                      value={selected.refLink ?? ""}
                      onChange={(e) => patchObj(selected.id, { refLink: e.target.value })}
                      className="mt-2 w-full rounded-lg border border-[var(--border)] bg-[#0d141c] px-2 py-2 text-sm" />
                    {selected.refLink && (
                      <a href={selected.refLink} target="_blank" rel="noreferrer" className="mt-1 block truncate text-xs text-cyan-300 underline">
                        Open reference link
                      </a>
                    )}
                    {renderReturn && (
                      <button type="button" aria-label="Back to Render after adding reference" onClick={backToRender}
                        className="mt-3 w-full rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--on-accent)]">
                        ✓ Done — Back to Render
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <DimInput small label="Width" value={selected.w} onCommit={(v) => patchObj(selected.id, { w: clamp(v, 0.2, 30) })} />
                    <DimInput small label="Depth" value={selected.d} onCommit={(v) => patchObj(selected.id, { d: clamp(v, 0.2, 30) })} />
                    <DimInput small label={selected.kind === "bed" ? "Headboard ht" : "Height"} value={selected.h}
                      onCommit={(v) => patchObj(selected.id, { h: selected.kind === "bed" ? clamp(v, 2.5, 6) : clamp(v, 0.05, 20) })} />
                  </div>
                  {selected.kind === "bed" && (
                    <p className="text-xs text-[var(--dim)]">Bed: frame top 1'1" (340mm) · mattress top 1'8" (520mm) · headboard height above is only the headboard.</p>
                  )}
                  <div className="grid grid-cols-3 gap-2">
                    <DimInput small allowZero label="X from left wall" value={selected.x} onCommit={(v) => patchObj(selected.id, { x: v })} />
                    <DimInput small allowZero label="Z from back wall" value={selected.z} onCommit={(v) => patchObj(selected.id, { z: v })} />
                    <DimInput small allowZero label="Base height" value={selected.y ?? 0} onCommit={(v) => patchObj(selected.id, { y: clamp(v, 0, project.roomH) })} />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Nudge 1"</span>
                    <div className="grid grid-cols-3 gap-1">
                      <span />
                      <Btn label="Nudge object toward back wall" onClick={() => patchObj(selected.id, { z: selected.z - 1 / 12 })}>↑</Btn>
                      <span />
                      <Btn label="Nudge object left" onClick={() => patchObj(selected.id, { x: selected.x - 1 / 12 })}>←</Btn>
                      <Btn label="Nudge object toward front wall" onClick={() => patchObj(selected.id, { z: selected.z + 1 / 12 })}>↓</Btn>
                      <Btn label="Nudge object right" onClick={() => patchObj(selected.id, { x: selected.x + 1 / 12 })}>→</Btn>
                    </div>
                    <span className="text-xs text-[var(--dim)]">Stops flush at walls. Arrow keys work too (Shift = 6").</span>
                  </div>
                  <div>
                    <div className="mb-1 flex justify-between text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">
                      <span>Rotation</span><span className="mono">{Math.round(selected.rot)}°</span>
                    </div>
                    <input aria-label="Rotation degrees" type="range" min={0} max={359} value={selected.rot}
                      onChange={(e) => patchObj(selected.id, { rot: Number(e.target.value) }, false)} className="w-full accent-cyan-400" />
                    <div className="flex gap-2">
                      {[0, 45, 90, 180, 270].map((r) => (
                        <Btn key={r} onClick={() => patchObj(selected.id, { rot: r })}>{r}°</Btn>
                      ))}
                    </div>
                  </div>
                  {!selected.meshId && (
                    <Swatches label={selected.kind === "wardrobe" ? "Wardrobe laminate" : "Color"} colors={OBJ_COLORS}
                      value={selected.color} onPick={(c) => patchObj(selected.id, { color: c })} />
                  )}
                  {selected.meshId && <p className="text-xs text-[var(--dim)]">Imported model keeps its file colors. Resize above to real-world size; it moves/rotates/snaps like library furniture.</p>}
                  <div className="flex flex-wrap gap-2">
                    <Btn onClick={() => {
                      const copy: Obj = { ...selected, id: uid(), name: `${selected.name} copy`, x: selected.x + 1, z: selected.z + 1 };
                      mutate((p) => ({ ...p, objects: [...p.objects, resolveObject(p, copy, { x: selected.x, z: selected.z })] }));
                      setSelectedId(copy.id);
                    }}>Duplicate</Btn>
                    <Btn onClick={() => {
                      const walls = buildWallRects(project);
                      const candX = snapToWalls(selected, { x: selected.x, z: selected.z }, walls, 999, "x");
                      const candZ = snapToWalls(selected, { x: selected.x, z: selected.z }, walls, 999, "z");
                      const target = Math.abs(candX.x - selected.x) <= Math.abs(candZ.z - selected.z) ? candX : candZ;
                      const resolved = resolveObject(project, { ...selected, x: target.x, z: target.z }, { x: selected.x, z: selected.z });
                      patchObj(selected.id, { x: resolved.x, z: resolved.z });
                      const near = nearestWallGap(resolved, walls);
                      if (near && near.gapFt <= 2 / 304.8) setNotice(`Snapped flush to ${near.label}.`);
                      else setNotice("Could not snap flush — something is in the way.");
                    }}>Snap to nearest wall</Btn>
                    <Btn kind="danger" onClick={() => {
                      mutate((p) => ({ ...p, objects: p.objects.filter((o) => o.id !== selected.id) }));
                      setSelectedId(null);
                    }}>Delete</Btn>
                  </div>
                  <p className="text-xs text-[var(--dim)]">Keys: R rotate 15° · Delete remove · Ctrl+Z undo · Ctrl+Shift+Z redo</p>
                </div>
              ) : (
                <p className="text-sm text-[var(--dim)]">Tap anything in the room — bed, lamp, cushion, curtain — to change its real model or give its reference image. Or add something from Library.</p>
              )
            )}

            {panel === "room" && (
              <div className="space-y-4">
                <div id="surface-reference-box" className={`rounded-xl border bg-emerald-400/5 p-3 ${renderReturn && !selected ? "border-emerald-300 ring-2 ring-emerald-400/60" : "border-emerald-400/40"}`}>
                  <div className="font-bold">Wall / floor / ceiling reference</div>
                  <p className="mt-0.5 text-xs text-[var(--dim)]">Photo of the paint, panel, flooring or ceiling design you want. The AI render copies it at the same height.</p>
                  <div className="mt-2 space-y-1.5">
                    {(() => {
                      const room = focusRoomRect(project);
                      const surfaces = ["North wall", "South wall", "East wall", "West wall", "Floor", "Ceiling"];
                      return surfaces.map((name) => {
                        const key = `${room.name} — ${name}`;
                        const ref = (project.wallRefs ?? []).find((r) => r.wallKey === key);
                        const isTarget = renderReturn?.rowKey === key;
                        return (
                          <div key={key} className={`flex items-center gap-2 rounded-lg p-2 ${isTarget ? "bg-emerald-400/15 ring-1 ring-emerald-300" : "bg-[#0d141c]"}`}>
                            {ref?.refImage
                              ? <img src={ref.refImage} alt={`Reference for ${name}`} className="h-9 w-9 shrink-0 rounded object-cover" />
                              : <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-[var(--surface2)] text-[9px] font-extrabold text-[var(--dim)]">{name.split(" ")[0]}</span>}
                            <span className="min-w-0 flex-1 truncate text-sm font-bold">{name}</span>
                            <label className={`shrink-0 cursor-pointer rounded-lg px-2.5 py-2 text-[12px] font-extrabold ${ref?.refImage ? "bg-emerald-400/20 text-emerald-200" : "bg-[var(--accent)] text-[var(--on-accent)]"}`}>
                              {ref?.refImage ? "Change ✓" : "Add photo"}
                              <input aria-label={`Add reference photo for ${name}`} type="file" accept="image/*" className="hidden"
                                onChange={(e) => {
                                  const f = e.target.files?.[0]; e.target.value = "";
                                  if (!f) return;
                                  void downscaleImage(f).then((dataUrl) => {
                                    const rest = (project.wallRefs ?? []).filter((r) => r.wallKey !== key);
                                    mutate((p) => ({ ...p, wallRefs: [...rest, { id: uid(), wallKey: key, label: name, refImage: dataUrl }] }));
                                    setNotice(`Reference attached: ${name}. Tap Back to Render to continue.`);
                                  }).catch(() => setNotice("Could not read that image."));
                                }} />
                            </label>
                          </div>
                        );
                      });
                    })()}
                  </div>
                  {renderReturn && (
                    <button type="button" aria-label="Back to Render after adding surface reference" onClick={backToRender}
                      className="mt-3 w-full rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--on-accent)]">
                      ✓ Done — Back to Render
                    </button>
                  )}
                </div>
                <div className="rounded-xl border border-emerald-400/30 bg-emerald-400/5 p-3">
                  <div className="font-bold">Room detailing</div>
                  <p className="mt-1 text-xs text-[var(--dim)]">
                    Warm finished look like an actual room: cove ceiling with LED strip + spots, panelled feature wall
                    with backlight, layered curtains with pelmet, bedside lamps, rug, cushions, split AC, plant, skirting + cornice.
                    Every piece is editable/removable in Selected panel.
                    {" "}{project.objects.filter((o) => o.detail).length} detail piece(s) in this project.
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Detail density">
                    {(["off", "minimal", "standard", "full"] as DetailDensity[]).map((d) => (
                      <button key={d} type="button" aria-label={`Details ${d}`}
                        onClick={() => mutate((p) => ({ ...p, details: d }))}
                        className={`rounded-lg px-3 py-2 text-sm font-bold capitalize ${(project.details ?? "standard") === d ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)]"}`}>
                        {d}
                      </button>
                    ))}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <Btn kind="primary" label="Add or refresh room details" onClick={() => {
                      let count = 0;
                      mutate((p) => { const next = withFreshDetails(p); count = next.objects.filter((o) => o.detail).length; return next; });
                      setNotice(`Room details refreshed — ${count} piece(s) placed (lamps beside bed, curtains, rug, AC, plant…). Switch density to Full for extra decor, Off to strip back.`);
                    }}>✨ Add / refresh details</Btn>
                    <Btn kind="danger" label="Remove all detail pieces" onClick={() => {
                      mutate((p) => ({ ...p, objects: p.objects.filter((o) => !o.detail) }));
                      setNotice("All detail pieces removed. Main furniture kept.");
                    }}>Remove details</Btn>
                  </div>
                </div>
                <div className="rounded-xl border border-cyan-400/30 bg-cyan-400/5 p-3">
                  <div className="font-bold">Export 3D file</div>
                  <p className="mt-1 text-xs text-[var(--dim)]">
                    One ZIP, correct file per software, real size (mm/metres), colours kept. Every wall, floor, ceiling, door, window, stair and furniture item is a separate named object you can select and edit in SketchUp / 3ds Max. Walls full height ({fmtFt(project.roomH)}), exact plan outline. Ceiling is its own object — hide or delete it there to see inside.
                    <b className="text-slate-200"> DAE → SketchUp</b> · <b className="text-slate-200">OBJ+MTL → 3ds Max</b> (Max cannot open GLB natively — FBX + OBJ included for Max) · GLB → Blender/SketchUp Pro · DXF 2D plan included.
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <Btn kind="primary" label="Export ZIP package for SketchUp and 3ds Max" onClick={() => {
                      void (async () => {
                        const { meshes, skipped } = buildExportMeshes(project);
                        const base = project.name.replace(/\s+/g, "-").toLowerCase() || "interior";
                        const floor = project.floor;
                        const dxfPlan = floor ? {
                          walls: deriveWalls(floor).map((w) => ({ x1: w.x1, z1: w.z1, x2: w.x2, z2: w.z2 })),
                          rooms: floor.rooms.map((r) => ({ name: r.name, x: r.x, z: r.z, w: r.w, d: r.d, polygon: r.polygon })),
                          openings: floor.openings.map((o) => {
                            const win = o.type === "window" ? effectiveSillHead(floor, o, project.roomH) : null;
                            return { type: o.type, x: o.x, z: o.z, width: o.width, angleDeg: o.angleDeg, hinge: o.hinge, swing: o.swing, sill: win?.sill, head: win?.head };
                          }),
                          overallW: floor.overallW, overallD: floor.overallD,
                          boundary: floorBoundary(floor),
                        } : {
                          walls: [
                            { x1: 0, z1: 0, x2: project.roomW, z2: 0 },
                            { x1: 0, z1: project.roomD, x2: project.roomW, z2: project.roomD },
                            { x1: 0, z1: 0, x2: 0, z2: project.roomD },
                            { x1: project.roomW, z1: 0, x2: project.roomW, z2: project.roomD },
                          ],
                          rooms: [{ name: project.name, x: 0, z: 0, w: project.roomW, d: project.roomD }],
                          openings: [],
                          overallW: project.roomW, overallD: project.roomD,
                          boundary: [
                            { x: 0, z: 0 }, { x: project.roomW, z: 0 },
                            { x: project.roomW, z: project.roomD }, { x: 0, z: project.roomD },
                          ],
                        };
                        const objPair = exportOBJ(meshes, project.name, "model_3dsmax.mtl");
                        const readme = [
                          `${project.name} — exported from Interior Builder V1`,
                          "",
                          "Files:",
                          "- model.glb — metres, Y-up. Blender, SketchUp Pro 2024+, web viewers. (3ds Max needs the Khronos glTF plugin for GLB.)",
                          "- model_sketchup.dae — Collada, millimetres, Z-up. SketchUp (File > Import).",
                          "- model_3dsmax.fbx — FBX ASCII, centimetres. 3ds Max (File > Import).",
                          "- model_3dsmax.obj + .mtl — millimetres, Z-up. 3ds Max (File > Import, units: millimetres).",
                          "- plan.dxf — 2D plan, millimetres, layered (WALLS / ROOMS / OPENINGS / LABELS).",
                          "- project.json — full project data (re-open in Interior Builder).",
                          "",
                          `VERIFY SIZE AFTER IMPORT: overall building is ${fmtFt(project.roomW)} x ${fmtFt(project.roomD)} = ${(project.roomW * 304.8).toFixed(0)} x ${(project.roomD * 304.8).toFixed(0)} mm, wall height ${fmtFt(project.roomH)} = ${(project.roomH * 304.8).toFixed(0)} mm.`,
                          "Every wall, floor, ceiling, door, window, stair and furniture item is a separate named object/group — select and edit each one in SketchUp / 3ds Max. Nothing is one merged blob.",
                          "Walls are full height with door/window openings cut. The ceiling is its own object named Ceiling — hide or delete it to see the interior from above.",
                          "The floor slab and ceiling follow the exact plan outline (L-shape / cut corner / angled wall), not a bounding rectangle.",
                          "Room detailing (lamps, curtains, cushions, skirting…) is included at the density set in the Room panel; hidden tiers are excluded.",
                          "Window sill/head heights are cut into the geometry (bedroom/living sill 900 head 2100mm, kitchen 1050/2100, toilet ventilator 1800/2250 unless edited) and labelled in plan.dxf.",
                          "If FBX import looks wrong in your Max version, use the OBJ file instead (same geometry, millimetres).",
                        ].join("\n");
                        const zip = await makeZip([
                          { name: "model.glb", blob: exportGLB(meshes) },
                          { name: "model_sketchup.dae", blob: exportDAE(meshes, project.name) },
                          { name: "model_3dsmax.fbx", blob: exportFBX(meshes, project.name) },
                          { name: "model_3dsmax.obj", blob: objPair.obj },
                          { name: "model_3dsmax.mtl", blob: objPair.mtl },
                          { name: "plan.dxf", blob: exportDXF(dxfPlan) },
                          { name: "project.json", blob: new Blob([JSON.stringify(project, null, 2)], { type: "application/json" }) },
                          { name: "README.txt", blob: new Blob([readme], { type: "text/plain" }) },
                        ]);
                        downloadBlob(zip, `${base}-export.zip`);
                        setNotice(`Export package downloaded: GLB + DAE (SketchUp) + FBX + OBJ/MTL (3ds Max) + DXF plan, real size in mm/metres${skipped ? ` — ${skipped} imported model(s) not loaded yet were skipped` : ""}.`);
                      })();
                    }}>⬇ Export ZIP (SketchUp + Max)</Btn>
                    <Btn label="Export GLB only" onClick={() => {
                      const { meshes } = buildExportMeshes(project);
                      const base = project.name.replace(/\s+/g, "-").toLowerCase() || "interior";
                      downloadBlob(exportGLB(meshes), `${base}.glb`);
                      setNotice("GLB downloaded (metres, Y-up — Blender / SketchUp Pro 2024+).");
                    }}>GLB only</Btn>
                                    </div>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <DimInput small label={project.floor ? "Overall width" : "Room width"} value={project.roomW}
                    onCommit={(v) => mutate((p) => ({ ...p, roomW: clamp(v, 4, 120), floor: p.floor ? { ...p.floor, overallW: clamp(v, 4, 120) } : p.floor }))} />
                  <DimInput small label={project.floor ? "Overall depth" : "Room depth"} value={project.roomD}
                    onCommit={(v) => mutate((p) => ({ ...p, roomD: clamp(v, 4, 160), floor: p.floor ? { ...p.floor, overallD: clamp(v, 4, 160) } : p.floor }))} />
                  <DimInput small label="Ceiling ht" value={project.roomH} onCommit={(v) => mutate((p) => ({ ...p, roomH: clamp(v, 7, 16) }))} />
                </div>
                <p className="text-xs text-[var(--dim)]">
                  Wall height {fmtFt(project.roomH)} full height on every wall
                  {project.floor?.ceilingHeightFt
                    ? <> — {project.floor.ceilingHeightSource || "height from the plan"}</>
                    : project.floor ? <> — height was not in the plan, regular 10 ft used unless you changed it</> : null}.
                  Editor, Walk, Render measurements and export all use this same height.
                </p>
                {project.floor && (
                  <div>
                    <h3 className="font-bold">Rooms ({project.floor.rooms.length}) — rename / resize, walls rebuild</h3>
                    <div className="mt-2 space-y-2">
                      {project.floor.rooms.map((r) => {
                        const patch = (x: Partial<FloorRoom>) => mutate((p) => ({
                          ...p,
                          floor: p.floor ? { ...p.floor, rooms: p.floor.rooms.map((y) => (y.id === r.id ? { ...y, ...x } : y)) } : p.floor,
                        }));
                        return (
                          <div key={r.id} className="rounded-lg bg-[var(--surface2)] p-2">
                            <input aria-label={`Room name ${r.name}`} value={r.name}
                              onChange={(e) => patch({ name: e.target.value })}
                              className="w-full rounded-lg border border-[var(--border)] bg-[#0d141c] px-2 py-1.5 font-bold" />
                            <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                              <DimInput small allowZero label="X" value={r.x} onCommit={(v) => patch({ x: clamp(v, 0, project.roomW - 1) })} />
                              <DimInput small allowZero label="Y" value={r.z} onCommit={(v) => patch({ z: clamp(v, 0, project.roomD - 1) })} />
                              <DimInput small label="Width" value={r.w} onCommit={(v) => patch({ w: clamp(v, 1.5, 60) })} />
                              <DimInput small label="Depth" value={r.d} onCommit={(v) => patch({ d: clamp(v, 1.5, 60) })} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    {project.floor.rooms.filter((r) => r.kind === "stairs").map((r) => {
                      const sol = solveStair(project.floor!, r, project.roomH);
                      const patchStair = (patch: Partial<StairSpec>) => mutate((p) => {
                        if (!p.floor) return p;
                        const existing = (p.floor.stairs ?? [])[0];
                        const base: StairSpec = existing ?? {
                          type: sol.type, x: sol.zone.x0, z: sol.zone.z0,
                          w: sol.zone.x1 - sol.zone.x0, d: sol.zone.z1 - sol.zone.z0,
                          entrySide: sol.entrySide, upDir: sol.upDir, turnDir: "",
                          confidence: 1, notes: "",
                        };
                        return { ...p, floor: { ...p.floor, stairs: [{ ...base, ...patch, confidence: 1 }] } };
                      });
                      const flip = () => {
                        const opp: Record<string, string> = { N: "S", S: "N", E: "W", W: "E" };
                        patchStair({ upDir: opp[sol.upDir] ?? "E", entrySide: opp[sol.entrySide] ?? "W" });
                      };
                      return (
                        <div key={`stair-${r.id}`} className="mt-3 rounded-lg border border-cyan-400/30 bg-cyan-400/5 p-2">
                          <h4 className="text-sm font-bold">Stairs — {sol.type}, entry {sol.entrySide}, up {sol.upDir}</h4>
                          <p className="mono mt-0.5 text-[11px] text-[var(--dim)]">
                            zone {fmtFt(sol.zone.x1 - sol.zone.x0)} × {fmtFt(sol.zone.z1 - sol.zone.z0)} · {sol.risers} risers · tread {Math.round(sol.treadFt * 304.8)}mm · riser {Math.round(sol.riserFt * 304.8)}mm
                          </p>
                          {sol.note && <p className="mt-1 rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200">{sol.note}</p>}
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <select aria-label="Stair type" value={sol.type}
                              onChange={(e) => patchStair({ type: e.target.value })}
                              className="rounded-lg bg-[#0d141c] px-2 py-2 text-sm">
                              <option value="straight">Straight</option>
                              <option value="dogleg">Dog-leg</option>
                              <option value="L">L-shaped</option>
                            </select>
                            <select aria-label="Stair up direction" value={sol.upDir}
                              onChange={(e) => {
                                const opp: Record<string, string> = { N: "S", S: "N", E: "W", W: "E" };
                                patchStair({ upDir: e.target.value, entrySide: opp[e.target.value] ?? "W" });
                              }}
                              className="rounded-lg bg-[#0d141c] px-2 py-2 text-sm">
                              <option value="N">Up north</option>
                              <option value="E">Up east</option>
                              <option value="S">Up south</option>
                              <option value="W">Up west</option>
                            </select>
                            <Btn label="Flip stair direction" onClick={flip}>Flip direction</Btn>
                          </div>
                          <p className="mt-1 text-[11px] text-[var(--dim)]">Steps always stay inside the stair zone and boundary. Click a door in 3D to open/close it.</p>
                        </div>
                      );
                    })}
                    <div className="mt-3">
                      <div className="flex items-center justify-between">
                        <h4 className="text-sm font-bold">Doors / windows — fix here</h4>
                        <div className="flex gap-1">
                          {(["door", "window", "open"] as const).map((t) => (
                            <Btn key={t} label={`Add ${t}`} onClick={() => mutate((p) => ({
                              ...p,
                              floor: p.floor ? materialiseWindowHeights({ ...p.floor, openings: [...p.floor.openings, { id: uid(), type: t, x: p.floor.overallW / 2, z: 0, width: t === "door" ? 3 : 4, angleDeg: 0, confidence: 1, notes: "added in editor" }] }, p.roomH) : p.floor,
                            }))}>+ {t}</Btn>
                          ))}
                        </div>
                      </div>
                      <div className="mt-2 max-h-56 space-y-1.5 overflow-y-auto pr-1">
                        {project.floor.openings.map((o) => (
                          <div key={o.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--surface2)] px-2 py-1.5">
                            <span className={`rounded px-1.5 py-0.5 text-[10px] font-extrabold text-black ${o.type === "door" ? "bg-amber-400" : o.type === "window" ? "bg-sky-300" : "bg-emerald-300"}`}>
                              {o.type.toUpperCase()}
                            </span>
                            <span className="mono min-w-0 flex-1 truncate text-[11px] text-[var(--dim)]">
                              at {fmtFt(o.x)}, {fmtFt(o.z)}
                              {o.type === "door" ? (o.hinge ? ` · hinge ${o.hinge} swings ${o.swing}` : " · hinge not read") : ""}
                              {o.confidence < 0.7 ? " · check" : ""}
                            </span>
                            {o.type === "door" && (
                              <button type="button" aria-label={`${(o.openDeg ?? 0) > 4 ? "Close" : "Open"} door at ${fmtFt(o.x)} ${fmtFt(o.z)}`}
                                className="flex-none rounded bg-cyan-400/15 px-2 py-1 text-[11px] font-bold text-cyan-200"
                                onClick={() => mutate((p) => ({
                                  ...p,
                                  floor: p.floor ? { ...p.floor, openings: p.floor.openings.map((x) => (x.id === o.id ? { ...x, openDeg: (x.openDeg ?? 0) > 4 ? 0 : 75 } : x)) } : p.floor,
                                }))}>
                                {(o.openDeg ?? 0) > 4 ? "Close" : "Open"}
                              </button>
                            )}
                            <span className="w-20 flex-none">
                              <DimInput small label="Width" value={o.width} onCommit={(v) => mutate((p) => ({
                                ...p,
                                floor: p.floor ? { ...p.floor, openings: p.floor.openings.map((x) => (x.id === o.id ? { ...x, width: clamp(v, 0.8, 16), confidence: 1 } : x)) } : p.floor,
                              }))} />
                            </span>
                            {o.type === "window" && (() => {
                              const eff = effectiveSillHead(project.floor!, o, project.roomH);
                              const patchWin = (patch: Partial<FloorOpening>) => mutate((p) => ({
                                ...p,
                                floor: p.floor ? { ...p.floor, openings: p.floor.openings.map((x) => (x.id === o.id ? { ...x, ...patch, confidence: 1 } : x)) } : p.floor,
                              }));
                              return (
                                <>
                                  <span className="w-20 flex-none">
                                    <DimInput small allowZero label="Sill ht" value={eff.sill}
                                      onCommit={(v) => patchWin({ sill: clamp(v, 0, eff.head - 300 / 304.8) })} />
                                  </span>
                                  <span className="w-20 flex-none">
                                    <DimInput small label="Head ht" value={eff.head}
                                      onCommit={(v) => patchWin({ head: clamp(v, eff.sill + 300 / 304.8, project.roomH) })} />
                                  </span>
                                </>
                              );
                            })()}
                            <button type="button" aria-label={`Delete ${o.type} opening`} className="h-8 w-8 flex-none rounded bg-red-500/15 text-red-300"
                              onClick={() => mutate((p) => ({
                                ...p,
                                floor: p.floor ? { ...p.floor, openings: p.floor.openings.filter((x) => x.id !== o.id) } : p.floor,
                              }))}>✕</button>
                          </div>
                        ))}
                        {!project.floor.openings.length && <p className="text-xs text-[var(--dim)]">No openings — add door/window above.</p>}
                      </div>
                    </div>
                  </div>
                )}
                <Swatches label="Wall color" colors={WALL_COLORS} value={project.wallColor}
                  onPick={(c) => mutate((p) => ({ ...p, wallColor: c }))} />
                <div>
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Floor material</div>
                  <div className="flex flex-wrap gap-1.5">
                    {FLOOR_COLORS.map((f) => (
                      <button key={f.hex} type="button" aria-label={`Floor ${f.name}`} title={f.name}
                        onClick={() => mutate((p) => ({ ...p, floorColor: f.hex }))}
                        className={`h-9 rounded-lg border-2 px-2 text-[11px] font-semibold ${project.floorColor === f.hex ? "border-cyan-300" : "border-white/15"}`}
                        style={{ background: f.hex, color: "#1a1208" }}>{f.name}</button>
                    ))}
                    <input type="color" aria-label="Floor custom color" value={project.floorColor}
                      onChange={(e) => mutate((p) => ({ ...p, floorColor: e.target.value }))}
                      className="h-9 w-10 cursor-pointer rounded-lg border border-[var(--border)] bg-transparent" />
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" aria-label="Wall snap while dragging" checked={snap} onChange={(e) => setSnap(e.target.checked)} className="h-5 w-5 accent-cyan-400" />
                    Wall snap + 1-inch grid while dragging
                  </label>
                  <p className="text-xs text-[var(--dim)]">Walls are full height ({fmtFt(project.roomH)}) on every side — use Top view to see the full plan shape.</p>
                </div>
                {!project.floor && (
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="font-bold">Doors &amp; windows</h3>
                    <div className="flex gap-1">
                      <Btn onClick={() => mutate((p) => ({ ...p, openings: [...p.openings, { id: uid(), type: "door", wall: "S", offset: 1, width: 3, height: 7, sill: 0 }] }))}>+ Door</Btn>
                      <Btn onClick={() => mutate((p) => ({ ...p, openings: [...p.openings, { id: uid(), type: "window", wall: "N", offset: 1, width: 4, height: 1200 / 304.8, sill: 900 / 304.8 }] }))}>+ Window</Btn>
                    </div>
                  </div>
                  <div className="space-y-2">
                    {project.openings.map((op) => {
                      const patch = (x: Partial<Opening>) => mutate((p) => ({ ...p, openings: p.openings.map((o) => o.id === op.id ? { ...o, ...x } : o) }));
                      return (
                        <div key={op.id} className="rounded-lg bg-[var(--surface2)] p-2">
                          <div className="flex items-center gap-2">
                            <span className={`rounded px-2 py-0.5 text-xs font-bold ${op.type === "door" ? "bg-amber-400 text-black" : "bg-sky-300 text-black"}`}>{op.type.toUpperCase()}</span>
                            <select aria-label={`${op.type} wall`} value={op.wall} onChange={(e) => patch({ wall: e.target.value as Wall })}
                              className="rounded bg-[#0d141c] px-2 py-1 text-sm">
                              <option value="N">North</option><option value="S">South</option><option value="W">West</option><option value="E">East</option>
                            </select>
                            <button type="button" aria-label={`Delete ${op.type}`} className="ml-auto h-8 w-8 rounded bg-red-500/15 text-red-300"
                              onClick={() => mutate((p) => ({ ...p, openings: p.openings.filter((o) => o.id !== op.id) }))}>✕</button>
                          </div>
                          <div className="mt-2 grid grid-cols-4 gap-1.5">
                            <DimInput small allowZero label="Offset" value={op.offset} onCommit={(v) => patch({ offset: Math.max(0, v) })} />
                            <DimInput small label="Width" value={op.width} onCommit={(v) => patch({ width: clamp(v, 0.5, 12) })} />
                            <DimInput small label={op.type === "window" ? "Window ht" : "Height"} value={op.height}
                              onCommit={(v) => patch({ height: clamp(v, 300 / 304.8, Math.max(300 / 304.8, project.roomH - op.sill)) })} />
                            <DimInput small allowZero label="Sill ht" value={op.sill}
                              onCommit={(v) => patch({ sill: clamp(v, 0, Math.max(0, project.roomH - op.height)) })} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
                )}
                {project.planImage && (
                  <div>
                    <h3 className="mb-1 font-bold">Source plan</h3>
                    <img src={project.planImage} alt="Source 2D plan" className="w-full rounded-lg border border-[var(--border)]" />
                  </div>
                )}
                <Btn onClick={() => {
                  const blob = new Blob([JSON.stringify(project, null, 2)], { type: "application/json" });
                  const a = document.createElement("a");
                  a.href = URL.createObjectURL(blob);
                  a.download = `${project.name.replace(/\s+/g, "-").toLowerCase()}.interior.json`;
                  a.click();
                  URL.revokeObjectURL(a.href);
                }}>Download project JSON</Btn>
              </div>
            )}
          </div>
        </aside>
      </div>

      {notice && <Notice text={notice} />}
      {showGuide && <GuideModal ext={guideExt ?? undefined} onClose={() => setShowGuide(false)} />}
      {pendingImport && (
        <ImportDialog pending={pendingImport} onClose={() => setPendingImport(null)} onPlace={(ft) => void placeImport(ft)} />
      )}
    </div>
  );
}

/* ===== camera + reference checklist + AI render photo =====
   Image-edit ONLY (no text-to-image), queue only — no paid API key:
   scene snapshot from the chosen camera + labelled per-object/wall
   reference images + mapping prompt queue, which returns
   the same room photoreal with a mistake checklist.
   Render pack = same inputs as ZIP. */
function dataUrlToBlob(dataUrl: string): Blob {
  const [head, b64] = dataUrl.split(",");
  const mime = /data:([^;]+)/.exec(head ?? "")?.[1] ?? "image/jpeg";
  const bin = atob(b64 ?? "");
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
async function downloadRenderPng(dataUrl: string, fileName: string) {
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl;
    });
    const cv = document.createElement("canvas");
    cv.width = img.naturalWidth; cv.height = img.naturalHeight;
    cv.getContext("2d")!.drawImage(img, 0, 0);
    const blob = await new Promise<Blob | null>((res) => cv.toBlob((b) => res(b), "image/png"));
    if (blob) { downloadBlob(blob, fileName); return; }
  } catch { /* fall through to original bytes */ }
  downloadBlob(dataUrlToBlob(dataUrl), fileName);
}
function focusRoomRect(p: Project): { x: number; z: number; w: number; d: number; name: string } {
  if (p.floor && p.floor.rooms.length) {
    const pref = p.floor.rooms.filter((r) => !r.isVoid && (r.kind === "bedroom" || r.kind === "living"))
      .sort((a, b) => b.w * b.d - a.w * a.d)[0]
      ?? p.floor.rooms.filter((r) => !r.isVoid).sort((a, b) => b.w * b.d - a.w * a.d)[0];
    if (pref) return { x: pref.x, z: pref.z, w: pref.w, d: pref.d, name: pref.name };
  }
  return { x: 0, z: 0, w: p.roomW, d: p.roomD, name: p.name };
}
function defaultCamera(p: Project): RenderCamera {
  const r = focusRoomRect(p);
  if (!p.floor) {
    // manual room: straight-on wide from the foot of the bed/sofa —
    // wardrobe one side, layered curtains the other, cove ceiling top
    return {
      x: r.x + r.w / 2, z: r.z + r.d - 0.7, y: 5.1,
      tx: r.x + r.w / 2, tz: r.z + r.d * 0.3, ty: 3.9, lensMm: 21,
    };
  }
  return {
    x: r.x + r.w - 0.9, z: r.z + r.d - 0.9, y: 5.1, // eye level, SE corner wide
    tx: r.x + r.w / 2, tz: r.z + r.d / 2, ty: 3.9, lensMm: 21,
  };
}
/* Reference checklist: EVERYTHING in the camera room is asked for a
   reference — bed, both bedside lamps, curtains, cushions, walls,
   floor, ceiling. Each row: name + [Reference ✓/Add] + [Real model].
   Render is image-edit only: scene snapshot + labelled references ->
   same room photoreal. No text-to-image anywhere. */
const KIND_CODE: Record<string, string> = {
  bed: "BED", bedlamp: "LAMP", lamp: "LAMP", wardrobe: "WARDROBE", sofa: "SOFA",
  armchair: "ARMCHAIR", sidetable: "SIDE-TABLE", tvunit: "TV-UNIT", curtain: "CURTAIN",
  cushion: "CUSHION", rug: "RUG", plant: "PLANT", fan: "FAN", ceilinglight: "CEILING-LIGHT",
  pendant: "PENDANT", wallart: "WALL-ART", mirror: "MIRROR", coffeetable: "COFFEE-TABLE",
  chair: "CHAIR", dining: "DINING", desk: "DESK", bookshelf: "BOOKSHELF", counter: "COUNTER",
  fridge: "FRIDGE", wc: "WC", basin: "BASIN", shower: "SHOWER", bath: "BATH", car: "CAR",
  throw: "THROW", vase: "VASE", book: "BOOKS", chimney: "CHIMNEY", towelrail: "TOWEL",
  shelf: "SHELF", jar: "JAR", ac: "AC", imported: "MODEL",
};
interface ChecklistRow {
  key: string; code: string; name: string; detail: string;
  objId?: string; surfaceKey?: string;
  refImage?: string; refLink?: string; inFrame: boolean; priority: number;
}
function describeObject(p: Project, o: Obj, roomName: string): string {
  const bed = p.objects.find((x) => x.kind === "bed" && x.id !== o.id
    && Math.hypot(x.x - o.x, x.z - o.z) < 9);
  if (bed && (o.kind === "bedlamp" || o.kind === "sidetable" || o.kind === "cushion")) {
    const r = (bed.rot * Math.PI) / 180;
    const lx = Math.cos(r) * (o.x - bed.x) - Math.sin(r) * (o.z - bed.z);
    const side = lx < 0 ? "left" : "right";
    if (o.kind === "bedlamp") return `bedside lamp on the ${side} side table of the bed, ${roomName}`;
    if (o.kind === "sidetable") return `${side} side table beside the bed, ${roomName}`;
    return `cushion on the ${side} side of the bed, ${roomName}`;
  }
  if (o.kind === "wallart" && bed) return `wall frame above the bed headboard, ${roomName}`;
  if (o.kind === "curtain") return `layered curtains with pelmet on the window, ${roomName}`;
  if (o.kind === "ac") return `split AC high on the wall, ${roomName}`;
  if (o.kind === "fan" || o.kind === "ceilinglight" || o.kind === "pendant") return `${o.name.toLowerCase()} on the ceiling, ${roomName}`;
  return `${o.name.toLowerCase()} in ${roomName}`;
}

/* Mistake-check result shown with every render: ✓/✗ per item in plain
   words. A failed or unavailable check is flagged, never hidden. */
interface RenderCheckUI {
  status: "pass" | "issues" | "unsure" | "unavailable";
  items: { key: string; label: string; status: "pass" | "fail" | "unsure"; note: string }[];
  summary: string;
  attempts: number;
  chosenAttempt: number;
  correctedMistakes: string[];
  note: string | null;
}
interface RenderHistoryRow {
  jobId: string; createdAt: number; checkStatus: string;
  failCount: number; refsCount: number; attempts: number;
}
interface BridgeJobUI {
  jobId: string; status: string; queuePosition: number; refsCount: number;
  createdAt: number; error: string | null; canRetry: boolean;
}
/* Downscale any image data URL to <=1536px long side, JPEG q0.85 —
   bridge packs stay sane for the queue and pickup. */
function downscaleDataUrl(dataUrl: string, maxPx = 1024): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxPx / Math.max(img.naturalWidth, img.naturalHeight));
      const cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.round(img.naturalWidth * scale));
      cv.height = Math.max(1, Math.round(img.naturalHeight * scale));
      cv.getContext("2d")!.drawImage(img, 0, 0, cv.width, cv.height);
      resolve(cv.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}
function RenderPanel({ project, walkCamRef, onCamera, onWallRefs, onWallDesign, onGoToThing, highlightKey, onPatchObject, pilotToken, notify }: {
  project: Project;
  walkCamRef: React.MutableRefObject<{ x: number; z: number; yaw: number } | null>;
  onCamera: (c: RenderCamera) => void;
  onWallRefs: (refs: WallRef[]) => void;
  onWallDesign: (d: { bottomFt: number; topFt: number }) => void;
  onGoToThing: (rowKey: string, label: string, objId?: string) => void;
  highlightKey: string | null;
  onPatchObject: (id: string, patch: Partial<Obj>) => void;
  pilotToken: string | null;
  notify: (t: string) => void;
}) {
  const cam = project.camera ?? defaultCamera(project);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<Renderer | null>(null);
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState<null | { action: "render" | "pack"; missing: string[] }>(null);
  const [renderState, setRenderState] = useState<"idle" | "done" | "error">("idle");
  const [renderImage, setRenderImage] = useState<string | null>(null);
  const [snapshotImage, setSnapshotImage] = useState<string | null>(null);
  const [renderCheck, setRenderCheck] = useState<RenderCheckUI | null>(null);
  const [compare, setCompare] = useState(50);
  const [history, setHistory] = useState<RenderHistoryRow[]>([]);
  const [renderError, setRenderError] = useState("");
  const [bridgeJobs, setBridgeJobs] = useState<BridgeJobUI[]>([]);
  const [sending, setSending] = useState(false);
  const shownBridgeDoneRef = useRef<Set<string> | null>(null);
  const room = focusRoomRect(project);

  const loadHistory = useCallback(() => {
    api.listRenderHistory({ token: pilotToken ?? undefined, projectId: project.id })
      .then((r) => setHistory(r.renders))
      .catch(() => setHistory([]));
  }, [pilotToken, project.id]);
  useEffect(() => { loadHistory(); }, [loadHistory]);

  const showRenderJob = useCallback(async (jobId: string) => {
    const got = await api.getRender({ token: pilotToken ?? undefined, jobId });
    if (got.status !== "done" || !got.imageBase64) {
      throw new Error(got.error ?? "Render photo could not load.");
    }
    setRenderImage(`data:${got.mimeType ?? "image/png"};base64,${got.imageBase64}`);
    setSnapshotImage(got.snapshotBase64
      ? `data:${got.snapshotMime ?? "image/jpeg"};base64,${got.snapshotBase64}` : null);
    let check: RenderCheckUI | null = null;
    try { check = got.checkJson ? JSON.parse(got.checkJson) as RenderCheckUI : null; } catch { check = null; }
    setRenderCheck(check ?? {
      status: "unavailable", items: [],
      summary: "No mistake-check result — please check the photo yourself. This is not a pass.",
      attempts: 1, chosenAttempt: 1, correctedMistakes: [], note: null,
    });
    setCompare(50);
    setRenderState("done");
    return check;
  }, [pilotToken]);

  /* Render queue queue: poll own jobs for this project every ~12s
     while one is pending/processing (skipped while tab hidden, so it
     backs off naturally); a job that finishes while the panel is open
     opens in the before/after slider automatically. Editing is never
     blocked while waiting. */
  const refreshBridgeJobs = useCallback(async () => {
    try {
      const r = await api.getMyRenderJobs({
        token: pilotToken ?? undefined, projectId: project.id,
      });
      setBridgeJobs(r.jobs);
      if (shownBridgeDoneRef.current === null) {
        // First load: old finished jobs live in history, don't pop open.
        shownBridgeDoneRef.current = new Set(
          r.jobs.filter((j) => j.status === "done").map((j) => j.jobId));
        return r.jobs;
      }
      for (const j of r.jobs) {
        if (j.status === "done" && !shownBridgeDoneRef.current.has(j.jobId)) {
          shownBridgeDoneRef.current.add(j.jobId);
          const check = await showRenderJob(j.jobId).catch(() => null);
          loadHistory();
          notify(check?.status === "pass"
            ? "AI render photo is ready — mistake check passed ✓"
            : check?.status === "issues"
              ? "AI render photo is ready — mistakes found, see the ✗ items."
              : "AI render photo is ready — see the checklist, some items could not be confirmed.");
        }
      }
      return r.jobs;
    } catch {
      return [];
    }
  }, [pilotToken, project.id, showRenderJob, loadHistory, notify]);
  useEffect(() => { void refreshBridgeJobs(); }, [refreshBridgeJobs]);
  const bridgeActive = bridgeJobs.some(
    (j) => j.status === "pending" || j.status === "processing");
  useEffect(() => {
    if (!bridgeActive) return;
    const t = setInterval(() => {
      if (!document.hidden) void refreshBridgeJobs();
    }, 12_000);
    const onVis = () => { if (!document.hidden) void refreshBridgeJobs(); };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [bridgeActive, refreshBridgeJobs]);

  const checklist: ChecklistRow[] = useMemo(() => {
    const rows: ChecklistRow[] = [];
    const fwd = norm3([cam.tx - cam.x, cam.ty - cam.y, cam.tz - cam.z]);
    const halfDiag = Math.atan(Math.tan(Math.atan(12 / cam.lensMm)) * Math.sqrt(1 + (16 / 9) ** 2)) + 0.12;
    const inFramePt = (x: number, y: number, z: number) => {
      const v = norm3([x - cam.x, y - cam.y, z - cam.z]);
      const dot = v[0]! * fwd[0]! + v[1]! * fwd[1]! + v[2]! * fwd[2]!;
      return dot > Math.cos(halfDiag);
    };
    const inRoom = project.objects.filter((o) => detailVisible(project, o)
      && o.x >= room.x - 0.4 && o.x <= room.x + room.w + 0.4
      && o.z >= room.z - 0.4 && o.z <= room.z + room.d + 0.4);
    const counters = new Map<string, number>();
    const sorted = [...inRoom].sort((a, b) =>
      Number(!!a.detail) - Number(!!b.detail) || (b.w * b.d) - (a.w * a.d));
    for (const o of sorted) {
      const base = KIND_CODE[o.kind] ?? o.kind.toUpperCase();
      const n = (counters.get(base) ?? 0) + 1;
      counters.set(base, n);
      rows.push({
        key: o.id, code: `${base}-${n}`, name: o.name,
        detail: describeObject(project, o, room.name),
        objId: o.id, refImage: o.refImage, refLink: o.refLink,
        inFrame: inFramePt(o.x, (o.y ?? 0) + o.h / 2, o.z),
        priority: o.detail ? 2 : 0,
      });
    }
    const surfaces: { key: string; code: string; name: string; visible: boolean }[] = [
      { key: `${room.name} — North wall`, code: "WALL-N", name: "North wall", visible: cam.z > room.z + room.d * 0.3 },
      { key: `${room.name} — South wall`, code: "WALL-S", name: "South wall", visible: cam.z < room.z + room.d * 0.7 },
      { key: `${room.name} — East wall`, code: "WALL-E", name: "East wall", visible: cam.x < room.x + room.w * 0.7 },
      { key: `${room.name} — West wall`, code: "WALL-W", name: "West wall", visible: cam.x > room.x + room.w * 0.3 },
      { key: `${room.name} — Floor`, code: "FLOOR", name: "Floor", visible: true },
      { key: `${room.name} — Ceiling`, code: "CEILING", name: "Ceiling", visible: cam.ty >= cam.y - 1.2 },
    ];
    for (const sf of surfaces) {
      const ref = (project.wallRefs ?? []).find((r) => r.wallKey === sf.key);
      rows.push({
        key: sf.key, code: sf.code, name: sf.name,
        detail: `${sf.name.toLowerCase()} of ${room.name}`,
        surfaceKey: sf.key, refImage: ref?.refImage, refLink: ref?.refLink,
        inFrame: sf.visible, priority: 1,
      });
    }
    return rows.sort((a, b) =>
      Number(b.inFrame) - Number(a.inFrame) || a.priority - b.priority || a.name.localeCompare(b.name));
  }, [project, cam.x, cam.y, cam.z, cam.tx, cam.ty, cam.tz, cam.lensMm, room.x, room.z, room.w, room.d, room.name]);

  const required = checklist.filter((r) => r.inFrame);
  const ready = required.filter((r) => r.refImage || r.refLink);
  const missing = required.filter((r) => !r.refImage && !r.refLink);
  const maxRefs = 10;
  const sentRefs = required.filter((r) => r.refImage)
    .sort((a, b) => a.priority - b.priority).slice(0, maxRefs);
  const droppedRefs = required.filter((r) => r.refImage).length - sentRefs.length;

  const drawScene = useCallback((renderer: Renderer) => {
    const aspect = renderer.resize();
    const geom = buildRoom(project, false, true);
    const items: DrawItem[] = [
      { key: `rp-room|${project.updatedAt}|${project.details ?? ""}`, data: geom.main, matrix: matModel(0, 0, 0, 0) },
    ];
    if (geom.flat.length) items.push({ key: `rp-flat|${project.updatedAt}`, data: geom.flat, matrix: matModel(0, 0, 0, 0), flat: true });
    if (geom.ceiling.length) items.push({ key: `rp-ceiling|${project.updatedAt}`, data: geom.ceiling, matrix: matModel(0, 0, 0, 0), noShadow: true });
    for (const o of project.objects) {
      if (!detailVisible(project, o)) continue;
      const rot = (o.rot * Math.PI) / 180;
      if (o.meshId) {
        const g = meshCache.get(o.meshId);
        const raw = o.meshRaw ?? meshRawSize.get(o.meshId);
        if (g && raw) items.push({
          key: `mesh|${o.meshId}`, data: g,
          matrix: matModel(o.x, o.y ?? 0, o.z, rot, o.w / raw[0], o.h / raw[1], o.d / raw[2]),
        });
        continue;
      }
      if (o.kind !== "rug" && (o.y ?? 0) < 0.5) {
        const [hx, hz] = objHalfExtents(o);
        const plane = planeGeom();
        items.push({ key: "blobshadow", data: plane, matrix: matModel(o.x, 0.04, o.z, rot, hx * 2.5, 1, hz * 2.5), alpha: 0.10, flat: true });
        items.push({ key: "blobshadow", data: plane, matrix: matModel(o.x, 0.045, o.z, rot, hx * 2.28, 1, hz * 2.28), alpha: 0.13, flat: true });
        items.push({ key: "blobshadow", data: plane, matrix: matModel(o.x, 0.05, o.z, rot, hx * 2.08, 1, hz * 2.08), alpha: 0.16, flat: true });
      }
      items.push({
        key: `rp|${o.kind}|${o.variant ?? ""}|${o.w.toFixed(2)}|${o.d.toFixed(2)}|${o.h.toFixed(2)}|${o.color}`,
        data: buildFurniture(o.kind as FurnitureKind, o.w, o.d, o.h, o.color, o.variant),
        matrix: matModel(o.x, o.y ?? 0, o.z, rot),
      });
    }
    if (geom.glass.length) items.push({ key: `rp-glass|${project.updatedAt}`, data: geom.glass, matrix: matModel(0, 0, 0, 0), alpha: 0.30, glass: true });
    const eye = [cam.x, cam.y, cam.z];
    const fov = 2 * Math.atan(12 / cam.lensMm);
    const vp = matMultiply(matPerspective(fov, aspect, 0.1, 220), matLookAt(eye, [cam.tx, cam.ty, cam.tz], [0, 1, 0]));
    renderer.draw(items, vp, eye, [0.20, 0.18, 0.16], {
      center: [project.roomW / 2, project.roomD / 2],
      radius: Math.hypot(project.roomW, project.roomD) / 2 + 2,
      ceilingY: project.roomH,
      points: sceneLights(project, eye),
      indoor: true,
      shadowSize: 1536,
      exposure: 1.03,
    });
    return vp;
  }, [project, cam.x, cam.y, cam.z, cam.tx, cam.ty, cam.tz, cam.lensMm]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!rendererRef.current) {
      try { rendererRef.current = new Renderer(canvas); } catch { return; }
    }
    drawScene(rendererRef.current);
  }, [drawScene]);

  useEffect(() => { draw(); }, [draw]);
  useEffect(() => () => { rendererRef.current?.dispose(); rendererRef.current = null; }, []);

  const snapshotHiRes = async (type: "image/png" | "image/jpeg"): Promise<{ blob: Blob; vp: Float32Array } | null> => {
    const cv = document.createElement("canvas");
    cv.style.cssText = "position:fixed;left:-10000px;top:0;width:1536px;height:864px;";
    document.body.appendChild(cv);
    try {
      const renderer = new Renderer(cv);
      const vp = drawScene(renderer);
      const blob = await new Promise<Blob | null>((res) => cv.toBlob((b) => res(b), type, 0.9));
      renderer.dispose();
      return blob ? { blob, vp } : null;
    } catch {
      return null;
    } finally {
      cv.remove();
    }
  };
  const snapshotBlob = async (): Promise<Blob | null> => (await snapshotHiRes("image/png"))?.blob ?? null;

  const labelledSnapshot = async (): Promise<Blob | null> => {
    const snap = await snapshotHiRes("image/png");
    if (!snap) return null;
    const url = URL.createObjectURL(snap.blob);
    try {
      const img = await new Promise<HTMLImageElement>((res, rej) => {
        const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url;
      });
      const cv = document.createElement("canvas");
      cv.width = img.naturalWidth; cv.height = img.naturalHeight;
      const ctx2 = cv.getContext("2d")!;
      ctx2.drawImage(img, 0, 0);
      const vp = snap.vp;
      let n = 0;
      for (const row of required) {
        n++;
        if (!row.objId) continue;
        const o = project.objects.find((x) => x.id === row.objId);
        if (!o) continue;
        const pt = [o.x, (o.y ?? 0) + o.h * 0.7, o.z];
        const cx = vp[0]! * pt[0]! + vp[4]! * pt[1]! + vp[8]! * pt[2]! + vp[12]!;
        const cy = vp[1]! * pt[0]! + vp[5]! * pt[1]! + vp[9]! * pt[2]! + vp[13]!;
        const cw = vp[3]! * pt[0]! + vp[7]! * pt[1]! + vp[11]! * pt[2]! + vp[15]!;
        if (cw <= 0.1) continue;
        const sx = ((cx / cw) * 0.5 + 0.5) * cv.width;
        const sy = (0.5 - (cy / cw) * 0.5) * cv.height;
        if (sx < 0 || sy < 0 || sx > cv.width || sy > cv.height) continue;
        ctx2.beginPath();
        ctx2.arc(sx, sy, 26, 0, Math.PI * 2);
        ctx2.fillStyle = row.refImage ? "rgba(8,145,178,0.92)" : "rgba(217,119,6,0.92)";
        ctx2.fill();
        ctx2.lineWidth = 4; ctx2.strokeStyle = "#ffffff"; ctx2.stroke();
        ctx2.fillStyle = "#ffffff";
        ctx2.font = "bold 30px sans-serif";
        ctx2.textAlign = "center"; ctx2.textBaseline = "middle";
        ctx2.fillText(String(n), sx, sy + 1);
      }
      return await new Promise<Blob | null>((res) => cv.toBlob((b) => res(b), "image/png"));
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  const corner = (sx: number, sz: number) => onCamera({
    ...cam,
    x: sx < 0 ? room.x + 0.9 : room.x + room.w - 0.9,
    z: sz < 0 ? room.z + 0.9 : room.z + room.d - 0.9,
    y: 5.25, tx: room.x + room.w / 2, tz: room.z + room.d / 2, ty: 3.6,
  });

  const attachRowPhoto = (row: ChecklistRow, file: File) => {
    void downscaleImage(file).then((dataUrl) => {
      if (row.objId) {
        onPatchObject(row.objId, { refImage: dataUrl });
      } else if (row.surfaceKey) {
        const rest = (project.wallRefs ?? []).filter((r) => r.wallKey !== row.surfaceKey);
        onWallRefs([...rest, { id: uid(), wallKey: row.surfaceKey, label: row.name, refImage: dataUrl }]);
      }
      notify(`Reference attached: ${row.code} ${row.name} ✓`);
    }).catch(() => notify("Could not read that image."));
  };

  /* Real measurements (the maths): every height/size the AI must keep.
     Sent in the prompt, the bridge sceneSummary and the pack, and used
     by the mistake check (room height, paint/panel height, door/window
     height, furniture size). */
  const wallDesign = project.wallDesign ?? { bottomFt: 0, topFt: project.roomH };
  const mm = (ft: number) => `${Math.round(ft * 304.8)}mm`;
  const pct = (ft: number) => `${Math.round((ft / project.roomH) * 100)}% of ceiling height`;
  const openingLines = (): string[] => {
    if (project.floor) {
      return project.floor.openings
        .filter((o) => o.x >= room.x - 0.7 && o.x <= room.x + room.w + 0.7
          && o.z >= room.z - 0.7 && o.z <= room.z + room.d + 0.7)
        .map((o) => {
          if (o.type === "window") {
            const eff = effectiveSillHead(project.floor!, o, project.roomH);
            return `Window: width ${mm(o.width)}, sill ${mm(eff.sill)} from floor, head ${mm(eff.head)} from floor (${pct(eff.head)}).`;
          }
          if (o.type === "door") return `Door (closed): width ${mm(o.width)}, height ${mm(7)} (${pct(7)}).`;
          return `Open passage: width ${mm(o.width)}, head ${mm(Math.min(8, project.roomH - 1))}.`;
        });
    }
    return project.openings.map((o) => o.type === "door"
      ? `Door on ${o.wall} wall (closed): width ${mm(o.width)}, height ${mm(o.height)} (${pct(o.height)}), offset ${mm(o.offset)} from wall start.`
      : `Window on ${o.wall} wall: width ${mm(o.width)}, sill ${mm(o.sill)} from floor, head ${mm(o.sill + o.height)} from floor (${pct(o.sill + o.height)}), offset ${mm(o.offset)}.`);
  };
  const measurementLines = (): string[] => {
    const lines = [
      `Room ${room.name}: ${mm(room.w)} wide x ${mm(room.d)} deep, ceiling height ${mm(project.roomH)} (${fmtFt(project.roomH)}) = 100% height reference.`,
      `Camera: eye height ${mm(cam.y)} from floor, lens ${cam.lensMm}mm.`,
      wallDesign.topFt >= project.roomH - 0.05 && wallDesign.bottomFt <= 0.02
        ? `Wall paint/panel design: full height, floor to ceiling (${mm(project.roomH)}). No paint band ending mid-wall.`
        : `Wall paint/panel design: from ${mm(wallDesign.bottomFt)} to ${mm(wallDesign.topFt)} from floor. Top edge at ${pct(wallDesign.topFt)}. The paint/panel must end at exactly this height on every wall — not higher, not lower.`,
      ...openingLines(),
      "Objects (width x depth x height, base height from floor, top height, centre position from room north-west corner, facing):",
      ...required.map((r) => {
        const o = r.objId ? project.objects.find((x) => x.id === r.objId) : null;
        if (!o) return `- ${r.code} ${r.name}: surface of ${room.name}.`;
        const base = o.y ?? 0;
        return `- ${r.code} ${o.name}: ${mm(o.w)} x ${mm(o.d)} x ${mm(o.h)} high, base ${mm(base)}, top ${mm(base + o.h)} (${pct(base + o.h)}), centre ${mm(o.x - room.x)} from west wall, ${mm(o.z - room.z)} from north wall, rotated ${Math.round(o.rot)} degrees.`;
      }),
    ];
    return lines;
  };
  const sceneSummary = () => [
    `MEASUREMENTS — keep exact proportions:`,
    ...measurementLines(),
    `Checklist: ${required.map((r) => `${r.code} ${r.name}${r.refImage ? " (reference)" : " (no reference)"}`).join(", ")}`,
    "Mistake check must include, in English: camera angle, layout, doors/windows same place and closed, room/ceiling height correct, paint/panel height correct, door/window height correct, furniture size/height correct, each reference matches, nothing extra, nothing missing, no warped furniture/text. Unsure is never a pass.",
  ].join("\n").slice(0, 7800);

  const buildPrompt = (refs: ChecklistRow[]) => {
    const lines = [
      "Edit Image 1 (the 3D scene snapshot) into a photorealistic interior photograph of this exact room.",
      "Image 1 is the layout and camera reference. The following images are design references for specific objects.",
      "",
      "FIXED — DO NOT CHANGE:",
      `- Camera angle, framing and lens (${cam.lensMm}mm, eye height ${(cam.y * 304.8).toFixed(0)}mm) exactly as Image 1.`,
      `- Room architecture: walls, window and door positions and sizes, ceiling height ${fmtFt(project.roomH)}, room ${room.name} ${fmtFt(room.w)} x ${fmtFt(room.d)}.`,
      "- Every furniture position, facing and size exactly as Image 1. Do not move, rotate, add or remove any object.",
      "- Doors stay CLOSED, flush in their frames, exactly as Image 1 — do not open any door.",
      "- Daylight direction through the windows as placed in Image 1.",
      "",
      "MEASUREMENTS — REAL SIZE, KEEP EXACT PROPORTIONS (do not make anything taller, shorter, wider or narrower):",
      ...measurementLines().map((l) => `- ${l}`),
      "- Use the ceiling height and door height as the scale reference in the photo. Paint/panel top edge, window sill/head, sofa back, bed headboard, wardrobe top and lamp height must all sit at the same fraction of ceiling height as Image 1.",
      "",
      "APPLY THESE REFERENCE DESIGNS (reproduce each one exactly on its object):",
      ...refs.map((r, i) =>
        `- Image ${i + 2} = reference ${r.code}: apply to the ${r.detail}. Copy its design, material, colour and proportions exactly; keep the object's position and size from Image 1.`),
      ...required.filter((r) => !refs.includes(r)).map((r) =>
        `- ${r.code} (${r.detail}): no reference given — keep the design and colour from Image 1, upgrade only to realistic material.`),
      "",
      "LOOK: professional interior photograph, warm neutral palette (cream walls, beige upholstery, warm wood, soft brass),",
      "warm cove ceiling light and panel backlight glowing as in Image 1, glossy floor with soft reflection,",
      "layered curtains, cushions, patterned rug, lamps and small decor exactly where Image 1 places them, soft shadows,",
      "no people, no text, no numbers, no watermark.",
    ];
    return lines.join("\n");
  };

  const downloadPack = async () => {
    setBusy(true);
    try {
      const files: { name: string; blob: Blob }[] = [];
      const snap = await snapshotBlob();
      if (snap) files.push({ name: "scene-snapshot.png", blob: snap });
      const labelled = await labelledSnapshot();
      if (labelled) files.push({ name: "labelled-snapshot.png", blob: labelled });
      const safe = (t: string) => t.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "ref";
      const allRefs = required.filter((r) => r.refImage);
      for (const r of allRefs) {
        files.push({ name: `references/${r.code}-${safe(r.name)}.jpg`, blob: dataUrlToBlob(r.refImage!) });
      }
      files.push({ name: "render-prompt.txt", blob: new Blob([buildPrompt(allRefs)], { type: "text/plain" }) });
      files.push({
        name: "scene-data.json",
        blob: new Blob([JSON.stringify({
          project: project.name, camera: cam, focusRoom: room,
          roomW: project.roomW, roomD: project.roomD, roomH: project.roomH,
          details: project.details ?? "standard",
          wallDesign,
          measurements: measurementLines(),
          checklist: required.map((r, i) => ({
            number: i + 1, code: r.code, name: r.name, detail: r.detail,
            hasReference: !!(r.refImage || r.refLink),
          })),
          objects: project.objects.filter((o) => detailVisible(project, o))
            .map((o) => ({ name: o.name, kind: o.kind, variant: o.variant ?? null, x: o.x, z: o.z, y: o.y ?? 0, rot: o.rot, w: o.w, d: o.d, h: o.h, color: o.color, detail: !!o.detail, importedModel: !!o.meshId, refLink: o.refLink ?? null, hasRefImage: !!o.refImage })),
          wallRefs: (project.wallRefs ?? []).map((r) => ({ wall: r.wallKey, label: r.label, refLink: r.refLink ?? null, hasRefImage: !!r.refImage })),
          floor: project.floor ?? null, openings: project.openings,
        }, null, 2)], { type: "application/json" }),
      });
      files.push({
        name: "README.txt",
        blob: new Blob([[
          "Render pack — Interior Builder",
          "",
          "scene-snapshot.png = your 3D room from the chosen camera angle.",
          "labelled-snapshot.png = same view, numbers match the Render checklist order.",
          "references/ = one photo per object/wall, named by code (LAMP-1, BED-1...).",
          "render-prompt.txt = mapping prompt: fixed camera/architecture first,",
          "then each reference bound to its object by code and position.",
          "",
          "The in-app Render button sends this same snapshot + references to",
          "the queue and returns the photo here with a mistake checklist.",
        ].join("\n")], { type: "text/plain" }),
      });
      const zip = await makeZip(files);
      downloadBlob(zip, `${project.name.replace(/\s+/g, "-").toLowerCase() || "interior"}-render-pack.zip`);
      notify("Render pack downloaded: snapshot + labelled snapshot + references + prompt.");
    } finally { setBusy(false); }
  };

  const blobToBase64 = async (blob: Blob): Promise<string> =>
    bytesToBase64(new Uint8Array(await blob.arrayBuffer()));

  /* Bridge: pack snapshot + references (<=1536px JPEG) and queue the
     job for the service. Non-blocking — user keeps editing, polling above
     brings the photo back into this page. */
  const runBridgeRender = async () => {
    setSending(true);
    setRenderError("");
    try {
      const snap = await snapshotHiRes("image/jpeg");
      if (!snap) throw new Error("Could not take the scene snapshot.");
      const snapUrl = await downscaleDataUrl(
        `data:image/jpeg;base64,${await blobToBase64(snap.blob)}`);
      const references = [];
      for (const r of sentRefs) {
        const url = await downscaleDataUrl(r.refImage!);
        references.push({
          code: r.code, label: r.detail,
          dataBase64: url.split(",")[1] ?? "",
          mimeType: "image/jpeg" as const,
        });
      }
      const started = await api.createRenderJob({
        token: pilotToken ?? undefined,
        projectId: project.id,
        projectName: project.name,
        cameraMeta: JSON.stringify(cam),
        sceneSummary: sceneSummary(),
        prompt: buildPrompt(sentRefs),
        snapshotBase64: snapUrl.split(",")[1] ?? "",
        snapshotMime: "image/jpeg",
        references,
      });
      if (!started.ok || !started.jobId) {
        throw new Error(started.error ?? "Render could not be sent — please try again.");
      }
      if (started.droppedRefs > 0) {
        notify(`Reference limit: ${started.usedRefs} sent, ${started.droppedRefs} extra stay in the pack only.`);
      }
      await refreshBridgeJobs();
      notify(started.queuePosition > 1
        ? `Render sent — your photo is being made, it takes a few minutes. Queue position ${started.queuePosition}.`
        : "Render sent — your photo is being made, it takes a few minutes.");
    } catch (err) {
      setRenderState("error");
      setRenderError(err instanceof Error ? err.message : "Render could not be sent.");
    } finally {
      setSending(false);
    }
  };

  const runRender = runBridgeRender;

  const requestAction = (action: "render" | "pack") => {
    if (missing.length > 0) {
      setWarn({ action, missing: missing.map((r) => `${r.code} ${r.name}`) });
      return;
    }
    setWarn(null);
    if (action === "render") void runRender(); else void downloadPack();
  };

  const dragSvg = (which: "cam" | "target") => (e: React.PointerEvent<SVGCircleElement>) => {
    const svg = (e.currentTarget.ownerSVGElement)!;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const rect = svg.getBoundingClientRect();
      const x = clamp(((ev.clientX - rect.left) / rect.width) * project.roomW, 0.2, project.roomW - 0.2);
      const z = clamp(((ev.clientY - rect.top) / rect.height) * project.roomD, 0.2, project.roomD - 0.2);
      onCamera(which === "cam" ? { ...cam, x, z } : { ...cam, tx: x, tz: z });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <section id="render-step-1" className="scroll-mt-36 space-y-3">
      <div>
        <h2 className="text-lg font-extrabold">1 · Camera</h2>
        <p className="text-sm text-[var(--dim)]">Pick the angle. This exact view becomes the photo.</p>
      </div>
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="text-sm font-bold">Camera preview — {room.name}</span>
          <span className="mono text-[11px] text-[var(--dim)]">{cam.lensMm}mm · eye {fmtFt(cam.y)}</span>
        </div>
        <canvas ref={canvasRef} aria-label="Camera preview" className="aspect-video w-full rounded-xl border border-[var(--border)] bg-black" />
      </div>
      <div>
        <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Camera preset (eye level 1.6m)</div>
        <div className="flex flex-wrap gap-1.5">
          <Btn label="Camera NW corner" onClick={() => corner(-1, -1)}>NW corner</Btn>
          <Btn label="Camera NE corner" onClick={() => corner(1, -1)}>NE corner</Btn>
          <Btn label="Camera SW corner" onClick={() => corner(-1, 1)}>SW corner</Btn>
          <Btn label="Camera SE corner" onClick={() => corner(1, 1)}>SE corner</Btn>
          <Btn label="Camera top view" onClick={() => onCamera({ ...cam, x: room.x + room.w / 2, z: room.z + room.d / 2 + 0.01, y: project.roomH + 14, tx: room.x + room.w / 2, tz: room.z + room.d / 2, ty: 0 })}>Top</Btn>
          <Btn label="Use current Walk camera" onClick={() => {
            const w = walkCamRef.current;
            if (!w) { notify("Open Walk view once, then use this — it copies your Walk position."); return; }
            onCamera({
              ...cam, x: w.x, z: w.z, y: 5.5,
              tx: w.x - Math.sin(w.yaw) * 7, tz: w.z - Math.cos(w.yaw) * 7, ty: 4.4,
            });
            notify("Camera set from your Walk view position.");
          }}>Walk current</Btn>
        </div>
      </div>
      <div>
        <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Free angle — drag camera ● and target ●</div>
        <svg viewBox={`0 0 ${project.roomW} ${project.roomD}`} className="w-full rounded-xl border border-[var(--border)] bg-[#0d141c]"
          role="img" aria-label="Top view camera position editor">
          {(project.floor?.rooms ?? []).filter((r) => !r.isVoid).map((r) => (
            <rect key={r.id} x={r.x} y={r.z} width={r.w} height={r.d} fill="rgba(52,211,153,.10)" stroke="#34d399" strokeWidth="0.07" />
          ))}
          {!project.floor && <rect x="0.1" y="0.1" width={project.roomW - 0.2} height={project.roomD - 0.2} fill="none" stroke="#22d3ee" strokeWidth="0.12" />}
          {project.objects.filter((o) => detailVisible(project, o) && (o.y ?? 0) < 0.5).map((o) => (
            <rect key={o.id} x={o.x - o.w / 2} y={o.z - o.d / 2} width={o.w} height={o.d}
              fill="rgba(34,211,238,.18)" stroke="#22d3ee" strokeWidth="0.04" transform={`rotate(${o.rot} ${o.x} ${o.z})`} />
          ))}
          <line x1={cam.x} y1={cam.z} x2={cam.tx} y2={cam.tz} stroke="#f59e0b" strokeWidth="0.09" strokeDasharray="0.35 0.22" />
          <circle cx={cam.tx} cy={cam.tz} r={Math.max(0.42, project.roomW * 0.022)} fill="#f59e0b" stroke="#0b0f14" strokeWidth="0.08"
            style={{ cursor: "grab", touchAction: "none" }} onPointerDown={dragSvg("target")} aria-label="Drag camera target" />
          <circle cx={cam.x} cy={cam.z} r={Math.max(0.5, project.roomW * 0.026)} fill="#22d3ee" stroke="#0b0f14" strokeWidth="0.08"
            style={{ cursor: "grab", touchAction: "none" }} onPointerDown={dragSvg("cam")} aria-label="Drag camera position" />
        </svg>
        <div className="mt-2 grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Camera height {fmtFt(cam.y)}</span>
            <input aria-label="Camera height" type="range" min={1} max={Math.max(2, project.roomH - 0.3)} step={0.1} value={Math.min(cam.y, project.roomH - 0.3)}
              onChange={(e) => onCamera({ ...cam, y: Number(e.target.value) })} className="w-full accent-cyan-400" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Target height {fmtFt(cam.ty)}</span>
            <input aria-label="Camera target height" type="range" min={0} max={project.roomH} step={0.1} value={cam.ty}
              onChange={(e) => onCamera({ ...cam, ty: Number(e.target.value) })} className="w-full accent-amber-400" />
          </label>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Lens</span>
          {[18, 24, 35, 50].map((mm) => (
            <button key={mm} type="button" aria-label={`Lens ${mm}mm`} onClick={() => onCamera({ ...cam, lensMm: mm })}
              className={`rounded-lg px-3 py-2 text-sm font-bold ${cam.lensMm === mm ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface2)]"}`}>
              {mm}mm
            </button>
          ))}
        </div>
      </div>

      </section>
      <div className="space-y-3">
      <section id="render-step-2" className="scroll-mt-36 space-y-3">
      <div>
        <h2 className="text-lg font-extrabold">2 · References</h2>
        <p className="text-sm text-[var(--dim)]">Tap Add reference — it takes you to that exact thing. Attach the photo, then come back here.</p>
      </div>
      <div className="rounded-xl border border-cyan-400/30 bg-cyan-400/5 p-3">
        <div className="text-sm font-extrabold">Real measurements — AI must keep these heights</div>
        <p className="mono mt-1 text-xs leading-relaxed text-slate-300">
          {room.name} {fmtFt(room.w)} × {fmtFt(room.d)} · ceiling {fmtFt(project.roomH)} ({mm(project.roomH)})
          {" · "}camera eye {fmtFt(cam.y)} · {cam.lensMm}mm
        </p>
        <div className="mt-2 grid grid-cols-2 gap-2">
          <DimInput small allowZero label="Paint / panel bottom" value={wallDesign.bottomFt}
            onCommit={(v) => onWallDesign({ bottomFt: clamp(v, 0, wallDesign.topFt - 0.2), topFt: wallDesign.topFt })} />
          <DimInput small label="Paint / panel top" value={wallDesign.topFt}
            onCommit={(v) => onWallDesign({ bottomFt: wallDesign.bottomFt, topFt: clamp(v, wallDesign.bottomFt + 0.2, project.roomH) })} />
        </div>
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          {wallDesign.topFt >= project.roomH - 0.05 && wallDesign.bottomFt <= 0.02
            ? "Paint/panel is full height (floor to ceiling). Lower the top height if your design ends mid-wall — the band shows in 3D and the AI keeps that exact height."
            : `Paint/panel ends at ${fmtFt(wallDesign.topFt)} (${mm(wallDesign.topFt)}, ${pct(wallDesign.topFt)}). The band shows in 3D; the AI photo and mistake check must keep this height.`}
        </p>
      </div>
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface2)] p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-extrabold">Reference checklist — {room.name}</div>
          <span className={`mono rounded px-2 py-1 text-[11px] font-extrabold ${missing.length ? "bg-amber-400/20 text-amber-200" : "bg-emerald-400/20 text-emerald-200"}`}>
            {ready.length}/{required.length} ready
          </span>
        </div>
        <p className="mt-0.5 text-xs text-[var(--dim)]">Add a reference for everything, including lamps. Missing items are amber.</p>
        <div className="mt-2 space-y-1.5">
          {checklist.map((row) => {
            const has = !!(row.refImage || row.refLink);
            return (
              <div key={row.key}
                className={`flex flex-wrap items-center gap-2 rounded-lg p-2 ${highlightKey === row.key ? "bg-emerald-400/15 ring-2 ring-emerald-300" : !row.inFrame ? "bg-[#0d141c] opacity-45" : has ? "bg-[#0d141c]" : "bg-amber-400/10 ring-1 ring-amber-400/40"}`}>
                <span className="mono w-6 shrink-0 text-center text-[11px] font-bold text-[var(--dim)]">{row.inFrame ? required.indexOf(row) + 1 : "–"}</span>
                {row.refImage
                  ? <img src={row.refImage} alt={`Reference ${row.code}`} className="h-10 w-10 shrink-0 rounded object-cover" />
                  : <span className="flex h-10 w-10 shrink-0 items-center justify-center break-all rounded bg-[var(--surface)] px-0.5 text-center text-[8px] font-extrabold leading-tight text-[var(--dim)]">{row.code.split("-")[0]}</span>}
                <div className="min-w-[92px] flex-1">
                  <div className="truncate text-sm font-bold">{row.name} <span className="mono text-[10px] font-bold text-cyan-300">{row.code}</span></div>
                  <div className="truncate text-[11px] text-[var(--dim)]">{row.inFrame ? row.detail : "not in camera frame"}</div>
                </div>
                <button type="button" aria-label={`${has ? "Change" : "Add"} reference for ${row.code} ${row.name} — go to it`}
                  onClick={() => onGoToThing(row.key, `${row.code} ${row.name}`, row.objId)}
                  className={`shrink-0 rounded-lg px-3 py-2.5 text-[13px] font-extrabold ${has ? "bg-emerald-400/20 text-emerald-200" : "bg-[var(--accent)] text-[var(--on-accent)]"}`}>
                  {has ? "Reference ✓ →" : "Add reference →"}
                </button>
                <label className="shrink-0 cursor-pointer rounded-lg bg-[var(--surface)] px-2.5 py-2.5 text-[12px] font-bold ring-1 ring-[var(--border)]">
                  Quick attach
                  <input aria-label={`Quick attach reference photo for ${row.code} ${row.name}`} type="file" accept="image/*" className="hidden"
                    onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) attachRowPhoto(row, f); }} />
                </label>
                {row.objId && (
                  <button type="button" aria-label={`Change real model for ${row.code} ${row.name}`}
                    onClick={() => onGoToThing(row.key, `${row.code} ${row.name}`, row.objId)}
                    className="shrink-0 rounded-lg bg-[var(--surface)] px-2.5 py-2.5 text-[12px] font-extrabold ring-1 ring-[var(--border)]">
                    Real model
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {droppedRefs > 0 && (
          <p className="mt-2 text-xs text-amber-200">
            One render sends the scene + {maxRefs} references. {droppedRefs} extra references go in the pack only. Add main furniture references first.
          </p>
        )}
      </div>

      </section>
      <section id="render-step-3" className="scroll-mt-36 space-y-3">
      <div>
        <h2 className="text-lg font-extrabold">3 · Render photo</h2>
        <p className="text-sm text-[var(--dim)]">One tap. Same room, same heights, references applied.</p>
      </div>
      {warn && (
        <div className="rounded-xl border border-amber-400/50 bg-amber-400/10 p-3" role="alert">
          <div className="text-sm font-extrabold text-amber-100">{warn.missing.length} references missing</div>
          <p className="mt-1 text-xs leading-relaxed text-amber-100/90">
            Without a reference, these will stay like the snapshot: {warn.missing.join(", ")}.
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Btn kind="primary" label="Add references first" onClick={() => setWarn(null)}>Add references first</Btn>
            <Btn label={warn.action === "render" ? "Render anyway" : "Make pack anyway"}
              onClick={() => { const a = warn.action; setWarn(null); if (a === "render") void runRender(); else void downloadPack(); }}>
              {warn.action === "render" ? "Render anyway" : "Make pack anyway"}
            </Btn>
          </div>
        </div>
      )}

      <div className="rounded-xl border border-cyan-400/30 bg-cyan-400/5 p-3">
        <div className="font-extrabold">AI render photo</div>
        <p className="mt-0.5 text-xs text-[var(--dim)]">Image-edit only: snapshot + your references. No text-to-image.</p>
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          Snapshot + {sentRefs.length} references go to the render queue. The same room photo comes back here with a ✓/✗ mistake checklist. It takes a few minutes; keep editing meanwhile.
        </p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Btn kind="primary" label="Render AI photo" disabled={sending}
            onClick={() => requestAction("render")}>
            {sending ? "Sending render…" : "Render AI photo"}
          </Btn>
          <Btn label="Make render pack" onClick={() => requestAction("pack")}>
            {busy ? "Packing…" : "Make render pack"}
          </Btn>
          <Btn label="Download camera snapshot PNG" onClick={() => {
            void snapshotBlob().then((b) => {
              if (b) downloadBlob(b, `${project.name.replace(/\s+/g, "-").toLowerCase() || "interior"}-camera.png`);
            });
          }}>Snapshot PNG</Btn>
        </div>
        {renderState === "error" && renderError && (
          <p className="mt-2 rounded-lg bg-red-500/10 px-2 py-1.5 text-xs text-red-200" role="alert">{renderError}</p>
        )}
        {bridgeJobs.filter((j) =>
          j.status === "pending" || j.status === "processing"
          || j.status === "failed" || j.status === "expired").slice(0, 3).map((j) => (
          <div key={j.jobId} role="status"
            className={`mt-2 rounded-lg px-2.5 py-2 text-xs ${
              j.status === "failed" || j.status === "expired"
                ? "bg-red-500/10 text-red-200" : "bg-cyan-400/10 text-cyan-100"}`}>
            {j.status === "pending" && (
              <>Render sent — your photo is being made, it takes a few minutes.
                {j.queuePosition > 1
                  ? ` Queue position ${j.queuePosition}.`
                  : " First in queue."}
                {" "}Keep editing meanwhile — the photo will appear here.</>
            )}
            {j.status === "processing" && (
              <>Your photo is being made — your render was picked up, it takes a few minutes.
                {" "}Keep editing meanwhile.</>
            )}
            {(j.status === "failed" || j.status === "expired") && (
              <>{j.error ?? "Render failed."}</>
            )}
            <span className="mt-1.5 flex flex-wrap gap-1.5">
              {j.status === "pending" && (
                <Btn label="Cancel render" onClick={() => {
                  void api.cancelRenderJob({ token: pilotToken ?? undefined, jobId: j.jobId })
                    .then((r) => {
                      notify(r.ok ? "Render cancelled." : (r.error ?? "Cancel failed."));
                      void refreshBridgeJobs();
                    })
                    .catch(() => notify("Cancel failed — please try again."));
                }}>Cancel render</Btn>
              )}
              {(j.status === "failed" || j.status === "expired") && j.canRetry && (
                <Btn kind="primary" label="Retry render" onClick={() => {
                  void api.retryRenderJob({ token: pilotToken ?? undefined, jobId: j.jobId })
                    .then((r) => {
                      notify(r.ok
                        ? "Render sent again — your photo is being made, it takes a few minutes."
                        : (r.error ?? "Retry failed."));
                      void refreshBridgeJobs();
                    })
                    .catch(() => notify("Retry failed — please try again."));
                }}>Retry render</Btn>
              )}
            </span>
          </div>
        ))}
        {renderImage && (
          <div id="render-step-4" className="mt-3 scroll-mt-36">
            <h3 className="mb-2 text-base font-extrabold">4 · Result</h3>
            {snapshotImage ? (
              <div>
                <div className="relative overflow-hidden rounded-xl border border-[var(--border)]">
                  <img src={snapshotImage} alt="3D camera snapshot before render" className="block w-full" />
                  <img src={renderImage} alt="AI render photo of this room"
                    className="absolute inset-0 h-full w-full object-cover"
                    style={{ clipPath: `inset(0 0 0 ${compare}%)` }} />
                  <span className="absolute left-2 top-2 rounded bg-black/60 px-2 py-0.5 text-[11px] font-extrabold text-white">3D snapshot</span>
                  <span className="absolute right-2 top-2 rounded bg-black/60 px-2 py-0.5 text-[11px] font-extrabold text-white">AI render</span>
                  <span className="absolute inset-y-0 w-0.5 bg-white/90" style={{ left: `${compare}%` }} />
                </div>
                <input aria-label="Before after compare slider" type="range" min={0} max={100} value={compare}
                  onChange={(e) => setCompare(Number(e.target.value))}
                  className="mt-1 w-full accent-cyan-400" />
                <p className="text-center text-[11px] text-[var(--dim)]">Move the slider — left is the 3D snapshot, right is the AI render. Layout must match.</p>
              </div>
            ) : (
              <img src={renderImage} alt="AI render photo of this room" className="w-full rounded-xl border border-[var(--border)]" />
            )}
            {renderCheck && (
              <div className={`mt-2 rounded-xl border p-3 ${
                renderCheck.status === "pass" ? "border-emerald-400/40 bg-emerald-400/5"
                : renderCheck.status === "issues" ? "border-red-400/40 bg-red-400/5"
                : "border-amber-400/50 bg-amber-400/10"}`} role="status">
                <div className="text-sm font-extrabold">
                  {renderCheck.status === "pass" ? "Mistake check: all correct ✓"
                    : renderCheck.status === "issues"
                      ? `Mistake check: ${renderCheck.items.filter((i) => i.status === "fail").length} mistakes found ✗`
                      : renderCheck.status === "unsure"
                        ? "Mistake check: some items could not be confirmed ?"
                        : "Mistake check could not run ⚠"}
                </div>
                <p className="mt-0.5 text-xs text-[var(--dim)]">{renderCheck.summary}</p>
                {renderCheck.attempts > 1 && (
                  <p className="mt-1 text-xs text-[var(--dim)]">
                    One auto-fix render was tried
                    {renderCheck.correctedMistakes.length
                      ? ` (mistakes: ${renderCheck.correctedMistakes.join("; ")})` : ""}
                    {" "}— this is the better of the two photos (attempt {renderCheck.chosenAttempt}).
                  </p>
                )}
                {renderCheck.note && <p className="mt-1 text-xs text-amber-200">{renderCheck.note}</p>}
                {renderCheck.items.length > 0 && (
                  <ul className="mt-2 space-y-1">
                    {renderCheck.items.map((item) => (
                      <li key={item.key} className="flex items-start gap-2 text-[13px]">
                        <span aria-hidden className={`mt-0.5 shrink-0 font-extrabold ${
                          item.status === "pass" ? "text-emerald-300"
                          : item.status === "fail" ? "text-red-300" : "text-amber-300"}`}>
                          {item.status === "pass" ? "✓" : item.status === "fail" ? "✗" : "?"}
                        </span>
                        <span>
                          <b>{item.label}</b>
                          {item.note && <span className="text-[var(--dim)]"> — {item.note}</span>}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Btn kind="primary" label="Download render PNG" onClick={() => {
                void downloadRenderPng(renderImage,
                  `${project.name.replace(/\s+/g, "-").toLowerCase() || "interior"}-render.png`);
              }}>Download render PNG</Btn>
              <Btn label="Render again" disabled={sending} onClick={() => requestAction("render")}>Render again</Btn>
            </div>
          </div>
        )}
        {history.length > 0 && (
          <div className="mt-3 border-t border-[var(--border)] pt-2">
            <div className="text-sm font-extrabold">Render history — past renders of this project</div>
            <div className="mt-1.5 space-y-1.5">
              {history.map((h) => (
                <div key={h.jobId} className="flex flex-wrap items-center gap-2 rounded-lg bg-[#0d141c] p-2">
                  <span className={`rounded px-2 py-1 text-[11px] font-extrabold ${
                    h.checkStatus === "pass" ? "bg-emerald-400/20 text-emerald-200"
                    : h.checkStatus === "issues" ? "bg-red-400/20 text-red-200"
                    : "bg-amber-400/20 text-amber-200"}`}>
                    {h.checkStatus === "pass" ? "Check ✓" : h.checkStatus === "issues" ? `${h.failCount} mistakes ✗` : h.checkStatus === "unsure" ? "Check ?" : "Not checked ⚠"}
                  </span>
                  <span className="min-w-[120px] flex-1 text-xs text-[var(--dim)]">
                    {new Date(h.createdAt).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}
                    {" · "}{h.refsCount} reference{h.attempts > 1 ? " · auto-fix tried" : ""}
                  </span>
                  <Btn label={`View render from ${new Date(h.createdAt).toLocaleString("en-IN")}`}
                    onClick={() => {
                      void showRenderJob(h.jobId)
                        .then(() => notify("Past render opened with its check result."))
                        .catch((e) => notify(e instanceof Error ? e.message : "Render could not load."));
                    }}>View</Btn>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      </section>
      </div>
    </div>
  );
}

function Notice({ text }: { text: string }) {
  return (
    <div role="status" className="fixed bottom-safe-offset-4 left-1/2 z-[60] w-max max-w-[94vw] -translate-x-1/2 rounded-xl border border-cyan-400/40 bg-[#0d1a22] px-4 py-2.5 text-sm shadow-xl">
      {text}
    </div>
  );
}
function ManualModal({ onClose, onCreate }: { onClose: () => void; onCreate: (name: string, w: number, d: number, h: number, kind: RoomKind) => void }) {
  const [name, setName] = useState("Bedroom");
  const [kind, setKind] = useState<RoomKind>("bedroom");
  const [w, setW] = useState(12); const [d, setD] = useState(10.5); const [h, setH] = useState(10);
  return (
    <Modal title="Manual room — exact size" onClose={onClose}>
      <label className="block"><span className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Project name</span>
        <input {...FIELDS.saveProject.name} aria-label="Project name" value={name} onChange={(e) => setName(e.target.value)}
          className="w-full rounded-lg border border-[var(--border)] bg-[#0d141c] px-3 py-2.5" /></label>
      <label className="mt-3 block"><span className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--dim)]">Room type (starter layout + detailing)</span>
        <select aria-label="Room type" value={kind} onChange={(e) => setKind(e.target.value as RoomKind)}
          className="w-full rounded-lg border border-[var(--border)] bg-[#0d141c] px-3 py-2.5">
          <option value="bedroom">Bedroom</option><option value="living">Living</option>
          <option value="dining">Dining</option><option value="kitchen">Kitchen</option>
          <option value="toilet">Toilet</option><option value="bath">Bathroom</option>
          <option value="other">Empty room</option>
        </select></label>
      <div className="mt-3 grid grid-cols-3 gap-2">
        <DimInput label="Width" value={w} onCommit={setW} />
        <DimInput label="Depth" value={d} onCommit={setD} />
        <DimInput label="Height" value={h} onCommit={setH} />
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">Type sizes like 12'6", 10-6, or 3810mm. Starter layout + warm detailing (cove ceiling, panelling, curtains, lamps, rug, AC…) is placed — move or delete anything.</p>
      <button type="button" onClick={() => onCreate(name.trim() || "Room", clamp(w, 4, 40), clamp(d, 4, 40), clamp(h, 7, 16), kind)}
        className="mt-4 w-full rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--on-accent)]">
        Create room {fmtFt(w)} × {fmtFt(d)}
      </button>
    </Modal>
  );
}
function ImportDialog({ pending, onClose, onPlace }: {
  pending: PendingImport; onClose: () => void; onPlace: (ft: [number, number, number]) => void;
}) {
  const [ft, setFt] = useState<[number, number, number]>(pending.ft);
  return (
    <Modal title="Confirm imported model size" onClose={onClose}>
      <p className="text-sm"><b>{pending.fileName}</b> · {pending.mesh.format} · {pending.mesh.triangles.toLocaleString()} triangles</p>
      <p className="mt-1 text-sm text-[var(--dim)]">
        File units look like <b>{pending.unit}</b>. Guessed real size below — correct it if wrong, a wrong-size chair is the classic import mistake. It will sit on the floor, centered.
      </p>
      {pending.mesh.note && <p className="mt-2 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-200">{pending.mesh.note}</p>}
      <div className="mt-3 grid grid-cols-3 gap-2">
        <DimInput label="Width" value={ft[0]} onCommit={(v) => setFt([v, ft[1], ft[2]])} />
        <DimInput label="Depth" value={ft[2]} onCommit={(v) => setFt([ft[0], ft[1], v])} />
        <DimInput label="Height" value={ft[1]} onCommit={(v) => setFt([ft[0], v, ft[2]])} />
      </div>
      <div className="mt-4 flex gap-2">
        <button type="button" onClick={() => onPlace(ft)} className="flex-1 rounded-lg bg-[var(--accent)] py-3 font-extrabold text-[var(--on-accent)]">
          Place in room
        </button>
        <Btn onClick={onClose}>Cancel</Btn>
      </div>
    </Modal>
  );
}
