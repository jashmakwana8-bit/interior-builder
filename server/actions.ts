import { defineAction, z, type Ctx } from "./shim";
import { and, desc, eq, gt, lt } from "./db";
import * as schema from "./schema";
import {
  failCount, finalizeCheck,
  type CheckItem, type RenderCheck,
} from "./renderCheck";

// Owner backed-up projects are owner-only. The only sign-ins are the
// two pilot users (Darshit / Neel, below) with name + PIN verified
// server-side; their projects are enforced
// per-user from the session token, never a client-supplied id.
// The owner's own the service acting as delegate (render-bridge pickup via
// artifact.invoke_action) also counts as owner; a delegate working for
// a connection (onBehalfOf set) does not.
function isOwner(ctx: Ctx): boolean {
  // Standalone: only the bridge secret (checked in entry.ts) sets
  // viewer.isOwner. Browser users are never owner.
  return ctx.viewer?.isOwner === true;
}

/* ================= 2D plan reading: extractor -> converter =================
   Architecture (research: plan-extraction-schema-and-speed.md):
   ONE compact vision call fetches only what code cannot derive — printed
   text verbatim, wall centrelines, room seed points, opening centres and
   dimension-string anchors, all in 0-1000 image coordinates. The model
   does NO arithmetic and NO unit conversion. A deterministic converter
   then solves scale from the printed dimensions (median ratio, outliers
   rejected), derives room faces from the wall graph (L-shaped open
   circulation stays one space), snaps openings to walls, and validates
   everything. Mismatches become amber warnings — never silently wrong,
   and a room is never invented: no printed label = "Unlabelled space".
   The old pipeline (4 sequential verbose calls, 960px, model eyeballing
   feet) took 247s+ and invented Hall/Landing/Passage boxes. */

const SCHEMA_VERSION = "v5-shape-height";

/* Plan reading runs with the queue only — no paid API, no API key.
   In this app the reader reads the plan directly.
   In the standalone deploy (PLAN_BRIDGE_MODE = true there) there is
   no inference service, so the plan image queues as a bridge job
   exactly like a render: the reading service picks it up with the owner-only
   plan-bridge actions below, reads the plan, and submits the
   structured extraction; the deterministic converter then builds
   the same correction-screen plan. */
const PLAN_BRIDGE_MODE = true;
const PLAN_BRIDGE_EXPIRY_MS = 2 * 60 * 60 * 1000;

const planRoom = z.object({
  name: z.string(),
  kind: z.enum(["bedroom", "living", "dining", "kitchen", "toilet", "bath", "parking", "stairs", "passage", "balcony", "pooja", "store", "other"]),
  xFt: z.number(), yFt: z.number(), widthFt: z.number(), depthFt: z.number(),
  clearWidthFt: z.number(), clearDepthFt: z.number(),
  labelWidthFt: z.number().nullable(), labelDepthFt: z.number().nullable(),
  confidence: z.number(), notes: z.string(),
  cells: z.array(z.object({ x: z.number(), z: z.number(), w: z.number(), d: z.number() })),
  isVoid: z.boolean(), labelXFt: z.number(), labelZFt: z.number(),
  // real room outline (L-shaped / cut-corner rooms are not rectangles)
  polygon: z.array(z.object({ x: z.number(), z: z.number() })).optional(),
});
const planOpening = z.object({
  type: z.enum(["door", "window", "open"]),
  xFt: z.number(), yFt: z.number(), widthFt: z.number(),
  wallAngleDeg: z.number(), confidence: z.number(), notes: z.string(),
  // door leaf: hinge at which compass end of the opening, leaf swings
  // toward which compass side; "" when the arc could not be read
  hinge: z.string().optional(), swing: z.string().optional(),
});
const planFurniture = z.object({
  type: z.string(), xFt: z.number(), yFt: z.number(),
  widthFt: z.number(), depthFt: z.number(),
  backWall: z.string(), seats: z.number(), confidence: z.number(),
});
const planStair = z.object({
  type: z.string(), xFt: z.number(), yFt: z.number(),
  widthFt: z.number(), depthFt: z.number(),
  entrySide: z.string(), upDir: z.string(), turnDir: z.string(),
  confidence: z.number(), notes: z.string(),
});
const planSchema = z.object({
  isFloorPlan: z.boolean(),
  title: z.string(),
  overallWidthFt: z.number(), overallDepthFt: z.number(),
  outline: z.object({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() }),
  rooms: z.array(planRoom),
  openings: z.array(planOpening),
  furniture: z.array(planFurniture).optional(),
  stairs: z.array(planStair).optional(),
  wallSegs: z.array(z.object({ horiz: z.boolean(), fixed: z.number(), a0: z.number(), a1: z.number() })),
  // exact plan outline + angled (non-90 degree) wall centrelines, feet.
  // The 3D floor follows this shape — never forced to a rectangle.
  boundary: z.array(z.object({ x: z.number(), z: z.number() })).optional(),
  wallLines: z.array(z.object({ x1: z.number(), z1: z.number(), x2: z.number(), z2: z.number() })).optional(),
  // ceiling/wall height printed on the plan, when present
  ceilingHeightFt: z.number().nullable().optional(),
  ceilingHeightSource: z.string().optional(),
  warnings: z.array(z.string()),
  readSeconds: z.number(),
  scaleSource: z.string(),
});
type Plan = z.infer<typeof planSchema>;

/* ---------- Layer A: what the vision call returns (compact tuples) ---------- */
interface LayerA {
  u: string; ok: number; t: string;
  b: [number, number, number, number];               // boundary bbox 0-1000
  w: [number, number, number, number, number, number][]; // walls x1 y1 x2 y2 thick conf
  r: [string, number, number, string, string, number, number][]; // name seedX seedY printed kind void conf
  o: [string, number, number, number, number][];     // type d/w/o cx cy widthNorm conf
  dims: [string, string, number, number, number][];  // text axis from to chain
  bp?: [number, number][];                           // boundary outline points in order (L-shape, cut corner, angled)
  hgt?: string;                                      // printed ceiling/wall height verbatim, "" if not printed
  st: [number, number, number][];                    // stairs seedX seedY conf
  ext: [number, number, number, number];             // openings exist N S E W (1/0)
  // detail call (furniture symbols / stair direction / door hinge+swing)
  f?: [string, number, number, number, number, string, number, number][];
  std?: [string, number, number, number, number, string, string, string, number][];
  dr?: [number, number, string, string, number][];
}

const SHAPE = `Output ONLY compact JSON, no prose, exactly this shape:
{"u":"mm","ok":1,"t":"","b":[x0,y0,x1,y1],"bp":[[x,y]],"hgt":"","w":[[x1,y1,x2,y2,thick,conf]],"r":[["NAME",seedX,seedY,"printed size","kind",void,conf]],"o":[["d",cx,cy,width,conf]],"dims":[["text","x",from,to,chain]],"st":[[x,y,conf]],"ext":[1,1,0,0]}
The image has a faint blue 0-1000 coordinate grid (labels on edges). All coordinates are integers 0-1000, x right, y down. conf: 0 guessed, 1 clearly seen, 2 certain. Ignore furniture, fixtures, car, hatch, title block, north arrow.`;

const EXTRACT_PROMPT = `Read this 2D floor plan. ${SHAPE}
- u: unit of printed dimensions: "mm", "ftin" or "m". Ignore printed scale like 1:50.
- ok: 1 if this is a floor plan, else 0 with empty arrays.
- t: plan title as printed, or "".
- b: outer boundary box of the building walls (not dimension lines).
- w: EVERY wall centreline, split at junctions, coordinates read carefully off the grid. thick: 1 external, 0 internal. A wall continues THROUGH door/window gaps (one segment); it ends only at a truly open gap with no door. Include boundary walls. Chimney breast / wall protrusions are walls too. Partitions are NOT always aligned with each other — read each partition line at its own grid position, never copy a neighbouring room's depth.
- r: one entry per printed room label: name EXACTLY as printed, seed = label centre, printed size verbatim like "12' X 10'" or "" if none, kind one of bed liv din kit toi bath park stair pass bal pooja store other, void 1 only if the whole space is crossed by X diagonals / shaft / double-height void (a narrow X strip inside a wall is a window, not a room), conf. ALSO add one entry with name "" and seed inside each enclosed space that has NO printed label (hall, circulation, X-crossed space). NEVER invent a name for an unlabelled space.
- o: openings, scan wall by wall: north exterior, south exterior, east, west, then internal walls. Count each wall's openings first, then list every one. "d" = door with swing arc/leaf, also a main entrance opening in an exterior wall into a hall/circulation space (even if glazed, no sill lines). "w" = window/glazing/ventilator in a wall (parallel sill/frame lines inside the wall thickness; toilet ventilators count; a narrow X-crossed strip inside a wall is a window). "o" = open gap with no door leaf (open kitchen entry, passage gap, parking front). cx,cy = centre, width = opening width in 0-1000 units along its wall. Every swing arc is one "d" — two arcs back to back are two doors. Count windows on EVERY exterior wall, including the bottom/south wall.
- dims: EVERY printed dimension: each segment of each dimension chain, overall dimensions, and overall size in the title (span = boundary edges). text verbatim (e.g. "2706", "25'"), axis "x" horizontal / "y" vertical, from/to = the two extension-line coordinates the segment measures between, chain: 0 = top chain, 1 = bottom chain, 2 = left chain, 3 = right chain, 4 = standalone/overall/title. Room printed sizes go in r only, not dims.
- st: stair zone seed point(s), or [].
- ext: [north,south,east,west] 1 if that exterior wall has any window/door/glazing opening, else 0.`;

const EXTRACT_PROMPT_RETRY = EXTRACT_PROMPT + `
Your previous reply could not be parsed. Reply with the JSON object only — no markdown fence, no explanation, double quotes only, no trailing commas.`;

/* Three parallel scoped calls: geometry | openings | dimensions. Each
   prompt is short and single-purpose (less prefill, smaller output,
   fewer timeouts); results merge in code. */
const GEO_PROMPT = `Read the WALLS and ROOMS of this 2D floor plan. ${SHAPE}
Return only u, ok, t, b, bp, hgt, w, r, st. Return o and dims as [] and ext as [0,0,0,0].
- bp: the building OUTLINE as polygon points IN ORDER around the outer walls (start anywhere, go clockwise). The plan is NOT always a rectangle: L-shape, cut corner, angled/diagonal wall, offset, notch, balcony projection — every corner where the outer wall changes direction is one point. A plain rectangle returns its 4 corners. Never return the bounding box of a non-rectangular plan.
- hgt: ceiling/wall height ONLY if printed on the plan (note like "CEILING HT 10'-0\"", "WALL HEIGHT 3000", "FLOOR TO CEILING 3.0M", section/elevation height) — copy verbatim; if no height is printed return "". Never guess a height.
- u: "mm", "ftin" or "m" (unit of printed dimensions). ok: 1 if floor plan else 0. t: title as printed or "".
- b: outer boundary box of the BUILDING WALLS — not dimension lines, not a dotted plot/compound border outside the walls.
- w: EVERY wall centreline at full length (exterior walls run corner to corner), split at junctions, coordinates read carefully off the blue grid — partition positions decide room sizes, so read each line's exact grid value. ANGLED/diagonal walls keep their real angle: give their true endpoints, never snap them horizontal/vertical. thick: 1 external, 0 internal. A wall continues THROUGH door/window gaps (one segment); it ends only at a truly open gap with no door. Include boundary walls and chimney-breast protrusions. Partitions are NOT always aligned — never copy a neighbouring room's depth.
- r: one entry per printed room label: name EXACTLY as printed, seed = label centre, printed size verbatim like "12' X 10'" or "", kind one of bed liv din kit toi bath park stair pass bal pooja store other, void 1 only if the whole space is crossed by X diagonals / shaft / void (a narrow X strip inside a wall is a window, not a room). ALSO one entry with name "" and seed inside each enclosed space with NO printed label. NEVER invent a name.
- st: stair zone seed point(s) or [] — seed inside the stair flight area, not the hall beside it.`;
const OPEN_PROMPT = `Read the OPENINGS (doors/windows/open gaps) of this 2D floor plan. ${SHAPE}
Return only u, ok, b, o, ext. Return w, r, dims, st, bp as [], t and hgt as "".
- b: outer boundary box of the building walls.
- o: scan wall by wall in this order: north exterior, south exterior, east exterior, west exterior, then internal walls. For each wall, count its openings first, then list every one — missing a window is the commonest mistake. "d" = door with swing arc/leaf; also the main entrance in an exterior wall opening into a hall/circulation space, even if glazed and with no swing arc and no sill lines — that is "d", never "w". "w" = window/glazing/ventilator: parallel sill/frame lines inside the wall thickness (toilet ventilators count; a narrow X-crossed strip inside a wall is a window). "o" = open gap with no door leaf (open kitchen entry, living-to-passage gap, parking front/gate). cx,cy = centre on the wall, width = opening width in 0-1000 units along its wall. Every swing arc is one "d" — two arcs back to back are two doors. Then go room by room (dining, kitchen, each bedroom, each toilet): every room touching an exterior wall usually has a window or ventilator on that wall — if you found none for such a room, look at that wall again before returning.
- ext: [north,south,east,west] 1 if that exterior wall has any opening, else 0.`;
const DIMS_PROMPT = `Read the PRINTED DIMENSIONS of this 2D floor plan. ${SHAPE}
Return only u, ok, t, b, hgt, dims. Return w, r, o, st, bp as [] and ext as [0,0,0,0].
- hgt: ceiling/wall height ONLY if printed (note/section like "CEILING HT 10'-0\"", "3000 AFF", "FLOOR TO CEILING 3M") verbatim, else "".
- u: "mm", "ftin" or "m". t: title as printed or "". b: outer boundary box of the building walls.
- dims: EVERY printed dimension segment, verbatim text (e.g. "2706", "1783.92", "25'"): each segment of each dimension chain around the plan, overall dimensions, and overall size in the title (span = boundary edges). axis "x" horizontal / "y" vertical, from/to = the two extension-line coordinates (0-1000 grid) the segment measures between, chain: 0 = top chain, 1 = bottom chain, 2 = left chain, 3 = right chain, 4 = standalone/overall/title. List chain segments in order along the chain. Do NOT include room printed sizes (like 12' X 10' inside rooms) and do NOT add segments together — code does all arithmetic.`;

/* Detail call, same parallel batch, non-blocking: furniture symbols,
   stair flight direction and door hinge/swing. Kept OUT of the wall
   call so furniture clutter never becomes fake walls; if it times out
   the draft still renders with assumed furniture, clearly marked.
   face = compass side the item's BACK/head is against (bed headboard
   wall, sofa backrest, WC tank). One convention for everything. */
const DETAIL_PROMPT = `Read the FURNITURE SYMBOLS, STAIR DIRECTION and DOOR SWINGS of this 2D floor plan. The image has a faint blue 0-1000 coordinate grid (labels on edges). Coordinates are integers 0-1000, x right (east), y down (south). Top of image = north.
Output ONLY compact JSON, no prose, exactly this shape:
{"f":[["bed_double",x1,y1,x2,y2,"E",2,0]],"std":[["straight",x1,y1,x2,y2,"W","E","",2]],"dr":[[cx,cy,"W","N",2]]}
- f: ONLY furniture/fixtures actually DRAWN as symbols. Do NOT invent furniture for empty rooms — an empty room returns nothing. type one of: bed_double bed_single side_table wardrobe sofa3 sofa2 armchair coffee_table tv_unit dining study dressing wc basin shower bath kitchen_counter fridge washing pooja shoe_rack car. x1,y1,x2,y2 = symbol bounding box. face = compass side (N/E/S/W) the item's BACK or HEAD is against: bed = headboard/pillow end (pillows are drawn at the head); sofa/armchair = backrest side; wc = tank/cistern side; basin/wardrobe/tv_unit/fridge/study/dressing = back against wall; car = nose direction; dining/coffee_table = "". Kitchen counter: one entry per straight run. Dining: seats = chairs drawn around it (count them), else 0. conf: 0 guessed, 1 seen, 2 certain. Max 40 items.
- std: each stair zone: type "straight" (ONE flight: a single set of parallel tread lines across the strip — a handrail/cut line along the middle does NOT make it two flights), "dogleg" (only when TWO flights are drawn side by side separated by a well gap, with a landing spanning both at one end), "L" (two flights at 90 degrees + corner landing) or "unknown". When in doubt between straight and dogleg, choose straight. If tread lines run in TWO PERPENDICULAR directions (one flight with horizontal tread lines, another with vertical tread lines) meeting at a corner landing, that is "L" (quarter-turn), never dogleg — set turnDir to the second flight\u2019s ascent direction. x1,y1,x2,y2 = whole stair zone box. entrySide = compass side where you enter at the bottom (from door/passage/parking). upDir = compass direction the first flight ASCENDS toward (tread lines are perpendicular to the flight; an UP arrow or a diagonal break/cut line shows ascent; the blank landing is at the top end). turnDir = for L only, direction the second flight ascends; else "". If no stair, [].
- dr: EVERY door with a swing arc/leaf: cx,cy = centre of the doorway opening, hinge = compass end of the opening where the hinge sits (the arc's centre / leaf's fixed end), swing = compass side the leaf swings TOWARD (the side the arc bulges into). conf as above. Open gaps with no leaf are NOT doors — leave them out.`;
const detailSchema = z.object({
  f: z.array(z.tuple([z.string(), z.number(), z.number(), z.number(), z.number(), z.string(), z.number(), z.number()])),
  std: z.array(z.tuple([z.string(), z.number(), z.number(), z.number(), z.number(), z.string(), z.string(), z.string(), z.number()])),
  dr: z.array(z.tuple([z.number(), z.number(), z.string(), z.string(), z.number()])),
});
function parseDetail(raw: string): Pick<LayerA, "f" | "std" | "dr"> | null {
  const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let j: Record<string, unknown>;
  try { j = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>; }
  catch { return null; }
  const compass = (v: unknown) => { const t = str(v).toUpperCase().slice(0, 1); return "NESW".includes(t) ? t : ""; };
  return {
    f: arr(j.f).slice(0, 40).map((x) => { const a = tup(x); return [str(a[0]), num(a[1]), num(a[2]), num(a[3]), num(a[4]), compass(a[5]), num(a[6]), num(a[7])] as NonNullable<LayerA["f"]>[number]; }),
    std: arr(j.std).slice(0, 4).map((x) => { const a = tup(x); return [str(a[0]), num(a[1]), num(a[2]), num(a[3]), num(a[4]), compass(a[5]), compass(a[6]), compass(a[7]), num(a[8])] as NonNullable<LayerA["std"]>[number]; }),
    dr: arr(j.dr).slice(0, 40).map((x) => { const a = tup(x); return [num(a[0]), num(a[1]), compass(a[2]), compass(a[3]), num(a[4])] as NonNullable<LayerA["dr"]>[number]; }),
  };
}

/* ---------- tolerant Layer A parsing (model output is untrusted) ---------- */
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (v == null ? "" : String(v));
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const tup = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function parseLayerA(raw: string): LayerA | null {
  const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let j: Record<string, unknown>;
  try { j = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>; }
  catch { return null; }
  const b = tup(j.b);
  const ext = tup(j.ext);
  return {
    u: str(j.u) || "ftin",
    ok: num(j.ok),
    t: str(j.t),
    b: [num(b[0]), num(b[1]), num(b[2]), num(b[3])],
    w: arr(j.w).map((x) => { const a = tup(x); return [num(a[0]), num(a[1]), num(a[2]), num(a[3]), num(a[4]), num(a[5])] as LayerA["w"][number]; }),
    r: arr(j.r).map((x) => { const a = tup(x); return [str(a[0]), num(a[1]), num(a[2]), str(a[3]), str(a[4]), num(a[5]), num(a[6])] as LayerA["r"][number]; }),
    o: arr(j.o).map((x) => { const a = tup(x); return [str(a[0]), num(a[1]), num(a[2]), num(a[3]), num(a[4])] as LayerA["o"][number]; }),
    dims: arr(j.dims).map((x) => { const a = tup(x); return [str(a[0]), str(a[1]), num(a[2]), num(a[3]), num(a[4])] as LayerA["dims"][number]; }),
    bp: arr(j.bp).map((x) => { const a = tup(x); return [num(a[0]), num(a[1])] as [number, number]; }).filter(([x, y]) => x > 0 && y > 0),
    hgt: str(j.hgt),
    st: arr(j.st).map((x) => { const a = tup(x); return [num(a[0]), num(a[1]), num(a[2])] as LayerA["st"][number]; }),
    ext: [num(ext[0]), num(ext[1]), num(ext[2]), num(ext[3])],
  };
}

const layerASchema = z.object({
  u: z.string(), ok: z.number(), t: z.string(),
  b: z.array(z.number()),
  w: z.array(z.array(z.number())),
  r: z.array(z.tuple([z.string(), z.number(), z.number(), z.string(), z.string(), z.number(), z.number()])),
  o: z.array(z.tuple([z.string(), z.number(), z.number(), z.number(), z.number()])),
  dims: z.array(z.tuple([z.string(), z.string(), z.number(), z.number(), z.number()])),
  bp: z.array(z.array(z.number())).optional(),
  hgt: z.string().optional(),
  st: z.array(z.array(z.number())),
  ext: z.array(z.number()),
});

/* ---------- dimension text parsing (code does all arithmetic) ---------- */
function parseDimMm(text: string, unit: string): number | null {
  const t = text.trim().toLowerCase().replace(/,/g, "").replace(/x$/, "").trim();
  if (!t) return null;
  let m = t.match(/([\d.]+)\s*mm\b/); if (m) return parseFloat(m[1]!);
  m = t.match(/([\d.]+)\s*m\b/); if (m && !t.includes("'")) return parseFloat(m[1]!) * 1000;
  // ft/inch: 12' 6" / 12'6 / 12.5' / 7' 6"
  m = t.match(/(\d+(?:\.\d+)?)\s*'\s*(?:(\d+(?:\.\d+)?)\s*(?:(\d+)\s*\/\s*(\d+))?\s*"?)?/);
  if (m && t.includes("'")) {
    let inch = m[2] ? parseFloat(m[2]) : 0;
    if (m[3] && m[4]) inch += parseInt(m[3], 10) / parseInt(m[4], 10);
    return (parseFloat(m[1]!) * 12 + inch) * 25.4;
  }
  m = t.match(/^([\d.]+)\s*"$/); if (m) return parseFloat(m[1]!) * 25.4;
  const plain = parseFloat(t);
  if (!Number.isFinite(plain) || plain <= 0) return null;
  if (unit === "mm") return plain;
  if (unit === "m") return plain < 100 ? plain * 1000 : plain;
  return plain * 304.8; // ftin plain number = feet
}
function parsePrintedSize(text: string, unit: string): [number, number] | null {
  if (!text.trim()) return null;
  const parts = text.split(/[x×]/i).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const a = parseDimMm(parts[0]!, unit), b = parseDimMm(parts[1]!, unit);
  if (!a || !b) return null;
  return [a, b];
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
};
const MM_FT = 304.8;

/* ---------- converter: Layer A (0-1000 coords) -> metric plan ---------- */
interface WallN { horiz: boolean; fixed: number; a0: number; a1: number; thick: number; conf: number; anchored?: boolean }
interface Meta {
  dx: number; dy: number; drawW: number; drawH: number; S: number;
  cx0: number; cy0: number; cx1: number; cy1: number;
  // CV line candidates from client ink projection profiles:
  // [horiz?1:0, pos, spanA0, spanA1, strengthPct, bandWidth] in 0-1000 units
  cv?: number[][];
  // exact text extracted from the source file (PDF text layer / DXF
  // TEXT+ DIMENSION entities): labels, dimension strings, height notes
  hints?: string[];
}

/* ---------- plan shape + printed ceiling height ---------- */
function pointInPolyN(x: number, y: number, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if ((a[1] > y) !== (b[1] > y)) {
      const xAt = a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]);
      if (x < xAt) inside = !inside;
    }
  }
  return inside;
}
function polyAreaN(poly: [number, number][]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!, q = poly[(i + 1) % poly.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a / 2);
}
/** Ceiling/wall height printed on the plan. Sources, in order: the
    reader's hgt field, then exact file text (PDF/DXF hints) lines that
    name a ceiling/wall height. Absent = null (client uses regular
    10 ft and says so). Never guessed from door/window sizes. */
function parseCeilingHeightFt(hgt: string, hints: string[], unit: string): { ft: number; source: string } | null {
  const valueFt = (text: string): number | null => {
    const t = text.toLowerCase();
    let m = t.match(/(\d+(?:\.\d+)?)\s*'\s*(?:(\d+(?:\.\d+)?)\s*(?:(\d+)\s*\/\s*(\d+))?\s*")?/);
    if (m && t.includes("'")) {
      let inch = m[2] ? parseFloat(m[2]) : 0;
      if (m[3] && m[4]) inch += parseInt(m[3], 10) / parseInt(m[4], 10);
      return parseFloat(m[1]!) + inch / 12;
    }
    m = t.match(/([\d,]+(?:\.\d+)?)\s*mm\b/);
    if (m) return parseFloat(m[1]!.replace(/,/g, "")) / MM_FT;
    m = t.match(/(\d+(?:\.\d+)?)\s*m\b/);
    if (m) return parseFloat(m[1]!) / 0.3048;
    m = t.match(/([\d,]+(?:\.\d+)?)/);
    if (m) {
      const v = parseFloat(m[1]!.replace(/,/g, ""));
      if (unit === "mm" && v > 100) return v / MM_FT;
      if (unit === "m" && v < 20) return v / 0.3048;
      if (v >= 7 && v <= 16) return v; // plain feet
      if (v > 100) return v / MM_FT;
    }
    return null;
  };
  const plausible = (ft: number | null): ft is number => ft !== null && ft >= 7 && ft <= 16.5;
  if (hgt.trim()) {
    const ft = valueFt(hgt);
    if (plausible(ft)) return { ft, source: `Height from plan: "${hgt.trim()}"` };
  }
  for (const line of hints) {
    if (!/ceiling|wall\s*height|floor\s*to\s*ceiling|clear\s*height|room\s*height|height\s*of\s*(room|wall|ceiling)/i.test(line)) continue;
    const ft = valueFt(line);
    if (plausible(ft)) return { ft, source: `Height from plan: "${line.trim()}"` };
  }
  return null;
}
/** Outline polygon of a union of axis rectangles (room cells). */
function rectUnionPolygon(rects: { x: number; z: number; w: number; d: number }[]): { x: number; z: number }[] {
  if (!rects.length) return [];
  const key = (x: number, z: number) => `${Math.round(x * 1000)},${Math.round(z * 1000)}`;
  const edgeCount = new Map<string, { a: [number, number]; b: [number, number]; n: number }>();
  const addEdge = (a: [number, number], b: [number, number]) => {
    const k1 = `${key(a[0], a[1])}|${key(b[0], b[1])}`;
    const k2 = `${key(b[0], b[1])}|${key(a[0], a[1])}`;
    const rev = edgeCount.get(k2);
    if (rev) { rev.n--; if (rev.n <= 0) edgeCount.delete(k2); return; }
    const cur = edgeCount.get(k1);
    if (cur) cur.n++;
    else edgeCount.set(k1, { a, b, n: 1 });
  };
  for (const r of rects) {
    const x0 = r.x, x1 = r.x + r.w, z0 = r.z, z1 = r.z + r.d;
    addEdge([x0, z0], [x1, z0]);
    addEdge([x1, z0], [x1, z1]);
    addEdge([x1, z1], [x0, z1]);
    addEdge([x0, z1], [x0, z0]);
  }
  const edges = [...edgeCount.values()];
  if (!edges.length) return [];
  const byStart = new Map<string, { a: [number, number]; b: [number, number] }[]>();
  for (const e of edges) {
    const k = key(e.a[0], e.a[1]);
    const arr = byStart.get(k) ?? [];
    arr.push(e); byStart.set(k, arr);
  }
  // chain the longest loop
  let best: [number, number][] = [];
  const used = new Set<object>();
  for (const start of edges) {
    if (used.has(start)) continue;
    const loop: [number, number][] = [start.a];
    let cur: { a: [number, number]; b: [number, number] } | undefined = start;
    let guard = 0;
    while (cur && guard++ < edges.length + 2) {
      used.add(cur);
      loop.push(cur.b);
      if (key(cur.b[0], cur.b[1]) === key(loop[0]![0], loop[0]![1])) break;
      const nexts: { a: [number, number]; b: [number, number] }[] = (byStart.get(key(cur.b[0], cur.b[1])) ?? []).filter((e) => !used.has(e));
      cur = nexts[0];
    }
    if (loop.length > best.length) best = loop;
  }
  if (best.length < 4) return [];
  best.pop(); // closing point repeats the first
  // drop collinear points
  const out: { x: number; z: number }[] = [];
  for (let i = 0; i < best.length; i++) {
    const a = best[(i + best.length - 1) % best.length]!;
    const b = best[i]!;
    const c = best[(i + 1) % best.length]!;
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cross) > 1e-6) out.push({ x: b[0], z: b[1] });
  }
  return out.length >= 3 ? out : best.map(([x, z]) => ({ x, z }));
}

function convert(a: LayerA, meta: Meta | null, readSeconds: number): Plan {
  const warnings: string[] = [];
  let [bx0, by0, bx1, by1] = a.b;
  if (bx1 - bx0 < 80 || by1 - by0 < 80) { bx0 = 60; by0 = 60; bx1 = 940; by1 = 940; warnings.push("Building outline was unclear — check the amber outline corners."); }
  bx0 = clamp(bx0, 0, 980); by0 = clamp(by0, 0, 980); bx1 = clamp(bx1, bx0 + 50, 1000); by1 = clamp(by1, by0 + 50, 1000);
  // Boundary must contain every labelled space and opening (parking /
  // stairs areas are often cut off when the model boxes only the house,
  // which then stretches the scale). Expand to include them.
  {
    let expanded = false;
    const pts: [number, number, number][] = [
      ...a.r.filter((r) => r[0].trim()).map((r) => [r[1], r[2], 55] as [number, number, number]),
      ...a.o.map((o) => [o[1], o[2], 25] as [number, number, number]),
    ];
    for (const [px, py, margin] of pts) {
      if (px < bx0 - 15 && px > bx0 - 260) { bx0 = Math.max(0, px - margin); expanded = true; }
      if (px > bx1 + 15 && px < bx1 + 260) { bx1 = Math.min(1000, px + margin); expanded = true; }
      if (py < by0 - 15 && py > by0 - 260) { by0 = Math.max(0, py - margin); expanded = true; }
      if (py > by1 + 15 && py < by1 + 260) { by1 = Math.min(1000, py + margin); expanded = true; }
    }
    if (expanded) warnings.push("The outline was expanded to include labelled spaces/openings outside it (e.g. parking) — check the overlay corners.");
  }

  /* Plan outline polygon (bp): L-shape / cut corner / angled wall /
     offset. Validated against the boundary box; a non-rectangular
     outline is kept exactly — the floor is never forced to the
     bounding rectangle. */
  let boundaryN: [number, number][] | null = null;
  {
    const rawBp = (a.bp ?? []).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
    const dedup: [number, number][] = [];
    for (const [x, y] of rawBp) {
      const px = clamp(x, bx0 - 25, bx1 + 25), py = clamp(y, by0 - 25, by1 + 25);
      const last = dedup[dedup.length - 1];
      if (!last || Math.hypot(px - last[0], py - last[1]) > 6) dedup.push([px, py]);
    }
    while (dedup.length > 1) {
      const f = dedup[0]!, l = dedup[dedup.length - 1]!;
      if (Math.hypot(f[0] - l[0], f[1] - l[1]) > 6) break;
      dedup.pop();
    }
    if (dedup.length >= 3 && dedup.length <= 40) {
      const xs = dedup.map((p) => p[0]), ys = dedup.map((p) => p[1]);
      const bw = Math.max(...xs) - Math.min(...xs), bh = Math.max(...ys) - Math.min(...ys);
      const boxW = bx1 - bx0, boxH = by1 - by0;
      const areaRatio = polyAreaN(dedup) / Math.max(1, bw * bh);
      if (bw > boxW * 0.7 && bh > boxH * 0.7 && areaRatio > 0.32 && areaRatio <= 1.02) {
        boundaryN = dedup;
        // outline is the truth for the box: expand box to include it
        bx0 = Math.min(bx0, Math.min(...xs)); bx1 = Math.max(bx1, Math.max(...xs));
        by0 = Math.min(by0, Math.min(...ys)); by1 = Math.max(by1, Math.max(...ys));
        if (areaRatio < 0.985) {
          warnings.push("Plan outline is not a rectangle — the 3D floor follows the exact outline (check the boundary points on the overlay).");
        }
      }
    }
  }
  const boundaryIsRect = !boundaryN || polyAreaN(boundaryN) >= (bx1 - bx0) * (by1 - by0) * 0.985;
  // Angled wall centrelines (true endpoints kept; never axis-snapped).
  const angledWallsN: [number, number, number, number][] = [];
  for (const [x1, y1, x2, y2] of a.w) {
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 26) continue;
    const dev = Math.min(Math.abs(dx), Math.abs(dy)) / len; // 0 = axis wall
    if (dev < 0.14) continue; // within ~8 degrees of an axis
    angledWallsN.push([x1, y1, x2, y2]);
  }

  /* Dimension chains are the precision source. Strings dimension
     openings and wall FEATURES: cumulative segment boundaries are wall
     FACE lines, and a small internal segment (e.g. 100) is a partition
     whose CENTRELINE is the segment midpoint. (v5 snapped centrelines
     onto face lines, a systematic ~50mm error, and clear sizes only
     subtracted half the external wall, another ~150mm.) Printed >
     CV line > model coordinate, always. */
  interface Chain { id: number; axis: "x" | "y"; segs: number[]; total: number; faces: number[] }
  const chains: Chain[] = [];
  for (const id of [0, 1, 2, 3]) {
    const axis = id < 2 ? "x" : "y";
    const raw = a.dims.filter((d) => d[4] === id && d[1] === axis)
      .map((d) => ({ v: parseDimMm(d[0], a.u) ?? 0, from: Math.min(d[2], d[3]) }))
      .filter((d) => d.v > 0).sort((p, q) => p.from - q.from);
    if (raw.length < 3) continue;
    const segs = raw.map((d) => d.v);
    const total = segs.reduce((t, v) => t + v, 0);
    if (total < 2800 || total > 65000) continue;
    const faces = [0];
    for (const v of segs) faces.push(faces[faces.length - 1]! + v);
    chains.push({ id, axis, segs, total, faces });
  }
  // Two chains on one axis must agree on the total; drop a disagreeing
  // chain's grid (its segments were probably misread) but keep scale.
  for (const axis of ["x", "y"] as const) {
    const cs = chains.filter((c) => c.axis === axis);
    if (cs.length === 2 && Math.abs(cs[0]!.total - cs[1]!.total) / Math.max(cs[0]!.total, cs[1]!.total) > 0.03) {
      warnings.push(`The two ${axis === "x" ? "horizontal" : "vertical"} dimension strings disagree — sizes on that axis need checking.`);
    }
  }
  const chainOverallX = chains.filter((c) => c.axis === "x").map((c) => c.total);
  const chainOverallY = chains.filter((c) => c.axis === "y").map((c) => c.total);

  // Wall thickness from the strings: small internal segments are
  // partitions; end segments of wall size are the external wall.
  const intSegs = chains.flatMap((c) => c.segs.slice(1, -1).filter((v) => v >= 55 && v <= 280));
  const extSegs = chains.flatMap((c) => [c.segs[0]!, c.segs[c.segs.length - 1]!].filter((v) => v >= 150 && v <= 420));
  const intT = intSegs.length ? clamp(median(intSegs), 60, 250) : a.u === "ftin" ? 115 : 100;
  const extT = extSegs.length ? clamp(median(extSegs), 150, 420) : a.u === "ftin" ? 230 : 300;

  // Dimension-grid centreline candidates (normalised coords) + printed
  // opening segments on each exterior wall (centre + exact width).
  const dimCentreX: number[] = []; // vertical wall lines (x positions)
  const dimCentreY: number[] = []; // horizontal wall lines (y positions)
  interface DimOpening { side: number; centre: number; widthMm: number }
  const dimOpenings: DimOpening[] = [];
  for (const c of chains) {
    const lo = c.axis === "x" ? bx0 : by0, span = (c.axis === "x" ? bx1 - bx0 : by1 - by0);
    const pos = (mm: number) => lo + (mm / c.total) * span;
    c.segs.forEach((v, i) => {
      const centreMm = (c.faces[i]! + c.faces[i + 1]!) / 2;
      if (i > 0 && i < c.segs.length - 1 && v >= 55 && v <= 420) {
        (c.axis === "x" ? dimCentreX : dimCentreY).push(pos(centreMm));
      }
      if (v >= 450 && v <= 4200) dimOpenings.push({ side: c.id, centre: pos(centreMm), widthMm: v });
    });
  }
  const dedupeNear = (xs: number[], tol: number): number[] => {
    const out: number[] = [];
    for (const v of [...xs].sort((p, q) => p - q)) {
      const last = out[out.length - 1];
      if (last !== undefined && v - last <= tol) out[out.length - 1] = (last + v) / 2;
      else out.push(v);
    }
    return out;
  };
  const dimLinesX = dedupeNear(dimCentreX, 4);
  const dimLinesY = dedupeNear(dimCentreY, 4);
  const dimAnchored = new Set<string>(); // "v:<pos>" / "h:<pos>" grid lines set by print
  const cvLines = (meta?.cv ?? []).filter((c) => c.length >= 6 && c[4]! >= 13 && c[5]! <= 34);

  const snapTo = (v: number, lines: number[], tol: number) => {
    let best = v, bd = tol;
    for (const l of lines) { const d = Math.abs(l - v); if (d < bd) { bd = d; best = l; } }
    return best;
  };

  /* walls: axis-snap, then fixed coordinate by evidence hierarchy:
     boundary edge > printed dimension centreline > CV ink line >
     model coordinate. Moves are measured and reported, never silent. */
  let dimMoves = 0, dimMoveMaxMm = 0;
  const approxMmPerUnit = () => (chainOverallX.length ? median(chainOverallX) / (bx1 - bx0) : 14);
  let walls: WallN[] = [];
  for (const [x1, y1, x2, y2, thick, conf] of a.w) {
    const wLen = Math.hypot(x2 - x1, y2 - y1);
    if (wLen >= 26 && Math.min(Math.abs(x2 - x1), Math.abs(y2 - y1)) / wLen >= 0.14) continue; // angled wall: kept as a true angled segment, never axis-snapped
    const horiz = Math.abs(x2 - x1) >= Math.abs(y2 - y1);
    const rawFixed = horiz ? (y1 + y2) / 2 : (x1 + x2) / 2;
    const lo = horiz ? Math.min(x1, x2) : Math.min(y1, y2);
    const hi = horiz ? Math.max(x1, x2) : Math.max(y1, y2);
    if (hi - lo < 14) continue;
    const edgeLo = horiz ? by0 : bx0, edgeHi = horiz ? by1 : bx1;
    let fixed = rawFixed, anchored = false;
    if (Math.abs(rawFixed - edgeLo) <= 15) { fixed = edgeLo; anchored = true; }
    else if (Math.abs(rawFixed - edgeHi) <= 15) { fixed = edgeHi; anchored = true; }
    else {
      // CV candidate first: if ink places this wall on its own line and
      // the nearest printed line is much farther, they are different
      // partitions — printed must not steal the wall.
      let cvPos: number | null = null, cvDist = 17;
      for (const c of cvLines) {
        if ((c[0] === 1) !== horiz) continue;
        const overlap = Math.min(hi, c[3]!) - Math.max(lo, c[2]!);
        if (overlap < (hi - lo) * 0.45) continue;
        const d = Math.abs(c[1]! - rawFixed);
        if (d < cvDist) { cvDist = d; cvPos = c[1]!; }
      }
      const dim = snapTo(rawFixed, horiz ? dimLinesY : dimLinesX, 17);
      const dimDist = Math.abs(dim - rawFixed);
      if (dim !== rawFixed && !(cvPos !== null && cvDist <= 10 && dimDist > cvDist + 6)) {
        fixed = dim; anchored = true;
        dimAnchored.add(`${horiz ? "h" : "v"}:${Math.round(dim)}`);
        const moveMm = Math.abs(dim - rawFixed) * approxMmPerUnit();
        if (moveMm > 55) { dimMoves++; dimMoveMaxMm = Math.max(dimMoveMaxMm, moveMm); }
      } else if (cvPos !== null) {
        fixed = cvPos; anchored = true; // ink line: cluster must not drift it
      }
    }
    walls.push({ horiz, fixed, a0: lo, a1: hi, thick, conf, anchored });
  }
  // cluster shared grid lines; a printed/anchored line attracts its
  // cluster and never moves itself
  for (const horiz of [true, false]) {
    const ws = walls.filter((w) => w.horiz === horiz).sort((p, q) => p.fixed - q.fixed);
    const clusters: WallN[][] = [];
    for (const w of ws) {
      const c = clusters[clusters.length - 1];
      const anchor = c?.find((x) => x.anchored);
      const ref = anchor ? anchor.fixed : c?.[0]?.fixed;
      const joins = c !== undefined && ref !== undefined
        && Math.abs(w.fixed - ref) <= (anchor || w.anchored ? 5 : 7)
        && !(anchor && w.anchored && Math.abs(w.fixed - anchor.fixed) > 4);
      if (joins) c.push(w); else clusters.push([w]);
    }
    for (const c of clusters) {
      const anchoredLines = c.filter((w) => w.anchored).map((w) => w.fixed);
      const centre = anchoredLines.length
        ? median(anchoredLines)
        : c.reduce((s, w) => s + w.fixed * (w.a1 - w.a0), 0) / c.reduce((s, w) => s + (w.a1 - w.a0), 0);
      // Anchored (printed/CV) lines never drift toward a neighbour;
      // only unanchored lines move onto the cluster centre.
      for (const w of c) if (!w.anchored) w.fixed = centre;
    }
  }
  // snap endpoints to perpendicular grid lines / boundary, clamp inside
  const gridX = [...new Set(walls.filter((w) => !w.horiz).map((w) => w.fixed))];
  const gridY = [...new Set(walls.filter((w) => w.horiz).map((w) => w.fixed))];
  for (const w of walls) {
    if (w.horiz) {
      w.fixed = clamp(snapTo(w.fixed, [by0, by1], 12), by0, by1);
      w.a0 = clamp(snapTo(w.a0, [bx0, bx1, ...gridX], 13), bx0, bx1);
      w.a1 = clamp(snapTo(w.a1, [bx0, bx1, ...gridX], 13), bx0, bx1);
    } else {
      w.fixed = clamp(snapTo(w.fixed, [bx0, bx1], 12), bx0, bx1);
      w.a0 = clamp(snapTo(w.a0, [by0, by1, ...gridY], 13), by0, by1);
      w.a1 = clamp(snapTo(w.a1, [by0, by1, ...gridY], 13), by0, by1);
    }
  }
  // Outer walls drawn just inside a plot/dotted boundary belong ON the
  // boundary; otherwise a strip of "outside" becomes a fake room.
  for (const w of walls) {
    const cross = w.horiz ? by1 - by0 : bx1 - bx0;
    if (w.a1 - w.a0 < cross * 0.5) continue;
    const lo = w.horiz ? by0 : bx0, hi = w.horiz ? by1 : bx1;
    if (Math.abs(w.fixed - lo) < cross * 0.09) w.fixed = lo;
    else if (Math.abs(w.fixed - hi) < cross * 0.09) w.fixed = hi;
  }
  if (boundaryN && !boundaryIsRect) {
    // Non-rectangular outline: its axis-aligned edges (notch / offset
    // walls) join the wall list; angled edges stay angled. The old
    // rectangle perimeter is NOT invented around it.
    for (let i = 0; i < boundaryN.length; i++) {
      const [x1, y1] = boundaryN[i]!;
      const [x2, y2] = boundaryN[(i + 1) % boundaryN.length]!;
      if (Math.abs(y2 - y1) < 4 && Math.abs(x2 - x1) > 14) {
        walls.push({ horiz: true, fixed: (y1 + y2) / 2, a0: Math.min(x1, x2), a1: Math.max(x1, x2), thick: 1, conf: 1, anchored: true });
      } else if (Math.abs(x2 - x1) < 4 && Math.abs(y2 - y1) > 14) {
        walls.push({ horiz: false, fixed: (x1 + x2) / 2, a0: Math.min(y1, y2), a1: Math.max(y1, y2), thick: 1, conf: 1, anchored: true });
      }
    }
  } else {
    // guarantee boundary walls (rectangular plan)
    const hasBoundary = (horiz: boolean, fixed: number) =>
      walls.some((w) => w.horiz === horiz && Math.abs(w.fixed - fixed) < 13 && w.a1 - w.a0 > (horiz ? bx1 - bx0 : by1 - by0) * 0.6);
    if (!hasBoundary(true, by0)) walls.push({ horiz: true, fixed: by0, a0: bx0, a1: bx1, thick: 1, conf: 1, anchored: true });
    if (!hasBoundary(true, by1)) walls.push({ horiz: true, fixed: by1, a0: bx0, a1: bx1, thick: 1, conf: 1, anchored: true });
    if (!hasBoundary(false, bx0)) walls.push({ horiz: false, fixed: bx0, a0: by0, a1: by1, thick: 1, conf: 1, anchored: true });
    if (!hasBoundary(false, bx1)) walls.push({ horiz: false, fixed: bx1, a0: by0, a1: by1, thick: 1, conf: 1, anchored: true });
  }
  // merge collinear overlapping (one shared wall, never double)
  const merged: WallN[] = [];
  for (const w of walls.sort((p, q) => Number(p.horiz) - Number(q.horiz) || p.fixed - q.fixed || p.a0 - q.a0)) {
    const last = merged[merged.length - 1];
    if (last && last.horiz === w.horiz && Math.abs(last.fixed - w.fixed) < 2 && w.a0 <= last.a1 + 7) {
      last.a1 = Math.max(last.a1, w.a1);
      last.thick = Math.max(last.thick, w.thick);
      last.conf = Math.max(last.conf, w.conf);
      last.anchored = last.anchored || w.anchored;
    } else merged.push({ ...w });
  }
  walls = merged.filter((w) => w.a1 - w.a0 >= 12);
  // Thick walls are sometimes read as two parallel face lines: drop a
  // long segment running just inside the boundary (double wall), the
  // boundary wall itself stays.
  walls = walls.filter((w) => {
    const lo = w.horiz ? by0 : bx0, hi = w.horiz ? by1 : bx1;
    const along = w.horiz ? bx1 - bx0 : by1 - by0;
    const nearEdge = Math.min(Math.abs(w.fixed - lo), Math.abs(w.fixed - hi));
    const onEdge = nearEdge < 3;
    return onEdge || nearEdge > 22 || w.a1 - w.a0 < along * 0.45;
  });
  if (dimMoves > 0) {
    warnings.push(`${dimMoves} wall line(s) were moved up to ${Math.round(dimMoveMaxMm)}mm to match the printed dimension strings — check the overlay.`);
  }

  /* scale solve from dimension anchors: median ratio, >4% outliers out.
     An anchor spanning the whole boundary sets that axis exactly. */
  const solveAxis = (axis: "x" | "y", bSpan: number): { scale: number | null; used: number; rejected: number; exact: boolean } => {
    const ratios: { r: number; span: number }[] = [];
    let exact: number | null = null;
    for (const [text, ax, from, to] of a.dims) {
      if (ax !== axis) continue;
      const span = Math.abs(to - from);
      const value = parseDimMm(text, a.u);
      if (!value || span < 22) continue;
      const r = value / span;
      const overallMm = r * bSpan;
      if (overallMm < 2800 || overallMm > 65000) continue;
      if (span > bSpan * 0.9) exact = value / bSpan;
      ratios.push({ r, span });
    }
    if (exact) return { scale: exact, used: ratios.length, rejected: 0, exact: true };
    if (!ratios.length) return { scale: null, used: 0, rejected: 0, exact: false };
    const med = median(ratios.map((x) => x.r));
    const keep = ratios.filter((x) => Math.abs(x.r - med) / med <= 0.04);
    const use = keep.length ? keep : ratios;
    const scale = use.reduce((s, x) => s + x.r * x.span, 0) / use.reduce((s, x) => s + x.span, 0);
    return { scale, used: use.length, rejected: ratios.length - use.length, exact: false };
  };
  const sx = solveAxis("x", bx1 - bx0);
  const sy = solveAxis("y", by1 - by0);
  // A dimension chain that sums across the building beats span ratios.
  if (chainOverallX.length) { sx.scale = median(chainOverallX) / (bx1 - bx0); sx.exact = true; sx.used += chainOverallX.length; }
  if (chainOverallY.length) { sy.scale = median(chainOverallY) / (by1 - by0); sy.exact = true; sy.used += chainOverallY.length; }
  let scaleX = sx.scale, scaleY = sy.scale;
  let scaleSource = "";
  if (scaleX && scaleY) {
    if (Math.abs(scaleX - scaleY) / Math.max(scaleX, scaleY) > 0.06 && !sx.exact && !sy.exact) {
      const s = (scaleX * sx.used + scaleY * sy.used) / (sx.used + sy.used);
      scaleX = s; scaleY = s;
    }
    scaleSource = `printed dimensions (${sx.used + sy.used} anchors)`;
  } else if (scaleX || scaleY) {
    scaleX = scaleX ?? scaleY; scaleY = scaleY ?? scaleX;
    scaleSource = `printed dimensions (${sx.used + sy.used} anchors, one axis)`;
  } else {
    const doorWidths = a.o.filter((o) => o[0] === "d" && o[3] > 8).map((o) => o[3]);
    if (doorWidths.length) {
      scaleX = scaleY = 900 / median(doorWidths);
      scaleSource = "assumed from door width — confirm one size";
      warnings.push("No printed dimensions could be used, so sizes are approximate (scaled from door width). Check overall width/depth.");
    } else {
      scaleX = scaleY = 10000 / (bx1 - bx0);
      scaleSource = "assumed — confirm overall size";
      warnings.push("No printed dimensions found — overall size is assumed. Set the correct overall width/depth before generating.");
    }
  }
  if (sx.rejected + sy.rejected > 0) {
    warnings.push(`${sx.rejected + sy.rejected} printed dimension(s) disagreed with the rest and were ignored for scaling — check sizes.`);
  }
  /* Plot/dotted border outside the building walls: a long wall inset
     just inside a boundary side, with no room label in the strip, is
     the real outer wall. Move that boundary side onto it (overall
     size then measures the building, and the strip stops being
     swallowed by the nearest room). */
  {
    const seedPts = [...a.r.map((r) => [r[1], r[2]] as const), ...a.st.map((r) => [r[0], r[1]] as const)];
    const shrinkSide = (horiz: boolean, atLo: boolean) => {
      const edge = horiz ? (atLo ? by0 : by1) : (atLo ? bx0 : bx1);
      const span = horiz ? by1 - by0 : bx1 - bx0;
      const cross = horiz ? bx1 - bx0 : by1 - by0;
      let best: WallN | null = null;
      for (const w of walls) {
        if (w.horiz !== horiz) continue;
        const inset = atLo ? w.fixed - edge : edge - w.fixed;
        if (inset < span * 0.015 || inset > span * 0.1) continue;
        if (w.a1 - w.a0 < cross * 0.55) continue;
        if (!best || Math.abs(w.fixed - edge) < Math.abs(best.fixed - edge)) best = w;
      }
      if (!best) return;
      const stripHasSeed = seedPts.some(([sx, sy]) => {
        const v = horiz ? sy : sx;
        return atLo ? v > edge && v < best!.fixed : v < edge && v > best!.fixed;
      });
      if (stripHasSeed) return;
      // drop the fake boundary wall on the old edge, move the side
      walls = walls.filter((w) => !(w.horiz === horiz && Math.abs(w.fixed - edge) < 3));
      if (horiz) { if (atLo) by0 = best.fixed; else by1 = best.fixed; }
      else { if (atLo) bx0 = best.fixed; else bx1 = best.fixed; }
      warnings.push("The outline included a plot border outside the building walls — it was moved onto the outer walls. Check overall size.");
    };
    shrinkSide(true, true); shrinkSide(true, false);
    shrinkSide(false, true); shrinkSide(false, false);
  }
  const toFtX = (nx: number) => ((nx - bx0) * scaleX!) / MM_FT;
  const toFtY = (ny: number) => ((ny - by0) * scaleY!) / MM_FT;
  const lenFtX = (n: number) => (n * scaleX!) / MM_FT;
  const lenFtY = (n: number) => (n * scaleY!) / MM_FT;

  /* openings: dedupe, snap to nearest wall, plausible widths */
  interface OpN { type: "door" | "window" | "open"; cx: number; cy: number; widthMm: number; horiz: boolean; conf: number; wall: WallN | null; dist: number; note: string; hinge: string; swing: string }
  const ops: OpN[] = [];
  const opPriority = { door: 3, open: 2, window: 1 } as const;
  for (const [t, cx, cy, widthNorm, conf] of a.o) {
    const type = t === "d" ? "door" : t === "w" ? "window" : t === "o" ? "open" : null;
    if (!type) continue;
    // dedupe tight (15 units): nearby distinct openings (ventilator next
    // to a window) must survive; a door beats a window at the same spot
    const dupIdx = ops.findIndex((o) => Math.hypot(o.cx - cx, o.cy - cy) < 15);
    if (dupIdx >= 0) {
      if (opPriority[type] <= opPriority[ops[dupIdx]!.type]) continue;
      ops.splice(dupIdx, 1);
    }
    let best: WallN | null = null, bestDist = Infinity, bestAlong = 0;
    for (const w of walls) {
      const along = clamp(w.horiz ? cx : cy, w.a0, w.a1);
      const d = w.horiz ? Math.hypot(cy - w.fixed, cx - along) : Math.hypot(cx - w.fixed, cy - along);
      if (d < bestDist) { bestDist = d; best = w; bestAlong = along; }
    }
    const horiz = best ? best.horiz : true;
    let widthMm = widthNorm * (horiz ? scaleX! : scaleY!);
    const limits: Record<string, [number, number]> = { door: [600, 1500], window: [400, 3600], open: [600, 6500] };
    const [lo, hi] = limits[type]!;
    if (widthMm < lo || widthMm > hi) widthMm = clamp(widthMm || (type === "door" ? 900 : 1200), lo, hi);
    widthMm = Math.round(widthMm / 25) * 25;
    let snappedCx = best && bestDist <= 45 ? (best.horiz ? bestAlong : best.fixed) : cx;
    let snappedCy = best && bestDist <= 45 ? (best.horiz ? best.fixed : bestAlong) : cy;
    // Printed dimension segment on this exterior wall = exact centre +
    // width (strings dimension the openings themselves).
    if (best && bestDist <= 45) {
      const side = best.horiz
        ? (Math.abs(best.fixed - by0) < 20 ? 0 : Math.abs(best.fixed - by1) < 20 ? 1 : -1)
        : (Math.abs(best.fixed - bx0) < 20 ? 2 : Math.abs(best.fixed - bx1) < 20 ? 3 : -1);
      if (side >= 0) {
        const along = best.horiz ? snappedCx : snappedCy;
        let bestSeg: DimOpening | null = null, bestSegD = 17;
        for (const d of dimOpenings) {
          if (d.side !== side) continue;
          const ratio = d.widthMm / Math.max(1, widthMm);
          if (ratio < 0.55 || ratio > 1.8) continue;
          const dd = Math.abs(d.centre - along);
          if (dd < bestSegD) { bestSegD = dd; bestSeg = d; }
        }
        if (bestSeg) {
          if (best.horiz) snappedCx = bestSeg.centre; else snappedCy = bestSeg.centre;
          widthMm = bestSeg.widthMm;
        }
      }
    }
    ops.push({ type, cx: snappedCx, cy: snappedCy, widthMm, horiz, conf, wall: bestDist <= 45 ? best : null, dist: bestDist, note: "", hinge: "", swing: "" });
  }

  // An "open" reading on top of a door swing is the same doorway;
  // keeping it would merge two rooms into one face.
  for (let i = ops.length - 1; i >= 0; i--) {
    const o = ops[i]!;
    if (o.type !== "open") continue;
    const nearDoor = ops.some((d) => d.type === "door"
      && Math.hypot((d.cx - o.cx) * scaleX!, (d.cy - o.cy) * scaleY!) < 1400);
    if (nearDoor) ops.splice(i, 1);
  }

  /* door hinge/swing from the detail call: match by doorway centre.
     A door whose arc was not read stays hinge-less and is amber-flagged
     downstream — never silently given a guessed swing. */
  for (const [dcx, dcy, hinge, swing, dconf] of a.dr ?? []) {
    let best: OpN | null = null, bestD = 68;
    for (const o of ops) {
      if (o.type !== "door" || o.hinge) continue;
      const d = Math.hypot(o.cx - dcx, o.cy - dcy);
      if (d < bestD) { bestD = d; best = o; }
    }
    if (best && hinge && swing) {
      // hinge must be an end of the opening, swing perpendicular to wall
      const ends = best.horiz ? "EW" : "NS";
      const perps = best.horiz ? "NS" : "EW";
      if (ends.includes(hinge) && perps.includes(swing)) {
        best.hinge = hinge; best.swing = swing;
        if (dconf <= 0) best.note = [best.note, "door swing uncertain — check"].filter(Boolean).join("; ");
      }
    }
  }

  /* seeds: labelled rooms + unlabelled spaces + stairs */
  const KIND: Record<string, Plan["rooms"][number]["kind"]> = {
    bed: "bedroom", liv: "living", din: "dining", kit: "kitchen", toi: "toilet", bath: "bath",
    park: "parking", stair: "stairs", pass: "passage", bal: "balcony", pooja: "pooja", store: "store", other: "other",
  };
  interface Seed { name: string; kind: Plan["rooms"][number]["kind"]; sx: number; sy: number; printed: [number, number] | null; isVoid: boolean; conf: number; labelled: boolean; openPlanWith: string }
  const seeds: Seed[] = [];
  for (const [name, seedX, seedY, printed, kind, isVoid, conf] of a.r) {
    if (seedX < bx0 - 30 || seedX > bx1 + 30 || seedY < by0 - 30 || seedY > by1 + 30) continue;
    const labelled = name.trim().length > 0;
    seeds.push({
      name: labelled ? name.trim() : "Unlabelled space",
      kind: KIND[kind] ?? "other",
      sx: clamp(seedX, bx0 + 2, bx1 - 2), sy: clamp(seedY, by0 + 2, by1 - 2),
      printed: parsePrintedSize(printed, a.u),
      isVoid: isVoid > 0, conf, labelled, openPlanWith: "",
    });
  }
  const stairSeeds: [number, number, number][] = [...a.st];
  for (const [, x1, y1, x2, y2, , , , conf] of a.std ?? []) {
    stairSeeds.push([(x1 + x2) / 2, (y1 + y2) / 2, conf]);
  }
  for (const [seedX, seedY, conf] of stairSeeds) {
    if (seeds.some((s) => s.kind === "stairs" && Math.hypot(s.sx - seedX, s.sy - seedY) < 70)) continue;
    seeds.push({ name: "Stairs", kind: "stairs", sx: clamp(seedX, bx0 + 2, bx1 - 2), sy: clamp(seedY, by0 + 2, by1 - 2), printed: null, isVoid: false, conf, labelled: false, openPlanWith: "" });
  }

  /* Room faces are derived from the wall graph; derivation is a pure
     function of walls+openings so printed-size adjustment can re-derive
     after moving an unanchored grid line and keep only improvements. */
  const deriveRooms = () => {
  /* room faces: grid cells between wall lines, flood fill; a wall blocks
     movement, an open gap lets it through, doors/windows still separate */
  const xsSet = new Set<number>([bx0, bx1, ...walls.filter((w) => !w.horiz).map((w) => w.fixed)]);
  const ysSet = new Set<number>([by0, by1, ...walls.filter((w) => w.horiz).map((w) => w.fixed)]);
  const subdivide = (vals: Set<number>, lo: number, hi: number): number[] => {
    const base = [...vals].filter((v) => v >= lo - 1 && v <= hi + 1).sort((p, q) => p - q);
    const out: number[] = [];
    for (let i = 0; i < base.length - 1; i++) {
      const a0 = base[i]!, a1 = base[i + 1]!;
      out.push(a0);
      const parts = Math.max(1, Math.round((a1 - a0) / 34));
      for (let k = 1; k < parts; k++) out.push(a0 + ((a1 - a0) * k) / parts);
    }
    out.push(base[base.length - 1] ?? hi);
    return out;
  };
  const xs = subdivide(xsSet, bx0, bx1);
  const ys = subdivide(ysSet, by0, by1);
  const nx = xs.length - 1, ny = ys.length - 1;
  const cellId = (i: number, j: number) => j * nx + i;
  const wallBlocks = (horizWall: boolean, fixed: number, midAlong: number): boolean => {
    for (const w of walls) {
      if (w.horiz !== horizWall || Math.abs(w.fixed - fixed) > 2.5) continue;
      if (midAlong < w.a0 - 2 || midAlong > w.a1 + 2) continue;
      // an open passage through this wall lets the face continue
      const openHere = ops.some((o) => o.type === "open" && o.horiz === horizWall &&
        Math.abs((horizWall ? o.cy : o.cx) - fixed) < 14 &&
        Math.abs((horizWall ? o.cx : o.cy) - midAlong) * (horizWall ? scaleX! : scaleY!) < o.widthMm / 2);
      return !openHere;
    }
    return false;
  };
  const comp = new Int32Array(nx * ny).fill(-1);
  let compCount = 0;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (comp[cellId(i, j)] !== -1) continue;
    const id = compCount++;
    const stack: [number, number][] = [[i, j]];
    comp[cellId(i, j)] = id;
    while (stack.length) {
      const [ci, cj] = stack.pop()!;
      const cxMid = (xs[ci]! + xs[ci + 1]!) / 2, cyMid = (ys[cj]! + ys[cj + 1]!) / 2;
      const tryGo = (ni: number, nj: number, blocked: boolean) => {
        if (ni < 0 || nj < 0 || ni >= nx || nj >= ny || blocked) return;
        if (comp[cellId(ni, nj)] !== -1) return;
        comp[cellId(ni, nj)] = id; stack.push([ni, nj]);
      };
      tryGo(ci - 1, cj, wallBlocks(false, xs[ci]!, cyMid));
      tryGo(ci + 1, cj, wallBlocks(false, xs[ci + 1]!, cyMid));
      tryGo(ci, cj - 1, wallBlocks(true, ys[cj]!, cxMid));
      tryGo(ci, cj + 1, wallBlocks(true, ys[cj + 1]!, cxMid));
    }
  }
  const cellOf = (px: number, py: number): number => {
    const i = clamp(xs.findIndex((v, k) => k < nx && px >= v && px <= xs[k + 1]!), 0, nx - 1);
    const j = clamp(ys.findIndex((v, k) => k < ny && py >= v && py <= ys[k + 1]!), 0, ny - 1);
    return cellId(i < 0 ? 0 : i, j < 0 ? 0 : j);
  };

  /* assign cells: each component split among its seeds by path distance
     (open-plan dining/kitchen/living share one face but stay separate
     spaces); a component with no seed becomes an amber unlabelled space */
  const owner = new Int32Array(nx * ny).fill(-1); // seed index, or -2 = unlabelled comp
  const compSeeds = new Map<number, number[]>();
  seeds.forEach((s, idx) => {
    const c = comp[cellOf(s.sx, s.sy)]!;
    const list = compSeeds.get(c) ?? [];
    list.push(idx); compSeeds.set(c, list);
  });
  const unlabelledComps: number[] = [];
  for (let c = 0; c < compCount; c++) if (!compSeeds.has(c)) unlabelledComps.push(c);
  // Several labelled spaces in one open face (living/dining/kitchen):
  // the boundary between them is estimated, never silent.
  for (const s of seeds) s.openPlanWith = "";
  for (const [, idxs] of compSeeds) {
    if (idxs.length < 2) continue;
    for (const i of idxs) {
      seeds[i]!.openPlanWith = idxs.filter((j) => j !== i).map((j) => seeds[j]!.name).join(", ");
    }
  }
  // multi-source Dijkstra over cells of each component
  const dist = new Float64Array(nx * ny).fill(Infinity);
  const queue: [number, number][] = []; // [dist, cell]
  seeds.forEach((s, idx) => {
    const cell = cellOf(s.sx, s.sy);
    if (dist[cell]! > 0) { dist[cell] = 0; owner[cell] = idx; queue.push([0, cell]); }
  });
  queue.sort((p, q) => p[0] - q[0]);
  while (queue.length) {
    const [d, cell] = queue.shift()!;
    if (d > dist[cell]!) continue;
    const ci = cell % nx, cj = Math.floor(cell / nx);
    const cxMid = (xs[ci]! + xs[ci + 1]!) / 2, cyMid = (ys[cj]! + ys[cj + 1]!) / 2;
    const go = (ni: number, nj: number, blocked: boolean, step: number) => {
      if (ni < 0 || nj < 0 || ni >= nx || nj >= ny || blocked) return;
      const ncell = cellId(ni, nj);
      if (comp[ncell] !== comp[cell]) return;
      const nd = d + step;
      // Stair zone is compact; without a cap its seed swallows the hall.
      const ownerSeed = seeds[owner[cell]!];
      if (ownerSeed?.kind === "stairs") {
        if (nd > 1900) return;
        const tcx = (xs[ni]! + xs[ni + 1]!) / 2, tcy = (ys[nj]! + ys[nj + 1]!) / 2;
        if (Math.abs(tcx - ownerSeed.sx) * scaleX! > 1500 || Math.abs(tcy - ownerSeed.sy) * scaleY! > 1500) return;
      }
      if (nd < dist[ncell]!) {
        dist[ncell] = nd; owner[ncell] = owner[cell]!;
        // insertion into small sorted queue
        let lo = 0, hi = queue.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (queue[mid]![0] < nd) lo = mid + 1; else hi = mid; }
        queue.splice(lo, 0, [nd, ncell]);
      }
    };
    go(ci - 1, cj, wallBlocks(false, xs[ci]!, cyMid), (xs[ci + 1]! - xs[ci]!) * scaleX!);
    go(ci + 1, cj, wallBlocks(false, xs[ci + 1]!, cyMid), (xs[ci + 1]! - xs[ci]!) * scaleX!);
    go(ci, cj - 1, wallBlocks(true, ys[cj]!, cxMid), (ys[cj + 1]! - ys[cj]!) * scaleY!);
    go(ci, cj + 1, wallBlocks(true, ys[cj + 1]!, cxMid), (ys[cj + 1]! - ys[cj]!) * scaleY!);
  }
  for (let cell = 0; cell < nx * ny; cell++) {
    if (owner[cell] === -1) owner[cell] = -2 - comp[cell]!;
  }
  if (boundaryN && !boundaryIsRect) {
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const cxMid = (xs[i]! + xs[i + 1]!) / 2, cyMid = (ys[j]! + ys[j + 1]!) / 2;
      if (!pointInPolyN(cxMid, cyMid, boundaryN)) owner[cellId(i, j)] = -3; // outside the plan outline
    }
  }

  /* build room records from owned cells */
  const rooms: Plan["rooms"] = [];
  interface RoomEntry { room: Plan["rooms"][number]; seed: Seed | null; x0n: number; x1n: number; y0n: number; y1n: number }
  const entries: RoomEntry[] = [];
  const buildRoom = (seed: Seed | null, ownerKey: number) => {
    let cells: { i: number; j: number }[] = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      if (owner[cellId(i, j)] === ownerKey) cells.push({ i, j });
    }
    // Wall-thickness strips along the boundary are not room area.
    const core = cells.filter((c) => {
      const wMm = (xs[c.i + 1]! - xs[c.i]!) * scaleX!;
      const dMm = (ys[c.j + 1]! - ys[c.j]!) * scaleY!;
      const onBoundary = c.i === 0 || c.j === 0 || c.i === nx - 1 || c.j === ny - 1;
      return !(onBoundary && Math.min(wMm, dMm) < 360);
    });
    if (core.length) cells = core;
    if (!cells.length) return;
    const minI = Math.min(...cells.map((c) => c.i)), maxI = Math.max(...cells.map((c) => c.i));
    const minJ = Math.min(...cells.map((c) => c.j)), maxJ = Math.max(...cells.map((c) => c.j));
    const areaMm2 = cells.reduce((s, c) => s + (xs[c.i + 1]! - xs[c.i]!) * scaleX! * (ys[c.j + 1]! - ys[c.j]!) * scaleY!, 0);
    const bboxWmm0 = (xs[maxI + 1]! - xs[minI]!) * scaleX!;
    const bboxDmm0 = (ys[maxJ + 1]! - ys[minJ]!) * scaleY!;
    if (!seed && areaMm2 < 900_000) return; // tiny shaft/duct sliver, not a space
    if (!seed && Math.min(bboxWmm0, bboxDmm0) < 650) return; // wall/chimney strip, not a space
    // merge cells into row-run rectangles (feet)
    const rects: Plan["rooms"][number]["cells"] = [];
    for (let j = minJ; j <= maxJ; j++) {
      let runStart = -1;
      for (let i = minI; i <= maxI + 1; i++) {
        const owned = i <= maxI && owner[cellId(i, j)] === ownerKey;
        if (owned && runStart < 0) runStart = i;
        if (!owned && runStart >= 0) {
          rects.push({ x: toFtX(xs[runStart]!), z: toFtY(ys[j]!), w: lenFtX(xs[i]! - xs[runStart]!), d: lenFtY(ys[j + 1]! - ys[j]!) });
          runStart = -1;
        }
      }
    }
    const bboxWmm = (xs[maxI + 1]! - xs[minI]!) * scaleX!;
    const bboxDmm = (ys[maxJ + 1]! - ys[minJ]!) * scaleY!;
    // Clear size: room bbox runs outer-face to partition-centreline, so
    // subtract the FULL external wall on a boundary edge, half the
    // partition on an internal wall edge, nothing on an open-plan edge
    // with no wall. (v5 subtracted half the external wall: +150mm bias.)
    const edgeSubtract = (horizWall: boolean, coord: number, a0: number, a1: number): number => {
      const edgeLo = horizWall ? by0 : bx0, edgeHi = horizWall ? by1 : bx1;
      if (Math.abs(coord - edgeLo) < 4 || Math.abs(coord - edgeHi) < 4) return extT;
      let cover = 0;
      for (const w of walls) {
        if (w.horiz !== horizWall || Math.abs(w.fixed - coord) > 2.5) continue;
        cover += Math.max(0, Math.min(a1, w.a1) - Math.max(a0, w.a0));
      }
      return cover >= (a1 - a0) * 0.45 ? intT / 2 : 0;
    };
    const clearWmm = Math.max(300, bboxWmm
      - edgeSubtract(false, xs[minI]!, ys[minJ]!, ys[maxJ + 1]!)
      - edgeSubtract(false, xs[maxI + 1]!, ys[minJ]!, ys[maxJ + 1]!));
    const clearDmm = Math.max(300, bboxDmm
      - edgeSubtract(true, ys[minJ]!, xs[minI]!, xs[maxI + 1]!)
      - edgeSubtract(true, ys[maxJ + 1]!, xs[minI]!, xs[maxI + 1]!));
    const notes: string[] = [];
    let confidence = seed ? [0.45, 0.82, 0.95][clamp(Math.round(seed.conf), 0, 2)]! : 0.4;
    let labelW: number | null = null, labelD: number | null = null;
    if (seed?.printed) {
      // printed orientation: match larger-to-larger if that fits better
      const [pw, pd] = seed.printed;
      const direct = Math.abs(pw - clearWmm) + Math.abs(pd - clearDmm);
      const swapped = Math.abs(pd - clearWmm) + Math.abs(pw - clearDmm);
      const [lw, ld] = direct <= swapped ? [pw, pd] : [pd, pw];
      labelW = lw / MM_FT; labelD = ld / MM_FT;
      if (swapped < direct - 120) {
        notes.push(`printed size axis order is depth×width on plan (${Math.round(pw)}×${Math.round(pd)}mm) — shown as width×depth`);
      }
      const errW = Math.abs(lw - clearWmm), errD = Math.abs(ld - clearDmm);
      if (errW > 60 || errD > 60) {
        confidence = Math.min(confidence, 0.55);
        notes.push(`printed ${Math.round(lw)}×${Math.round(ld)}mm vs measured ${Math.round(clearWmm)}×${Math.round(clearDmm)}mm — check`);
      }
    }
    if (seed && !seed.labelled && seed.kind !== "stairs") {
      confidence = Math.min(confidence, 0.5);
      notes.push(seed.isVoid ? "X-crossed / void space — not a normal room, check" : "no label printed on plan — name it / check");
    }
    if (!seed) { notes.push("enclosed space with no label read — check"); }
    if (seed?.openPlanWith) {
      confidence = Math.min(confidence, 0.62);
      notes.push(`open-plan boundary with ${seed.openPlanWith} is estimated — check sizes`);
    }
    const name = seed?.isVoid && !seed.labelled ? "Void / X space" : seed && !seed.labelled && seed.kind === "stairs" ? "Stairs" : seed && !seed.labelled && seed.kind === "passage" ? "Passage" : seed?.name ?? "Unlabelled space";
    const room: Plan["rooms"][number] = {
      name,
      kind: seed?.isVoid ? "other" : seed?.kind ?? "other",
      xFt: toFtX(xs[minI]!), yFt: toFtY(ys[minJ]!),
      widthFt: bboxWmm / MM_FT, depthFt: bboxDmm / MM_FT,
      clearWidthFt: clearWmm / MM_FT, clearDepthFt: clearDmm / MM_FT,
      labelWidthFt: labelW, labelDepthFt: labelD,
      confidence, notes: notes.join("; "),
      cells: rects, isVoid: seed?.isVoid ?? false,
      polygon: rectUnionPolygon(rects),
      labelXFt: seed ? toFtX(seed.sx) : toFtX((xs[minI]! + xs[maxI + 1]!) / 2),
      labelZFt: seed ? toFtY(seed.sy) : toFtY((ys[minJ]! + ys[maxJ + 1]!) / 2),
    };
    rooms.push(room);
    entries.push({ room, seed, x0n: xs[minI]!, x1n: xs[maxI + 1]!, y0n: ys[minJ]!, y1n: ys[maxJ + 1]! });
  };
  seeds.forEach((s, idx) => buildRoom(s, idx));
  for (const c of unlabelledComps) buildRoom(null, -2 - c);
  return { rooms, entries };

  };
  let derived = deriveRooms();

  /* If printed room sizes consistently disagree with measured sizes on
     an axis, the boundary box probably did not span the printed
     overall size (plot vs building). Rescale that axis from the
     printed sizes and re-derive; overall size changes accordingly. */
  {
    const ratiosX: number[] = [], ratiosY: number[] = [];
    for (const e of derived.entries) {
      const r = e.room;
      if (r.labelWidthFt === null || r.labelDepthFt === null) continue;
      const rx = r.labelWidthFt / r.clearWidthFt;
      const ry = r.labelDepthFt / r.clearDepthFt;
      if (rx > 0.72 && rx < 1.38) ratiosX.push(rx);
      if (ry > 0.72 && ry < 1.38) ratiosY.push(ry);
    }
    const consistent = (xs: number[]) => {
      if (xs.length < 4) return null;
      const sorted = [...xs].sort((p, q) => p - q);
      const med = median(sorted);
      const spread = sorted[Math.floor(sorted.length * 0.75)]! - sorted[Math.floor(sorted.length * 0.25)]!;
      return Math.abs(med - 1) > 0.06 && spread < 0.14 ? clamp(med, 0.8, 1.25) : null;
    };
    const corrX = consistent(ratiosX), corrY = consistent(ratiosY);
    if (corrX !== null || corrY !== null) {
      if (corrX !== null) scaleX = scaleX! * corrX;
      if (corrY !== null) scaleY = scaleY! * corrY;
      for (const o of ops) o.widthMm *= o.horiz ? (corrX ?? 1) : (corrY ?? 1);
      derived = deriveRooms();
      warnings.push("Scale was corrected from printed room sizes (the outline did not span the printed overall size) — check overall width/depth.");
    }
  }

  /* Printed room sizes pull unanchored partition lines into place
     (printed > CV > model). Dimension-anchored and boundary lines
     never move; a shift is kept only if total printed-size error
     across all rooms measurably drops. Large errors (merged rooms)
     are left amber, not forced. */
  const printedError = (entries: { room: Plan["rooms"][number] }[]): number => {
    let total = 0;
    for (const e of entries) {
      const r = e.room;
      if (r.labelWidthFt !== null && r.labelDepthFt !== null) {
        total += Math.abs(r.labelWidthFt - r.clearWidthFt) * MM_FT
          + Math.abs(r.labelDepthFt - r.clearDepthFt) * MM_FT;
      }
      if (r.clearWidthFt * MM_FT < 450 || r.clearDepthFt * MM_FT < 450) total += 2000;
    }
    return total;
  };
  const shiftGridLine = (horiz: boolean, from: number, to: number) => {
    for (const w of walls) {
      if (w.horiz === horiz && Math.abs(w.fixed - from) < 2.5) w.fixed = to;
      if (w.horiz !== horiz) {
        if (Math.abs(w.a0 - from) < 2.5) w.a0 = to;
        if (Math.abs(w.a1 - from) < 2.5) w.a1 = to;
      }
    }
    for (const o of ops) {
      if (o.horiz === horiz && Math.abs((horiz ? o.cy : o.cx) - from) < 14) {
        if (horiz) o.cy = to; else o.cx = to;
      }
    }
  };
  let printedAdjustments = 0;
  for (let iter = 0; iter < 2; iter++) {
    const baseErr = printedError(derived.entries);
    if (baseErr < 80) break;
    interface Cand { horiz: boolean; from: number; to: number; err: number }
    const cands: Cand[] = [];
    for (const e of derived.entries) {
      const r = e.room;
      if (!e.seed?.printed || r.labelWidthFt === null || r.labelDepthFt === null) continue;
      const errW = (r.labelWidthFt - r.clearWidthFt) * MM_FT;
      const errD = (r.labelDepthFt - r.clearDepthFt) * MM_FT;
      const tryEdge = (horiz: boolean, line: number, deltaMm: number, scale: number) => {
        if (Math.abs(deltaMm) < 70 || Math.abs(deltaMm) > 450) return;
        const lo = horiz ? by0 : bx0, hi = horiz ? by1 : bx1;
        if (Math.abs(line - lo) < 4 || Math.abs(line - hi) < 4) return;
        if (dimAnchored.has(`${horiz ? "h" : "v"}:${Math.round(line)}`)) return;
        cands.push({ horiz, from: line, to: line + deltaMm / scale, err: Math.abs(deltaMm) });
      };
      tryEdge(false, e.x1n, errW, scaleX!);
      tryEdge(false, e.x0n, -errW, scaleX!);
      tryEdge(true, e.y1n, errD, scaleY!);
      tryEdge(true, e.y0n, -errD, scaleY!);
    }
    cands.sort((p, q) => q.err - p.err);
    let best: { cand: Cand; result: ReturnType<typeof deriveRooms>; err: number } | null = null;
    const seen = new Set<string>();
    let evaluated = 0;
    for (const cand of cands) {
      const key = `${cand.horiz}:${Math.round(cand.from)}:${Math.round(cand.to)}`;
      if (seen.has(key) || evaluated >= 6) continue;
      seen.add(key); evaluated++;
      const wallSnap = walls.map((w) => ({ ...w }));
      const opSnap = ops.map((o) => ({ cx: o.cx, cy: o.cy }));
      shiftGridLine(cand.horiz, cand.from, cand.to);
      const result = deriveRooms();
      const err = printedError(result.entries);
      walls.forEach((w, i) => Object.assign(w, wallSnap[i]));
      ops.forEach((o, i) => { o.cx = opSnap[i]!.cx; o.cy = opSnap[i]!.cy; });
      if (!best || err < best.err) best = { cand, result, err };
    }
    if (!best || best.err > baseErr - 50) break;
    shiftGridLine(best.cand.horiz, best.cand.from, best.cand.to);
    derived = best.result;
    printedAdjustments++;
  }
  if (printedAdjustments > 0) {
    warnings.push(`${printedAdjustments} wall line(s) were adjusted to match printed room sizes — check the overlay.`);
  }
  const rooms = derived.rooms;

  /* Entrance rule: a wide exterior opening into hall/circulation with
     no bedroom/bath behind it is the main entrance, not a window.
     Amber-flagged so the designer confirms. */
  for (const o of ops) {
    if (o.type === "door") continue;
    const onNorth = o.horiz && Math.abs(o.cy - by0) < 20;
    const onSouth = o.horiz && Math.abs(o.cy - by1) < 20;
    const onWest = !o.horiz && Math.abs(o.cx - bx0) < 20;
    const onEast = !o.horiz && Math.abs(o.cx - bx1) < 20;
    if (!onNorth && !onSouth && !onWest && !onEast) continue;
    if (o.type === "window" && o.widthMm < 1350) continue;
    const inX = o.cx + (onWest ? 700 / scaleX! : onEast ? -700 / scaleX! : 0);
    const inY = o.cy + (onNorth ? 700 / scaleY! : onSouth ? -700 / scaleY! : 0);
    const inXF = toFtX(inX), inYF = toFtY(inY);
    const behind = derived.entries.find((e) => e.room.cells.some((c) =>
      inXF >= c.x - 0.2 && inXF <= c.x + c.w + 0.2 && inYF >= c.z - 0.2 && inYF <= c.z + c.d + 0.2));
    if (!behind) continue;
    if (behind.room.isVoid) {
      if (o.type === "open") {
        o.type = "window";
        o.conf = 0;
        o.note = "wide exterior glazing (read as open gap) — set as window, check";
      }
      continue;
    }
    const kind = behind.room.kind;
    const circulation = kind === "other" || kind === "passage" || (o.type === "window" && kind === "living");
    if (!circulation || (o.type === "open" && o.widthMm > 2200)) {
      if (o.type === "open" && kind !== "parking") {
        o.type = "window";
        o.conf = 0;
        o.note = "wide exterior glazing (read as open gap) — set as window, check";
      }
      continue;
    }
    o.type = "door";
    o.conf = 0;
    o.note = "entrance opening (read as " + (o.widthMm >= 1350 ? "wide glazing/window" : "open gap") + ") — set as entrance door, check";
  }

  /* door widths by what they serve: entrance wider, toilet narrower.
     Only implausible reads are corrected, and always with a note. */
  for (const o of ops) {
    if (o.type !== "door") continue;
    const xF = toFtX(o.cx), yF = toFtY(o.cy);
    const near = derived.entries.filter((e) => e.room.cells.some((c) =>
      xF >= c.x - 1.3 && xF <= c.x + c.w + 1.3 && yF >= c.z - 1.3 && yF <= c.z + c.d + 1.3));
    const exterior = o.horiz
      ? Math.abs(o.cy - by0) < 20 || Math.abs(o.cy - by1) < 20
      : Math.abs(o.cx - bx0) < 20 || Math.abs(o.cx - bx1) < 20;
    if (exterior && o.widthMm > 1400) {
      o.note = [o.note, "wide entrance opening — check (double door?)"].filter(Boolean).join("; ");
      o.conf = Math.min(o.conf, 1);
    }
    if (exterior && o.widthMm < 950) {
      o.widthMm = 1000;
      o.note = [o.note, "entrance width set to 1000mm — check"].filter(Boolean).join("; ");
      o.conf = Math.min(o.conf, 1);
    } else if (!exterior && near.some((e) => e.room.kind === "toilet" || e.room.kind === "bath") && o.widthMm > 880) {
      o.widthMm = 800;
      o.note = [o.note, "toilet door width set to 800mm — check"].filter(Boolean).join("; ");
      o.conf = Math.min(o.conf, 1);
    }
    if (!o.hinge) {
      o.note = [o.note, "hinge/swing not read — check door direction"].filter(Boolean).join("; ");
    }
  }

  /* validation: doors per labelled room, exterior walls, tiling */
  const openings: Plan["openings"] = ops.map((o) => ({
    type: o.type, xFt: toFtX(o.cx), yFt: toFtY(o.cy), widthFt: o.widthMm / MM_FT,
    wallAngleDeg: o.horiz ? 0 : 90,
    confidence: o.dist > 30 ? 0.5 : [0.5, 0.85, 0.95][clamp(Math.round(o.conf), 0, 2)]!,
    notes: [o.note, o.dist > 30 ? "position uncertain — check" : ""].filter(Boolean).join("; "),
    hinge: o.hinge, swing: o.swing,
  }));
  for (const r of rooms) {
    if (r.isVoid || r.kind === "parking" || r.kind === "stairs" || r.kind === "passage" || r.name === "Unlabelled space") continue;
    const hasAccess = openings.some((o) => (o.type === "door" || o.type === "open") &&
      o.xFt >= r.xFt - 1.2 && o.xFt <= r.xFt + r.widthFt + 1.2 &&
      o.yFt >= r.yFt - 1.2 && o.yFt <= r.yFt + r.depthFt + 1.2);
    if (!hasAccess) {
      r.confidence = Math.min(r.confidence, 0.55);
      r.notes = [r.notes, "no door/opening found — check"].filter(Boolean).join("; ");
      warnings.push(`${r.name}: no door or open entry was found — add it on the overlay if missing.`);
    }
  }
  const sideHas = [
    ops.some((o) => o.horiz && Math.abs(o.cy - by0) < 34),
    ops.some((o) => o.horiz && Math.abs(o.cy - by1) < 34),
    ops.some((o) => !o.horiz && Math.abs(o.cx - bx1) < 34),
    ops.some((o) => !o.horiz && Math.abs(o.cx - bx0) < 34),
  ];
  const sideNames = ["top (north)", "bottom (south)", "right (east)", "left (west)"];
  sideHas.forEach((has, i) => {
    if (a.ext[i]! > 0 && !has) warnings.push(`The ${sideNames[i]} wall should have openings but none were placed — check and add.`);
  });
  const coveredMm2 = rooms.reduce((s, r) => s + r.cells.reduce((t, c) => t + c.w * c.d, 0), 0) * MM_FT * MM_FT;
  const outlineMm2 = boundaryN && !boundaryIsRect
    ? polyAreaN(boundaryN) * scaleX! * scaleY!
    : ((bx1 - bx0) * scaleX!) * ((by1 - by0) * scaleY!);
  const coverage = coveredMm2 / Math.max(1, outlineMm2);
  if (coverage < 0.92) warnings.push(`Rooms cover ${Math.round(coverage * 100)}% of the floor — some space may be missing.`);

  /* outline back to original-image fractions via client transform */
  let outline = { x0: bx0 / 1000, y0: by0 / 1000, x1: bx1 / 1000, y1: by1 / 1000 };
  if (meta && meta.drawW > 0 && meta.drawH > 0) {
    const mapX = (u: number) => meta.cx0 + (((u / 1000) * meta.S - meta.dx) / meta.drawW) * (meta.cx1 - meta.cx0);
    const mapY = (u: number) => meta.cy0 + (((u / 1000) * meta.S - meta.dy) / meta.drawH) * (meta.cy1 - meta.cy0);
    outline = {
      x0: clamp(mapX(bx0), 0, 0.95), y0: clamp(mapY(by0), 0, 0.95),
      x1: clamp(mapX(bx1), 0.05, 1), y1: clamp(mapY(by1), 0.05, 1),
    };
  }

  const ceiling = parseCeilingHeightFt(a.hgt ?? "", meta?.hints ?? [], a.u);
  if (ceiling) warnings.push(`${ceiling.source} — wall height set to ${ceiling.ft.toFixed(2)} ft. Check it on the correction screen.`);
  if (angledWallsN.length) {
    warnings.push(`${angledWallsN.length} angled (non-90 degree) wall(s) kept at their real angle — check them on the overlay.`);
  }

  /* furniture symbols + stair zones from the detail call, converted to
     feet and clamped inside the boundary. Centre/facing are trusted
     over symbol size downstream; nothing here invents an item. */
  const FURN_TYPES = new Set(["bed_double", "bed_single", "side_table", "wardrobe", "sofa3", "sofa2", "armchair", "coffee_table", "tv_unit", "dining", "study", "dressing", "wc", "basin", "shower", "bath", "kitchen_counter", "fridge", "washing", "pooja", "shoe_rack", "car"]);
  const furniture: NonNullable<Plan["furniture"]> = [];
  for (const [type, x1, y1, x2, y2, face, conf, seats] of a.f ?? []) {
    if (!FURN_TYPES.has(type)) continue;
    const cx = clamp((x1 + x2) / 2, bx0, bx1), cy = clamp((y1 + y2) / 2, by0, by1);
    const wMm = Math.abs(x2 - x1) * scaleX!, dMm = Math.abs(y2 - y1) * scaleY!;
    if (wMm < 180 || dMm < 180 || wMm > 7000 || dMm > 7000) continue;
    furniture.push({
      type, xFt: toFtX(cx), yFt: toFtY(cy),
      widthFt: wMm / MM_FT, depthFt: dMm / MM_FT,
      backWall: face, seats: clamp(Math.round(seats), 0, 12),
      confidence: [0.45, 0.8, 0.95][clamp(Math.round(conf), 0, 2)]!,
    });
  }
  const stairs: NonNullable<Plan["stairs"]> = [];
  for (const [type, x1, y1, x2, y2, entrySide, upDir, turnDir, conf] of a.std ?? []) {
    const sx0 = clamp(Math.min(x1, x2), bx0, bx1), sx1 = clamp(Math.max(x1, x2), bx0, bx1);
    const sy0 = clamp(Math.min(y1, y2), by0, by1), sy1 = clamp(Math.max(y1, y2), by0, by1);
    if ((sx1 - sx0) * scaleX! < 700 || (sy1 - sy0) * scaleY! < 700) continue;
    const notes: string[] = [];
    if (!entrySide || !upDir) notes.push("stair direction assumed — flip available in editor");
    if (type === "unknown" || !type) notes.push("stair type uncertain — check");
    stairs.push({
      type: ["straight", "dogleg", "L"].includes(type) ? type : "unknown",
      xFt: toFtX(sx0), yFt: toFtY(sy0),
      widthFt: ((sx1 - sx0) * scaleX!) / MM_FT,
      depthFt: ((sy1 - sy0) * scaleY!) / MM_FT,
      entrySide, upDir, turnDir,
      confidence: [0.45, 0.8, 0.95][clamp(Math.round(conf), 0, 2)]!,
      notes: notes.join("; "),
    });
  }
  if ((a.f?.length ?? 0) === 0 && (a.std?.length ?? 0) === 0 && (a.dr?.length ?? 0) === 0) {
    warnings.push("Furniture/stair/door-swing reading returned nothing — furniture will be placed as assumed defaults (marked), check bed/sofa facing and stair direction in the editor.");
  }

  return {
    isFloorPlan: true,
    title: a.t,
    overallWidthFt: ((bx1 - bx0) * scaleX!) / MM_FT,
    overallDepthFt: ((by1 - by0) * scaleY!) / MM_FT,
    outline,
    rooms,
    openings,
    furniture,
    stairs,
    wallSegs: walls.map((w) => w.horiz
      ? { horiz: true, fixed: toFtY(w.fixed), a0: toFtX(w.a0), a1: toFtX(w.a1) }
      : { horiz: false, fixed: toFtX(w.fixed), a0: toFtY(w.a0), a1: toFtY(w.a1) }),
    boundary: boundaryN
      ? boundaryN.map(([x, y]) => ({ x: Math.max(0, toFtX(x)), z: Math.max(0, toFtY(y)) }))
      : [
          { x: 0, z: 0 },
          { x: ((bx1 - bx0) * scaleX!) / MM_FT, z: 0 },
          { x: ((bx1 - bx0) * scaleX!) / MM_FT, z: ((by1 - by0) * scaleY!) / MM_FT },
          { x: 0, z: ((by1 - by0) * scaleY!) / MM_FT },
        ],
    wallLines: angledWallsN
      .filter(([x1, y1, x2, y2]) => {
        // drop angled segments that are just a boundary edge read twice
        if (!boundaryN) return true;
        const distToSeg = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
          const dx = bx - ax, dy = by - ay;
          const len2 = dx * dx + dy * dy || 1;
          const t = clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
          return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        };
        for (let i = 0; i < boundaryN.length; i++) {
          const [ax, ay] = boundaryN[i]!;
          const [bx, by] = boundaryN[(i + 1) % boundaryN.length]!;
          if (distToSeg(x1, y1, ax, ay, bx, by) < 16 && distToSeg(x2, y2, ax, ay, bx, by) < 16) return false;
        }
        return true;
      })
      .map(([x1, y1, x2, y2]) => ({ x1: toFtX(x1), z1: toFtY(y1), x2: toFtX(x2), z2: toFtY(y2) })),
    ceilingHeightFt: ceiling?.ft ?? null,
    ceilingHeightSource: ceiling?.source ?? "",
    warnings,
    readSeconds,
    scaleSource,
  };
}

/* ---------- async job shell: one extraction step, persisted ---------- */
const jobStatus = z.enum(["queued", "running", "done", "error", "cancelled", "missing"]);

/* ================= pilot sign-in (Darshit / Neel) =================
   PINs exist only as salted PBKDF2-SHA256 hashes in this server file —
   nothing PIN-derived ships to the client. Login is rate-limited per
   typed name; failures are generic. A successful login issues an opaque
   session token (stored hashed, 12h expiry) that authorizes that pilot's
   workspace actions. Unlimited interiors for both pilots. */
/* Standalone: the two pilot PINs come from hosting env vars only
   (DARSHIT_PIN / NEEL_PIN) — no PIN or PIN hash is in this code or
   the deploy zip. There is no owner login and no account creation. */
const PILOT_CREDS: Record<string, { id: string; name: string; pinEnv: string }> = {
  darshit: { id: "darshit", name: "Darshit", pinEnv: "DARSHIT_PIN" },
  neel: { id: "neel", name: "Neel", pinEnv: "NEEL_PIN" },
};
const PILOT_SESSION_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 8;

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}
async function pilotUserForToken(ctx: Ctx, token: string): Promise<string | null> {
  if (!token || token.length < 32) return null;
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.pilotSessions)
    .where(eq(schema.pilotSessions.tokenHash, await sha256Hex(token)));
  const row = rows[0];
  if (!row || row.expiresAt.getTime() < Date.now()) return null;
  // Only the two pilot users have sign-ins; any older session token
  // (e.g. from the removed demo accounts) is no longer accepted.
  if (row.userId !== "darshit" && row.userId !== "neel") return null;
  return row.userId;
}
/* Identity for workspace-scoped data (plan jobs, meshes): a supplied
   session token IS the identity (one of the two pilots; a bad token
   never falls back to owner); without a token only the verified owner. */
async function sessionActor(ctx: Ctx, token?: string): Promise<string | null> {
  if (token) return pilotUserForToken(ctx, token);
  if (isOwner(ctx)) return "owner";
  return null;
}
/* Bridge-mode plan expiry: queued unclaimed for 2h, or claimed and
   stuck for 2h, stops plainly with a Re-read path. Returns the error
   text when the job was expired, else null. */
async function expireStalePlanJob(
  ctx: Ctx,
  job: { id: string; status: string; createdAt: Date; updatedAt: Date },
): Promise<string | null> {
  if (job.status !== "queued" && job.status !== "running") return null;
  const since = job.status === "queued" ? job.createdAt : job.updatedAt;
  if (Date.now() - since.getTime() < PLAN_BRIDGE_EXPIRY_MS) return null;
  const error = job.status === "queued"
    ? "Plan reading did not start within 2 hours, so this attempt was stopped. Press Re-read image to send it again, or use a manual room / trace."
    : "Plan reading was stuck for 2 hours, so this attempt was stopped. Press Re-read image to send it again, or use a manual room / trace.";
  await ctx.db<typeof schema>().update(schema.planReads)
    .set({ status: "error", stage: "Reading timed out", error, imageBase64: "", updatedAt: new Date() })
    .where(eq(schema.planReads.id, job.id));
  return error;
}
async function planQueuePosition(ctx: Ctx, jobId: string): Promise<number> {
  const rows = await ctx.db<typeof schema>()
    .select({ id: schema.planReads.id })
    .from(schema.planReads)
    .where(eq(schema.planReads.status, "queued"))
    .orderBy(schema.planReads.createdAt);
  const idx = rows.findIndex((r) => r.id === jobId);
  return idx < 0 ? 0 : idx + 1;
}

const Actions = {
  startPlanRead: defineAction({
    description: "Stores an uploaded plan image as a reading job (or returns the cached result for the same image) and returns its job id immediately; drive it with advancePlanRead and poll getPlanRead.",
    request: z.object({
      dataBase64: z.string().min(100).max(4_500_000),
      mimeType: z.string().max(40),
      imageHash: z.string().max(80).optional(),
      meta: z.string().max(30000).optional(),
      bypassCache: z.boolean().optional(),
      token: z.string().min(1).max(200).optional(),
    }),
    response: z.object({ ok: z.boolean(), jobId: z.string().nullable(), error: z.string().nullable(), cached: z.boolean() }),
    async handler(ctx, args) {
      if (args.mimeType !== "image/jpeg" && args.mimeType !== "image/png") {
        return { ok: false, jobId: null, error: "Plan image must be JPG or PNG.", cached: false };
      }
      const db = ctx.db<typeof schema>();
      const hash = args.imageHash ? `${SCHEMA_VERSION}:${args.imageHash}` : null;
      if (hash && !args.bypassCache) {
        const hit = await db.select().from(schema.planReads)
          .where(and(eq(schema.planReads.imageHash, hash), eq(schema.planReads.status, "done")))
          .orderBy(desc(schema.planReads.updatedAt)).limit(1);
        if (hit[0]?.result) return { ok: true, jobId: hit[0].id, error: null, cached: true };
      }
      // Housekeeping: unfinished jobs older than a day; cached results 30 days.
      await db.delete(schema.planReads).where(lt(schema.planReads.createdAt, new Date(Date.now() - 30 * 24 * 3600_000)));
      const jobId = crypto.randomUUID();
      await db.insert(schema.planReads).values({
        id: jobId, status: "queued",
        stage: PLAN_BRIDGE_MODE
          ? "Plan sent — reading will start in a few minutes. You can leave this screen and come back."
          : "Ready to read your plan",
        imageBase64: args.dataBase64, mimeType: args.mimeType,
        imageHash: hash, meta: args.meta ?? null,
        createdBy: await sessionActor(ctx, args.token),
      });
      return { ok: true, jobId, error: null, cached: false };
    },
  }),
  advancePlanRead: defineAction({
    description: "Runs the single plan-extraction step (one vision call + deterministic conversion) and saves the result server-side; poll getPlanRead if a response is lost.",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), status: jobStatus, phase: z.string(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.planReads).where(eq(schema.planReads.id, args.jobId));
      const job = rows[0];
      if (!job) return { ok: false, status: "missing" as const, phase: "missing", error: "Plan-read job not found." };
      if (job.status === "done") return { ok: true, status: "done" as const, phase: "done", error: null };
      if (job.status === "cancelled") return { ok: false, status: "cancelled" as const, phase: "cancelled", error: "Reading was cancelled." };
      if (job.status === "error") return { ok: false, status: "error" as const, phase: "error", error: job.error };
      if (PLAN_BRIDGE_MODE) {
        // Deploy: the job waits in the queue for pickup
        // (listPlanJobs / claimPlanJob / submitPlanResult). Nothing
        // to advance here; only expiry is enforced, never a hang.
        const stale = await expireStalePlanJob(ctx, job);
        if (stale) return { ok: false, status: "error" as const, phase: "error", error: stale };
        return {
          ok: true, status: job.status,
          phase: job.status === "running" ? "reading" : "queued", error: null,
        };
      }
      if (job.status === "running" && Date.now() - job.updatedAt.getTime() < 215_000) {
        return { ok: true, status: "running" as const, phase: "reading", error: null };
      }
      await db.update(schema.planReads)
        .set({ status: "running", stage: "Reading walls, rooms, doors, windows & printed sizes", updatedAt: new Date() })
        .where(eq(schema.planReads.id, args.jobId));
      const started = Date.now();
      const image = { dataBase64: job.imageBase64, mimeType: job.mimeType as "image/jpeg" | "image/png", filename: "floor-plan" };
      let jobMeta: Meta | null = null;
      try { jobMeta = job.meta ? (JSON.parse(job.meta) as Meta) : null; } catch { jobMeta = null; }
      // Exact text from the source file (PDF text layer / DXF entities).
      // It confirms labels and printed sizes; geometry still comes
      // from the image. Capped so prompts stay short.
      const hintText = (jobMeta?.hints ?? [])
        .map((h) => String(h).trim()).filter(Boolean).slice(0, 140).join(" | ").slice(0, 3200);
      const hintSuffix = hintText
        ? `\nExact text extracted from the source file (use it to confirm room labels, printed dimensions and any printed ceiling/wall height; do not invent geometry from it): ${hintText}`
        : "";
      let layer: LayerA | null = null;
      let lastError = "";
      const callOnce = async (prompt: string, timeoutSecs = 78): Promise<LayerA> => {
        const raw = await ctx.inference.complete(prompt,
          { schema: layerASchema, images: [image], timeout_secs: timeoutSecs });
        const parsed = parseLayerA(JSON.stringify(raw));
        if (!parsed) throw new Error("reader reply could not be parsed");
        return parsed;
      };
      let salvageNote = "";
      try {
        const prompts = [GEO_PROMPT + hintSuffix, OPEN_PROMPT, DIMS_PROMPT + hintSuffix];
        // Detail call (furniture/stairs/door swings) runs in the same
        // parallel batch but is non-blocking: its failure never fails
        // or delays the plan — furniture falls back to marked assumed.
        const detailPromise = (async (): Promise<Pick<LayerA, "f" | "std" | "dr"> | null> => {
          try {
            const raw = await ctx.inference.complete(DETAIL_PROMPT,
              { schema: detailSchema, images: [image], timeout_secs: 105 });
            return parseDetail(JSON.stringify(raw));
          } catch { return null; }
        })();
        let results = await Promise.allSettled(prompts.map((pr) => callOnce(pr)));
        // Within the ~3 minute budget: retry whichever part failed, once,
        // with a briefer prompt. Correctness beats speed.
        if (results.some((r) => r.status === "rejected")) {
          results = await Promise.allSettled(results.map((r, i) =>
            r.status === "fulfilled" ? Promise.resolve(r.value)
              : callOnce(prompts[i]! + "\nBe brief and exact.")));
        }
        const detail = await detailPromise;
        const [geoR, openR, dimsR] = results as PromiseSettledResult<LayerA>[];
        if (geoR!.status === "fulfilled") {
          const geo = geoR!.value;
          const open = openR!.status === "fulfilled" ? openR!.value : null;
          const dims = dimsR!.status === "fulfilled" ? dimsR!.value : null;
          layer = {
            ...geo,
            o: open?.o ?? [], ext: open?.ext ?? [0, 0, 0, 0],
            dims: dims?.dims ?? [],
            f: detail?.f ?? [], std: detail?.std ?? [], dr: detail?.dr ?? [],
            u: dims?.u || open?.u || geo.u,
            t: dims?.t || geo.t,
            bp: geo.bp && geo.bp.length >= 3 ? geo.bp : (dims?.bp ?? open?.bp ?? geo.bp),
            hgt: geo.hgt || dims?.hgt || open?.hgt || "",
            b: geo.b[2] - geo.b[0] > 80 ? geo.b : (dims?.b ?? open?.b ?? geo.b),
          };
          if (!open || !dims) {
            salvageNote = `Part of the reading timed out (${!open ? "doors/windows" : ""}${!open && !dims ? " and " : ""}${!dims ? "printed dimensions" : ""}) — check amber items, sizes may be approximate. Press Re-read image to retry.`;
            lastError = "partial (timeout)";
          } else {
            lastError = detail ? "4 parallel calls" : "3 parallel calls (detail timed out)";
          }
        } else {
          throw geoR!.status === "rejected" ? geoR!.reason : new Error("reader failed");
        }
      } catch (e) {
        lastError = e instanceof Error ? e.message : "unknown error";
        if (!/timed out|timeout/i.test(lastError)) {
          try {
            layer = await callOnce(EXTRACT_PROMPT_RETRY);
            lastError = "retry";
          } catch (e2) {
            lastError = e2 instanceof Error ? e2.message : lastError;
          }
        }
      }
      const nowRows = await db.select().from(schema.planReads).where(eq(schema.planReads.id, args.jobId));
      if (nowRows[0]?.status === "cancelled") return { ok: false, status: "cancelled" as const, phase: "cancelled", error: "Reading was cancelled." };
      const readSeconds = Math.round((Date.now() - started) / 100) / 10;
      if (!layer) {
        const error = `Plan reading failed (${lastError}). Press Re-read image to try again.`;
        await db.update(schema.planReads)
          .set({ status: "error", stage: "Reading failed", error, imageBase64: "", updatedAt: new Date() })
          .where(eq(schema.planReads.id, args.jobId));
        ctx.invalidateQueries();
        return { ok: false, status: "error" as const, phase: "error", error };
      }
      if (layer.ok === 0 || layer.r.length === 0) {
        const error = "This image does not look like a floor plan with readable rooms. Upload a clear plan image (CAD export or flat scan works best).";
        await db.update(schema.planReads)
          .set({ status: "error", stage: "No rooms could be read", error, imageBase64: "", updatedAt: new Date() })
          .where(eq(schema.planReads.id, args.jobId));
        ctx.invalidateQueries();
        return { ok: false, status: "error" as const, phase: "error", error };
      }
      const plan = convert(layer, jobMeta, readSeconds);
      if (salvageNote) plan.warnings.unshift(salvageNote);
      await db.update(schema.planReads)
        .set({ status: "done", stage: `Plan read in ${readSeconds}s (${lastError}) — check the overlay`, result: JSON.stringify(plan), error: null, imageBase64: "", imageHash: salvageNote ? null : job.imageHash, updatedAt: new Date() })
        .where(eq(schema.planReads.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true, status: "done" as const, phase: "done", error: null };
    },
  }),
  getPlanRead: defineAction({
    description: "Polls a plan-read job: status, progress stage, error, and the detected plan once done.",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({
      status: jobStatus, stage: z.string(), phase: z.string(), error: z.string().nullable(), plan: planSchema.nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.planReads).where(eq(schema.planReads.id, args.jobId));
      const job = rows[0];
      if (!job) return { status: "missing" as const, stage: "Job not found", phase: "missing", error: "This reading job no longer exists. Upload the plan again.", plan: null };
      if (PLAN_BRIDGE_MODE && (job.status === "queued" || job.status === "running")) {
        const stale = await expireStalePlanJob(ctx, job);
        if (stale) {
          return { status: "error" as const, stage: "Reading timed out", phase: "error", error: stale, plan: null };
        }
      }
      if (!PLAN_BRIDGE_MODE && (job.status === "queued" || job.status === "running") && Date.now() - job.updatedAt.getTime() > 6 * 60_000) {
        const error = "The plan reader did not finish in 6 minutes, so this attempt was stopped. Press Re-read image to try again.";
        await db.update(schema.planReads)
          .set({ status: "error", stage: "Reading timed out", error, imageBase64: "", updatedAt: new Date() })
          .where(eq(schema.planReads.id, args.jobId));
        return { status: "error" as const, stage: "Reading timed out", phase: "error", error, plan: null };
      }
      let plan: Plan | null = null;
      if (job.status === "done" && job.result) {
        const parsed = planSchema.safeParse(JSON.parse(job.result) as unknown);
        plan = parsed.success ? parsed.data : null;
      }
      return {
        status: job.status, stage: job.stage,
        phase: job.status === "done" ? "done" : job.status === "running" ? "reading" : "queued",
        error: job.error, plan,
      };
    },
  }),
  cancelPlanRead: defineAction({
    description: "Cancels a queued or running plan-read job so its result is discarded.",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.planReads).where(eq(schema.planReads.id, args.jobId));
      const job = rows[0];
      if (!job || job.status === "done") return { ok: false };
      await db.update(schema.planReads)
        .set({ status: "cancelled", stage: "Cancelled", imageBase64: "", updatedAt: new Date() })
        .where(eq(schema.planReads.id, args.jobId));
      return { ok: true };
    },
  }),
  getActivePlanRead: defineAction({
    description: "Returns the signed-in user's latest unfinished plan-read job (queued/running, or a recent failure) with its plan image, so reading resumes after a reload; null when there is nothing to resume.",
    request: z.object({ token: z.string().min(1).max(200).optional() }),
    response: z.object({
      job: z.object({
        jobId: z.string(), status: z.string(), stage: z.string(),
        error: z.string().nullable(),
        imageBase64: z.string().nullable(), mimeType: z.string(),
      }).nullable(),
    }),
    async handler(ctx, args) {
      const actor = await sessionActor(ctx, args.token);
      if (!actor) return { job: null };
      const rows = await ctx.db<typeof schema>().select().from(schema.planReads)
        .where(eq(schema.planReads.createdBy, actor))
        .orderBy(desc(schema.planReads.createdAt)).limit(1);
      const job = rows[0];
      if (!job) return { job: null };
      const ageMs = Date.now() - job.createdAt.getTime();
      const resumable =
        ((job.status === "queued" || job.status === "running") && ageMs < 2 * 60 * 60_000)
        || (job.status === "error" && ageMs < 30 * 60_000);
      if (!resumable) return { job: null };
      return {
        job: {
          jobId: job.id, status: job.status, stage: job.stage,
          error: job.error,
          imageBase64: job.imageBase64 ? job.imageBase64 : null,
          mimeType: job.mimeType,
        },
      };
    },
  }),
  /* ---------- the service plan bridge: owner-only pickup (deploy) ----------
     Same queue shape as the render bridge. In this app plan reading
     runs directly, so pickup is refused plainly; on the deployed
     site (PLAN_BRIDGE_MODE) these are how plans are read —
     no paid API, no API key anywhere. */
  listPlanJobs: defineAction({
    description: "Owner only: lists plan-reading jobs waiting for pickup on the deployed site (queued + running by default), metadata only — no plan image.",
    request: z.object({
      status: z.enum(["queued", "running", "done", "error", "cancelled", "all"]).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      jobs: z.array(z.object({
        id: z.string(), user: z.string().nullable(), createdAt: z.number(),
        status: z.string(), stage: z.string(), queuePosition: z.number(),
      })),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, error: "Only the owner can list the plan queue.", jobs: [] };
      if (!PLAN_BRIDGE_MODE) return { ok: false, error: "Plan reading runs directly in this app — bridge pickup is only for the deployed site.", jobs: [] };
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.planReads)
        .orderBy(schema.planReads.createdAt).limit(200);
      for (const r of rows) await expireStalePlanJob(ctx, r);
      const fresh = await db.select().from(schema.planReads)
        .orderBy(schema.planReads.createdAt).limit(200);
      const wanted = args.status ?? null;
      const filtered = fresh.filter((r) => wanted === "all" ? true
        : wanted ? r.status === wanted
        : r.status === "queued" || r.status === "running");
      const jobs = [];
      for (const r of filtered.slice(0, args.limit ?? 20)) {
        jobs.push({
          id: r.id, user: r.createdBy, createdAt: r.createdAt.getTime(),
          status: r.status, stage: r.stage,
          queuePosition: r.status === "queued" ? await planQueuePosition(ctx, r.id) : 0,
        });
      }
      return { ok: true, error: null, jobs };
    },
  }),
  getPlanJob: defineAction({
    description: "Owner only: returns one queued plan-reading job's pack for pickup — plan image (base64), exact source-file text hints, and the extraction instructions to follow.",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      job: z.object({
        id: z.string(), user: z.string().nullable(), createdAt: z.number(),
        status: z.string(), imageBase64: z.string(), mimeType: z.string(),
        hints: z.array(z.string()), instructions: z.string(),
      }).nullable(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, error: "Only the owner can fetch a plan pack.", job: null };
      if (!PLAN_BRIDGE_MODE) return { ok: false, error: "Plan reading runs directly in this app — bridge pickup is only for the deployed site.", job: null };
      const job = (await ctx.db<typeof schema>().select().from(schema.planReads)
        .where(eq(schema.planReads.id, args.jobId)))[0];
      if (!job) return { ok: false, error: "Plan job not found.", job: null };
      const stale = await expireStalePlanJob(ctx, job);
      if (stale) return { ok: false, error: stale, job: null };
      if (!job.imageBase64) {
        return { ok: false, error: `Plan image no longer stored (status: ${job.status}).`, job: null };
      }
      let jobMeta: Meta | null = null;
      try { jobMeta = job.meta ? (JSON.parse(job.meta) as Meta) : null; } catch { jobMeta = null; }
      const hints = (jobMeta?.hints ?? []).map((h) => String(h).trim()).filter(Boolean).slice(0, 140);
      const hintSuffix = hints.length
        ? `\nExact text extracted from the source file (use it to confirm room labels, printed dimensions and any printed ceiling/wall height; do not invent geometry from it): ${hints.join(" | ").slice(0, 3200)}`
        : "";
      const instructions = [
        "Read this 2D floor plan image and submit ONE merged extraction object via submitPlanResult { jobId, extraction }.",
        "The extraction merges the four scoped reads below into one object with keys: u, ok, t, b, bp, hgt, w, r, o, dims, st, ext, f, std, dr.",
        "Coordinates are integers 0-1000 on the image grid (x right, y down, top = north). Do no arithmetic and no unit conversion — code converts.",
        "Never invent a room, door, window or furniture item. Uncertain items get conf 0 so the designer checks them on the correction screen.",
        "",
        "=== 1. WALLS + ROOMS ===",
        GEO_PROMPT + hintSuffix,
        "",
        "=== 2. OPENINGS ===",
        OPEN_PROMPT,
        "",
        "=== 3. PRINTED DIMENSIONS ===",
        DIMS_PROMPT + hintSuffix,
        "",
        "=== 4. FURNITURE / STAIRS / DOOR SWINGS (keys f, std, dr) ===",
        DETAIL_PROMPT,
      ].join("\n");
      return {
        ok: true, error: null,
        job: {
          id: job.id, user: job.createdBy, createdAt: job.createdAt.getTime(),
          status: job.status, imageBase64: job.imageBase64,
          mimeType: job.mimeType, hints, instructions,
        },
      };
    },
  }),
  claimPlanJob: defineAction({
    description: "Owner only: claims a queued plan-reading job for pickup (status running). If already claimed, done, failed or cancelled, returns that state plainly without changing it.",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string().nullable() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, status: "error", error: "Only the owner can claim a plan job." };
      if (!PLAN_BRIDGE_MODE) return { ok: false, status: "error", error: "Plan reading runs directly in this app — bridge pickup is only for the deployed site." };
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.planReads)
        .where(eq(schema.planReads.id, args.jobId)))[0];
      if (!job) return { ok: false, status: "missing", error: "Plan job not found." };
      const stale = await expireStalePlanJob(ctx, job);
      if (stale) return { ok: false, status: "error", error: stale };
      if (job.status !== "queued") {
        return { ok: false, status: job.status, error: `Job already ${job.status} — it cannot be claimed again.` };
      }
      const now = new Date();
      await db.update(schema.planReads).set({
        status: "running",
        stage: "Reading your plan now — walls, rooms, doors, windows & printed sizes",
        updatedAt: now,
      }).where(and(eq(schema.planReads.id, job.id), eq(schema.planReads.status, "queued")));
      const fresh = (await db.select().from(schema.planReads)
        .where(eq(schema.planReads.id, job.id)))[0];
      if (!fresh || fresh.status !== "running" || fresh.updatedAt.getTime() !== now.getTime()) {
        return { ok: false, status: fresh?.status ?? "missing", error: "Another worker already claimed this job." };
      }
      ctx.invalidateQueries();
      return { ok: true, status: "running", error: null };
    },
  }),
  submitPlanResult: defineAction({
    description: "Owner only: submits the service's structured plan extraction (merged walls/rooms/openings/dimensions/furniture object); the server converts it deterministically and the plan appears on the user's correction screen.",
    request: z.object({
      jobId: z.string().min(1).max(80),
      extraction: z.record(z.string(), z.unknown()),
      note: z.string().max(500).optional(),
    }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string().nullable() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, status: "error", error: "Only the owner can submit a plan result." };
      if (!PLAN_BRIDGE_MODE) return { ok: false, status: "error", error: "Plan reading runs directly in this app — bridge pickup is only for the deployed site." };
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.planReads)
        .where(eq(schema.planReads.id, args.jobId)))[0];
      if (!job) return { ok: false, status: "missing", error: "Plan job not found." };
      if (job.status !== "queued" && job.status !== "running") {
        return { ok: false, status: job.status, error: `Job already ${job.status} — result cannot be accepted.` };
      }
      const raw = JSON.stringify(args.extraction);
      const layer = parseLayerA(raw);
      if (!layer) return { ok: false, status: job.status, error: "Extraction could not be parsed — send the merged extraction object." };
      const detail = parseDetail(raw);
      layer.f = detail?.f ?? [];
      layer.std = detail?.std ?? [];
      layer.dr = detail?.dr ?? [];
      if (layer.ok === 0 || layer.r.length === 0) {
        const error = "This image does not look like a floor plan with readable rooms. Upload a clear plan image (CAD export or flat scan works best).";
        await db.update(schema.planReads)
          .set({ status: "error", stage: "No rooms could be read", error, imageBase64: "", updatedAt: new Date() })
          .where(eq(schema.planReads.id, job.id));
        ctx.invalidateQueries();
        return { ok: true, status: "error", error };
      }
      let jobMeta: Meta | null = null;
      try { jobMeta = job.meta ? (JSON.parse(job.meta) as Meta) : null; } catch { jobMeta = null; }
      const readSeconds = Math.max(1, Math.round((Date.now() - job.createdAt.getTime()) / 1000));
      const plan = convert(layer, jobMeta, readSeconds);
      if (args.note?.trim()) plan.warnings.unshift(args.note.trim());
      if (layer.f.length === 0 && layer.std.length === 0 && layer.dr.length === 0) {
        plan.warnings.unshift("Furniture/stair/door-swing reading returned nothing — furniture will be placed as assumed defaults (marked), check bed/sofa facing and stair direction in the editor.");
      }
      await db.update(schema.planReads)
        .set({
          status: "done", stage: "Plan read — check the overlay",
          result: JSON.stringify(plan), error: null, imageBase64: "",
          updatedAt: new Date(),
        })
        .where(eq(schema.planReads.id, job.id));
      ctx.invalidateQueries();
      return { ok: true, status: "done", error: null };
    },
  }),
  failPlanJob: defineAction({
    description: "Owner only: marks a queued or running plan-reading job failed with a plain reason shown to its owner with a Re-read path.",
    request: z.object({
      jobId: z.string().min(1).max(80),
      reason: z.string().trim().min(1).max(500),
    }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string().nullable() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, status: "error", error: "Only the owner can fail a plan job." };
      if (!PLAN_BRIDGE_MODE) return { ok: false, status: "error", error: "Plan reading runs directly in this app — bridge pickup is only for the deployed site." };
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.planReads)
        .where(eq(schema.planReads.id, args.jobId)))[0];
      if (!job) return { ok: false, status: "missing", error: "Plan job not found." };
      if (job.status !== "queued" && job.status !== "running") {
        return { ok: false, status: job.status, error: `Job already ${job.status} — it cannot be marked failed.` };
      }
      await db.update(schema.planReads).set({
        status: "error", stage: "Reading failed", error: args.reason,
        imageBase64: "", updatedAt: new Date(),
      }).where(eq(schema.planReads.id, job.id));
      ctx.invalidateQueries();
      return { ok: true, status: "error", error: null };
    },
  }),
  listProjects: defineAction({
    description: "Lists backed-up interior projects, newest first (id, name, updated time; no geometry).",
    request: z.object({}),
    response: z.object({
      projects: z.array(z.object({ id: z.string(), name: z.string(), updatedAt: z.string() })),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) return { projects: [] };
      const rows = await ctx.db<typeof schema>().select().from(schema.projects)
        .orderBy(desc(schema.projects.updatedAt)).limit(50);
      return { projects: rows.map((r) => ({ id: r.id, name: r.name, updatedAt: r.updatedAt.toISOString() })) };
    },
  }),
  saveProject: defineAction({
    description: "Backs up one interior project (room, openings, furniture JSON) to the server.",
    request: z.object({ id: z.string().min(1).max(80), name: z.string().min(1).max(120), data: z.string().max(2_000_000) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false };
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.projects).where(eq(schema.projects.id, args.id));
      if (existing.length) {
        await db.update(schema.projects)
          .set({ name: args.name, data: args.data, updatedAt: new Date() })
          .where(eq(schema.projects.id, args.id));
      } else {
        await db.insert(schema.projects).values({ id: args.id, name: args.name, data: args.data });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  loadProject: defineAction({
    description: "Loads one backed-up interior project JSON by id.",
    request: z.object({ id: z.string().min(1).max(80) }),
    response: z.object({ data: z.string().nullable() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { data: null };
      const rows = await ctx.db<typeof schema>().select().from(schema.projects)
        .where(eq(schema.projects.id, args.id));
      return { data: rows[0]?.data ?? null };
    },
  }),
  deleteProject: defineAction({
    // Owner-only: handler rejects anyone who is not the verified owner.
    description: "Deletes one backed-up interior project by id (owner only).",
    request: z.object({ id: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false };
      await ctx.db<typeof schema>().delete(schema.projects).where(eq(schema.projects.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  pilotLogin: defineAction({
    description: "Signs in a pilot user by name and PIN (verified server-side, rate-limited) and returns a session token plus that user's saved projects.",
    request: z.object({ name: z.string().trim().min(1).max(60), pin: z.string().regex(/^\d{4}$/) }),
    response: z.object({
      ok: z.boolean(),
      token: z.string().nullable(),
      userId: z.string().nullable(),
      name: z.string().nullable(),
      projects: z.array(z.object({ id: z.string(), name: z.string(), data: z.string(), updatedAt: z.string() })),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const fail = { ok: false, token: null, userId: null, name: null, projects: [], error: "Name or PIN is wrong. Check both and try again." };
      const nameKey = args.name.trim().toLowerCase();
      const db = ctx.db<typeof schema>();
      const since = new Date(Date.now() - LOGIN_WINDOW_MS);
      const recent = await db.select().from(schema.loginAttempts)
        .where(and(eq(schema.loginAttempts.nameKey, nameKey), gt(schema.loginAttempts.attemptedAt, since)));
      const fails = recent.filter((r) => r.success === 0).length;
      if (fails >= LOGIN_MAX_FAILS) {
        return { ...fail, error: "Too many wrong tries. Wait 15 minutes, then try again." };
      }
      const cred = PILOT_CREDS[nameKey];
      // PIN is compared against the hosting env value (hashed both
      // sides); a missing env PIN means that sign-in is not set up yet.
      const envPin = cred ? (process.env[cred.pinEnv] ?? "").trim() : "";
      const okPin = !!envPin
        && (await sha256Hex(args.pin)) === (await sha256Hex(envPin));
      await db.insert(schema.loginAttempts).values({
        id: crypto.randomUUID(), nameKey, success: cred && okPin ? 1 : 0,
      });
      await db.delete(schema.loginAttempts).where(lt(schema.loginAttempts.attemptedAt, new Date(Date.now() - 24 * 60 * 60 * 1000)));
      if (!cred || !okPin) return fail;
      const tokenBytes = new Uint8Array(32);
      crypto.getRandomValues(tokenBytes);
      const token = bytesToHex(tokenBytes);
      await db.insert(schema.pilotSessions).values({
        tokenHash: await sha256Hex(token), userId: cred.id,
        expiresAt: new Date(Date.now() + PILOT_SESSION_MS),
      });
      await db.delete(schema.pilotSessions).where(lt(schema.pilotSessions.expiresAt, new Date()));
      const rows = await db.select().from(schema.pilotProjects)
        .where(eq(schema.pilotProjects.userId, cred.id))
        .orderBy(desc(schema.pilotProjects.updatedAt)).limit(200);
      return {
        ok: true, token, userId: cred.id, name: cred.name,
        projects: rows.map((r) => ({ id: r.id, name: r.name, data: r.data, updatedAt: r.updatedAt.toISOString() })),
        error: null,
      };
    },
  }),
  pilotLogout: defineAction({
    description: "Ends a pilot session token immediately.",
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await ctx.db<typeof schema>().delete(schema.pilotSessions)
        .where(eq(schema.pilotSessions.tokenHash, await sha256Hex(args.token)));
      return { ok: true };
    },
  }),
  pilotSaveProject: defineAction({
    description: "Saves one interior project into the signed-in pilot user's own workspace.",
    request: z.object({
      token: z.string().min(1).max(200),
      id: z.string().min(1).max(80), name: z.string().min(1).max(120),
      data: z.string().max(2_000_000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const userId = await pilotUserForToken(ctx, args.token);
      if (!userId) return { ok: false };
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.pilotProjects)
        .where(and(eq(schema.pilotProjects.userId, userId), eq(schema.pilotProjects.id, args.id)));
      if (existing.length) {
        await db.update(schema.pilotProjects)
          .set({ name: args.name, data: args.data, updatedAt: new Date() })
          .where(and(eq(schema.pilotProjects.userId, userId), eq(schema.pilotProjects.id, args.id)));
      } else {
        await db.insert(schema.pilotProjects).values({ userId, id: args.id, name: args.name, data: args.data });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  pilotDeleteProject: defineAction({
    description: "Deletes one project from the signed-in pilot user's own workspace.",
    request: z.object({ token: z.string().min(1).max(200), id: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const userId = await pilotUserForToken(ctx, args.token);
      if (!userId) return { ok: false };
      await ctx.db<typeof schema>().delete(schema.pilotProjects)
        .where(and(eq(schema.pilotProjects.userId, userId), eq(schema.pilotProjects.id, args.id)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),


  /* Imported mesh geometry kept on the server.
     Scoped to the signed-in workspace; the verified owner can load any
     mesh so the owner's projects keep their imported models. */
  saveMesh: defineAction({
    description: "Saves imported model geometry (base64 vertex data) into the signed-in workspace so it survives reloads.",
    request: z.object({
      token: z.string().min(1).max(200).optional(),
      id: z.string().min(1).max(80),
      dataBase64: z.string().min(4).max(24_000_000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const actor = await sessionActor(ctx, args.token);
      if (!actor) return { ok: false };
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.meshes).where(eq(schema.meshes.id, args.id));
      if (existing.length) {
        if (existing[0]!.ownerId !== actor && !isOwner(ctx)) return { ok: false };
        await db.update(schema.meshes)
          .set({ data: args.dataBase64, updatedAt: new Date() })
          .where(eq(schema.meshes.id, args.id));
      } else {
        await db.insert(schema.meshes).values({ id: args.id, ownerId: actor, data: args.dataBase64 });
      }
      return { ok: true };
    },
  }),
  loadMesh: defineAction({
    description: "Loads imported model geometry (base64 vertex data) for the signed-in workspace.",
    request: z.object({
      token: z.string().min(1).max(200).optional(),
      id: z.string().min(1).max(80),
    }),
    response: z.object({ dataBase64: z.string().nullable() }),
    async handler(ctx, args) {
      const actor = await sessionActor(ctx, args.token);
      if (!actor) return { dataBase64: null };
      const rows = await ctx.db<typeof schema>().select().from(schema.meshes)
        .where(eq(schema.meshes.id, args.id));
      const row = rows[0];
      if (!row || (row.ownerId !== actor && !isOwner(ctx))) return { dataBase64: null };
      return { dataBase64: row.data };
    },
  }),

};

/* ================= AI render photo (image-edit ONLY) =================
   Hard rule: NO text-to-image anywhere in the render flow, and no
   paid API key — renders go with the queue only. The render
   is image-based: scene snapshot from the chosen camera + labelled
   per-object/wall reference images + mapping prompt queue as a
   bridge job; the service picks it up via the owner-only actions below,
   generates by IMAGE-EDIT only, mistake-checks, and submits the
   photo back. */
const RENDER_MODEL = "render-queue";
const RENDER_MAX_REFS = 10;
const RENDER_DAILY_CAP = 30;
const RENDER_EXPIRY_MS = 2 * 60 * 60 * 1000;

async function renderActor(ctx: Ctx, token?: string): Promise<string | null> {
  // A supplied pilot token IS the identity (even if the viewer happens
  // to be the owner): pilot jobs stay scoped to that pilot, and a bad
  // token never falls back to owner.
  if (token) return pilotUserForToken(ctx, token);
  if (isOwner(ctx)) return "owner";
  return null;
}
/* IST calendar-day start, for the per-user daily render cap. */
function istDayStart(now = new Date()): Date {
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 5.5 * 3600_000);
}
async function rendersToday(ctx: Ctx, actor: string): Promise<number> {
  const rows = await ctx.db<typeof schema>()
    .select({ id: schema.renderJobs.id, status: schema.renderJobs.status })
    .from(schema.renderJobs)
    .where(and(
      eq(schema.renderJobs.createdBy, actor),
      gt(schema.renderJobs.createdAt, istDayStart()),
    ));
  return rows.filter((r) => r.status !== "cancelled").length;
}
/* Never a silent hang: bridge job unclaimed for 2h expires, claimed
   job stuck for 2h fails — both plainly, both retryable. Runs lazily
   on every queue read/write. */
async function expireStaleBridgeJobs(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const cutoff = new Date(Date.now() - RENDER_EXPIRY_MS);
  const stale = await db.select().from(schema.renderJobs).where(and(
    eq(schema.renderJobs.provider, "bridge"),
    lt(schema.renderJobs.createdAt, cutoff),
  ));
  for (const job of stale) {
    if (job.status === "pending") {
      await db.update(schema.renderJobs).set({
        status: "expired", stage: "expired",
        error: "The photo did not start within 2 hours, so this render stopped. Press Retry to send a new render.",
        updatedAt: new Date(),
      }).where(eq(schema.renderJobs.id, job.id));
    } else if (job.status === "processing"
      && (job.claimedAt ?? job.updatedAt).getTime() < cutoff.getTime()) {
      await db.update(schema.renderJobs).set({
        status: "failed", stage: "failed",
        error: "The photo was stuck for 2 hours, so this render was stopped. Press Retry to send a new render.",
        updatedAt: new Date(),
      }).where(eq(schema.renderJobs.id, job.id));
    }
  }
}
/* 1-based position among pending bridge jobs (oldest first); 0 when
   the job is not waiting in the queue. */
async function queuePositionFor(ctx: Ctx, jobId: string): Promise<number> {
  const rows = await ctx.db<typeof schema>()
    .select({ id: schema.renderJobs.id })
    .from(schema.renderJobs)
    .where(and(
      eq(schema.renderJobs.provider, "bridge"),
      eq(schema.renderJobs.status, "pending"),
    ))
    .orderBy(schema.renderJobs.createdAt);
  const idx = rows.findIndex((r) => r.id === jobId);
  return idx < 0 ? 0 : idx + 1;
}
function imageMagicOk(dataBase64: string, mime: string): boolean {
  try {
    const head = b64ToBytes(dataBase64.slice(0, 24));
    if (mime === "image/jpeg") return head[0] === 0xff && head[1] === 0xd8;
    if (mime === "image/png") {
      return head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
    }
    return false;
  } catch { return false; }
}
interface RenderPayload {
  prompt: string;
  sceneSummary?: string;
  snapshotBase64: string;
  snapshotMime: string;
  references: { code: string; label: string; dataBase64: string; mimeType: string }[];
}

/* Keep the last 12 finished renders per user+project for history. */
async function pruneRenderHistory(ctx: Ctx, actor: string, projectId: string | null) {
  if (!projectId) return;
  const db = ctx.db<typeof schema>();
  const rows = await db.select({ id: schema.renderJobs.id }).from(schema.renderJobs)
    .where(and(
      eq(schema.renderJobs.createdBy, actor),
      eq(schema.renderJobs.projectId, projectId),
      eq(schema.renderJobs.status, "done"),
    ))
    .orderBy(desc(schema.renderJobs.createdAt));
  for (const extra of rows.slice(12)) {
    await db.delete(schema.renderJobs).where(eq(schema.renderJobs.id, extra.id));
  }
}

const renderActions = {
  getRenderStatus: defineAction({
    description: "Reports that renders run through the Render queue queue (no API key, no paid provider) and whether the viewer is the owner.",
    request: z.object({ token: z.string().max(200).optional() }),
    response: z.object({
      mode: z.string(), hasKey: z.boolean(), provider: z.string(), model: z.string(),
      quality: z.string(), isOwner: z.boolean(), maxRefs: z.number(),
    }),
    async handler(ctx) {
      // One-time cleanup: a previously saved paid-provider key is
      // wiped — renders go with the queue only now, nothing reads it.
      try {
        const rows = await ctx.db<typeof schema>().select().from(schema.renderSettings)
          .where(eq(schema.renderSettings.id, 1));
        if (rows[0]?.apiKey) {
          await ctx.db<typeof schema>().update(schema.renderSettings)
            .set({ mode: "bridge", provider: "bridge", model: RENDER_MODEL, apiKey: "", updatedAt: new Date() })
            .where(eq(schema.renderSettings.id, 1));
        }
      } catch { /* status must never fail on cleanup */ }
      return {
        mode: "bridge", hasKey: false, provider: "bridge",
        model: RENDER_MODEL, quality: "trial",
        isOwner: isOwner(ctx), maxRefs: RENDER_MAX_REFS,
      };
    },
  }),
  getRender: defineAction({
    description: "Polls a render job and returns the finished photo with its mistake-check result and the camera snapshot for before/after compare.",
    request: z.object({
      token: z.string().max(200).optional(),
      jobId: z.string().min(1).max(80),
    }),
    response: z.object({
      status: z.string(),
      stage: z.string(),
      provider: z.string().nullable(),
      queuePosition: z.number(),
      imageBase64: z.string().nullable(),
      mimeType: z.string().nullable(),
      snapshotBase64: z.string().nullable(),
      snapshotMime: z.string().nullable(),
      checkJson: z.string().nullable(),
      refsMeta: z.string().nullable(),
      createdAt: z.number().nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const actor = await renderActor(ctx, args.token);
      const empty = {
        provider: null, queuePosition: 0,
        imageBase64: null, mimeType: null, snapshotBase64: null,
        snapshotMime: null, checkJson: null, refsMeta: null, createdAt: null,
      };
      if (!actor) return { status: "error", stage: "error", ...empty, error: "Sign in to render." };
      await expireStaleBridgeJobs(ctx);
      const rows = await ctx.db<typeof schema>().select().from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, args.jobId));
      const job = rows[0];
      if (!job || (actor !== "owner" && job.createdBy !== actor)) {
        return { status: "error", stage: "error", ...empty, error: "Render job not found." };
      }
      const done = job.status === "done";
      return {
        status: job.status,
        stage: (job.stage ?? job.status).replace(":busy", ""),
        provider: job.provider,
        queuePosition: job.status === "pending" ? await queuePositionFor(ctx, job.id) : 0,
        imageBase64: done ? job.resultImage : null,
        mimeType: job.resultMime,
        snapshotBase64: done ? job.snapshotImage : null,
        snapshotMime: job.snapshotMime,
        checkJson: done ? job.checkResult : null,
        refsMeta: job.refsMeta,
        createdAt: job.createdAt.getTime(),
        error: job.error,
      };
    },
  }),
  listRenderHistory: defineAction({
    description: "Lists the signed-in user's recent finished renders for one project (newest first) with their mistake-check status.",
    request: z.object({
      token: z.string().max(200).optional(),
      projectId: z.string().min(1).max(80),
    }),
    response: z.object({
      renders: z.array(z.object({
        jobId: z.string(), createdAt: z.number(),
        checkStatus: z.string(), failCount: z.number(),
        refsCount: z.number(), attempts: z.number(),
      })),
    }),
    async handler(ctx, args) {
      const actor = await renderActor(ctx, args.token);
      if (!actor) return { renders: [] };
      const rows = await ctx.db<typeof schema>().select().from(schema.renderJobs)
        .where(and(
          eq(schema.renderJobs.createdBy, actor),
          eq(schema.renderJobs.projectId, args.projectId),
          eq(schema.renderJobs.status, "done"),
        ))
        .orderBy(desc(schema.renderJobs.createdAt))
        .limit(8);
      return {
        renders: rows.map((r) => {
          let checkStatus = "unavailable", fails = 0, attempts = 1;
          try {
            const c = JSON.parse(r.checkResult ?? "{}") as RenderCheck;
            checkStatus = c.status ?? "unavailable";
            fails = failCount(c.items ?? []);
            attempts = c.attempts ?? 1;
          } catch { /* keep defaults */ }
          let refsCount = 0;
          try { refsCount = (JSON.parse(r.refsMeta ?? "[]") as unknown[]).length; } catch { /* 0 */ }
          return {
            jobId: r.id, createdAt: r.createdAt.getTime(),
            checkStatus, failCount: fails, refsCount, attempts,
          };
        }),
      };
    },
  }),

  /* ---------- the service render bridge: user-facing queue ---------- */
  createRenderJob: defineAction({
    description: "Queues a Render queue render job (scene snapshot + labelled reference images + mapping prompt, image-edit only) for the signed-in pilot or owner; returns job id and queue position. Daily cap 30 per user.",
    request: z.object({
      token: z.string().max(200).optional(),
      projectId: z.string().min(1).max(80),
      projectName: z.string().min(1).max(160),
      cameraMeta: z.string().max(500).optional(),
      sceneSummary: z.string().max(8000).optional(),
      prompt: z.string().min(20).max(16000),
      snapshotBase64: z.string().min(1000).max(2_500_000),
      snapshotMime: z.enum(["image/jpeg", "image/png"]),
      references: z.array(z.object({
        code: z.string().min(1).max(40),
        label: z.string().min(1).max(160),
        dataBase64: z.string().min(100).max(900_000),
        mimeType: z.enum(["image/jpeg", "image/png"]),
      })).max(20),
    }),
    response: z.object({
      ok: z.boolean(), jobId: z.string().nullable(), queuePosition: z.number(),
      error: z.string().nullable(), usedRefs: z.number(), droppedRefs: z.number(),
    }),
    async handler(ctx, args) {
      const fail = (error: string) => ({
        ok: false, jobId: null, queuePosition: 0, error, usedRefs: 0, droppedRefs: 0,
      });
      const actor = await renderActor(ctx, args.token);
      if (!actor) return fail("Sign in to render.");
      if (!imageMagicOk(args.snapshotBase64, args.snapshotMime)) {
        return fail("Snapshot image is not valid — please render again.");
      }
      for (const r of args.references) {
        if (!imageMagicOk(r.dataBase64, r.mimeType)) {
          return fail(`Reference ${r.code} image is not valid — please attach that reference again.`);
        }
      }
      await expireStaleBridgeJobs(ctx);
      if (await rendersToday(ctx, actor) >= RENDER_DAILY_CAP) {
        return fail(`Today's ${RENDER_DAILY_CAP} renders are used — please try tomorrow.`);
      }
      const refs = args.references.slice(0, RENDER_MAX_REFS);
      const jobId = crypto.randomUUID();
      const payload: RenderPayload = {
        prompt: args.prompt,
        snapshotBase64: args.snapshotBase64,
        snapshotMime: args.snapshotMime,
        references: refs,
      };
      await ctx.db<typeof schema>().insert(schema.renderJobs).values({
        id: jobId, status: "pending", stage: "pending", createdBy: actor,
        provider: "bridge", model: RENDER_MODEL,
        payload: JSON.stringify(payload),
        projectId: args.projectId, projectName: args.projectName,
        snapshotImage: args.snapshotBase64, snapshotMime: args.snapshotMime,
        refsMeta: JSON.stringify(refs.map((r) => ({ code: r.code, label: r.label }))),
        cameraMeta: args.cameraMeta ?? null,
        sceneSummary: args.sceneSummary ?? null,
      });
      ctx.invalidateQueries();
      return {
        ok: true, jobId, queuePosition: await queuePositionFor(ctx, jobId),
        error: null, usedRefs: refs.length,
        droppedRefs: args.references.length - refs.length,
      };
    },
  }),
  getMyRenderJobs: defineAction({
    description: "Polls the signed-in user's own bridge render jobs (newest first, metadata only, no image payloads): status, queue position, plain error, and whether the photo is ready.",
    request: z.object({
      token: z.string().max(200).optional(),
      projectId: z.string().min(1).max(80).optional(),
    }),
    response: z.object({
      jobs: z.array(z.object({
        jobId: z.string(), projectId: z.string().nullable(),
        projectName: z.string().nullable(), status: z.string(),
        queuePosition: z.number(), refsCount: z.number(),
        createdAt: z.number(), completedAt: z.number().nullable(),
        error: z.string().nullable(), canRetry: z.boolean(),
      })),
    }),
    async handler(ctx, args) {
      const actor = await renderActor(ctx, args.token);
      if (!actor) return { jobs: [] };
      await expireStaleBridgeJobs(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.renderJobs)
        .where(and(
          eq(schema.renderJobs.createdBy, actor),
          eq(schema.renderJobs.provider, "bridge"),
          ...(args.projectId ? [eq(schema.renderJobs.projectId, args.projectId)] : []),
        ))
        .orderBy(desc(schema.renderJobs.createdAt))
        .limit(20);
      const jobs = [];
      for (const r of rows) {
        let refsCount = 0;
        try { refsCount = (JSON.parse(r.refsMeta ?? "[]") as unknown[]).length; } catch { /* 0 */ }
        jobs.push({
          jobId: r.id, projectId: r.projectId, projectName: r.projectName,
          status: r.status,
          queuePosition: r.status === "pending" ? await queuePositionFor(ctx, r.id) : 0,
          refsCount, createdAt: r.createdAt.getTime(),
          completedAt: r.completedAt?.getTime() ?? null,
          error: r.error,
          canRetry: (r.status === "failed" || r.status === "expired") && !!r.payload,
        });
      }
      return { jobs };
    },
  }),
  cancelRenderJob: defineAction({
    description: "Cancels the signed-in user's own pending bridge render job before it is picked up.",
    request: z.object({
      token: z.string().max(200).optional(),
      jobId: z.string().min(1).max(80),
    }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const actor = await renderActor(ctx, args.token);
      if (!actor) return { ok: false, status: "error", error: "Sign in to render." };
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, args.jobId)))[0];
      if (!job || job.createdBy !== actor) {
        return { ok: false, status: "missing", error: "Render job not found." };
      }
      if (job.status !== "pending") {
        return {
          ok: false, status: job.status,
          error: job.status === "processing"
            ? "Photo making has started — it cannot be cancelled now."
            : "This render has already finished.",
        };
      }
      await db.update(schema.renderJobs).set({
        status: "cancelled", stage: "cancelled", payload: null,
        error: null, updatedAt: new Date(),
      }).where(eq(schema.renderJobs.id, job.id));
      ctx.invalidateQueries();
      return { ok: true, status: "cancelled", error: null };
    },
  }),
  retryRenderJob: defineAction({
    description: "Re-queues the signed-in user's own failed or expired bridge render job as a fresh pending job from the same snapshot + references pack.",
    request: z.object({
      token: z.string().max(200).optional(),
      jobId: z.string().min(1).max(80),
    }),
    response: z.object({
      ok: z.boolean(), jobId: z.string().nullable(),
      queuePosition: z.number(), error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const actor = await renderActor(ctx, args.token);
      if (!actor) return { ok: false, jobId: null, queuePosition: 0, error: "Sign in to render." };
      await expireStaleBridgeJobs(ctx);
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, args.jobId)))[0];
      if (!job || job.createdBy !== actor) {
        return { ok: false, jobId: null, queuePosition: 0, error: "Render job not found." };
      }
      if ((job.status !== "failed" && job.status !== "expired") || !job.payload) {
        return {
          ok: false, jobId: null, queuePosition: 0,
          error: "This render cannot be retried — press Render for a new one.",
        };
      }
      if (await rendersToday(ctx, actor) >= RENDER_DAILY_CAP) {
        return {
          ok: false, jobId: null, queuePosition: 0,
          error: `Today's ${RENDER_DAILY_CAP} renders are used — please try tomorrow.`,
        };
      }
      const jobId = crypto.randomUUID();
      await db.insert(schema.renderJobs).values({
        id: jobId, status: "pending", stage: "pending", createdBy: actor,
        provider: "bridge", model: RENDER_MODEL,
        payload: job.payload,
        projectId: job.projectId, projectName: job.projectName,
        snapshotImage: job.snapshotImage, snapshotMime: job.snapshotMime,
        refsMeta: job.refsMeta, cameraMeta: job.cameraMeta,
        sceneSummary: job.sceneSummary,
      });
      ctx.invalidateQueries();
      return { ok: true, jobId, queuePosition: await queuePositionFor(ctx, jobId), error: null };
    },
  }),

  /* ---------- the service render bridge: owner-only pickup ---------- */
  listRenderJobs: defineAction({
    description: "Owner only: lists bridge render jobs waiting for pickup (pending + processing by default), metadata only with reference labels and queue position — no image payloads, no keys or PINs.",
    request: z.object({
      status: z.enum(["pending", "processing", "done", "failed", "cancelled", "expired", "all"]).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      jobs: z.array(z.object({
        id: z.string(), user: z.string(), projectId: z.string().nullable(),
        projectName: z.string().nullable(), createdAt: z.number(),
        status: z.string(), refLabels: z.array(z.string()),
        queuePosition: z.number(),
      })),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, error: "Only the owner can list the render queue.", jobs: [] };
      await expireStaleBridgeJobs(ctx);
      const db = ctx.db<typeof schema>();
      const wanted = args.status ?? null;
      const rows = await db.select().from(schema.renderJobs)
        .where(eq(schema.renderJobs.provider, "bridge"))
        .orderBy(schema.renderJobs.createdAt)
        .limit(200);
      const filtered = rows.filter((r) => wanted === "all" ? true
        : wanted ? r.status === wanted
        : r.status === "pending" || r.status === "processing");
      const jobs = [];
      for (const r of filtered.slice(0, args.limit ?? 20)) {
        let refLabels: string[] = [];
        try {
          refLabels = (JSON.parse(r.refsMeta ?? "[]") as { code: string; label: string }[])
            .map((x) => `${x.code}: ${x.label}`);
        } catch { /* empty */ }
        jobs.push({
          id: r.id, user: r.createdBy, projectId: r.projectId,
          projectName: r.projectName, createdAt: r.createdAt.getTime(),
          status: r.status, refLabels,
          queuePosition: r.status === "pending" ? await queuePositionFor(ctx, r.id) : 0,
        });
      }
      return { ok: true, error: null, jobs };
    },
  }),
  getRenderJob: defineAction({
    description: "Owner only: returns one bridge render job's full pack for pickup — snapshot + labelled reference images (base64), mapping prompt, camera and scene info. Image-edit only; never text-to-image.",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({
      ok: z.boolean(), error: z.string().nullable(),
      job: z.object({
        id: z.string(), user: z.string(), projectId: z.string().nullable(),
        projectName: z.string().nullable(), createdAt: z.number(),
        status: z.string(), prompt: z.string(),
        snapshot: z.object({
          label: z.string(), mime: z.string(), dataBase64: z.string(),
        }),
        references: z.array(z.object({
          code: z.string(), label: z.string(), objectName: z.string(),
          mime: z.string(), dataBase64: z.string(),
        })),
        camera: z.string().nullable(), sceneSummary: z.string().nullable(),
      }).nullable(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { ok: false, error: "Only the owner can fetch a render pack.", job: null };
      await expireStaleBridgeJobs(ctx);
      const job = (await ctx.db<typeof schema>().select().from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, args.jobId)))[0];
      if (!job || job.provider !== "bridge") {
        return { ok: false, error: "Render job not found.", job: null };
      }
      if (!job.payload) {
        return {
          ok: false, job: null,
          error: `Render pack no longer stored (status: ${job.status}).`,
        };
      }
      const payload = JSON.parse(job.payload) as RenderPayload;
      return {
        ok: true, error: null,
        job: {
          id: job.id, user: job.createdBy, projectId: job.projectId,
          projectName: job.projectName, createdAt: job.createdAt.getTime(),
          status: job.status, prompt: payload.prompt,
          snapshot: {
            label: "Image 1 — 3D scene snapshot (layout + camera truth)",
            mime: payload.snapshotMime, dataBase64: payload.snapshotBase64,
          },
          references: payload.references.map((r, i) => ({
            code: r.code, label: `Image ${i + 2} — reference ${r.code}`,
            objectName: r.label, mime: r.mimeType, dataBase64: r.dataBase64,
          })),
          camera: job.cameraMeta, sceneSummary: job.sceneSummary,
        },
      };
    },
  }),
  claimRenderJob: defineAction({
    description: "Owner only: claims a pending bridge render job for pickup (status processing + claimedAt). If already claimed, done, failed, cancelled or expired, returns that state plainly without changing it.",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({
      ok: z.boolean(), status: z.string(),
      claimedAt: z.number().nullable(), error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { ok: false, status: "error", claimedAt: null, error: "Only the owner can claim a render job." };
      }
      await expireStaleBridgeJobs(ctx);
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, args.jobId)))[0];
      if (!job || job.provider !== "bridge") {
        return { ok: false, status: "missing", claimedAt: null, error: "Render job not found." };
      }
      if (job.status !== "pending") {
        return {
          ok: false, status: job.status,
          claimedAt: job.claimedAt?.getTime() ?? null,
          error: `Job already ${job.status} — it cannot be claimed again.`,
        };
      }
      const now = new Date();
      await db.update(schema.renderJobs).set({
        status: "processing", stage: "processing", claimedAt: now, updatedAt: now,
      }).where(and(
        eq(schema.renderJobs.id, job.id),
        eq(schema.renderJobs.status, "pending"),
      ));
      const fresh = (await db.select().from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, job.id)))[0];
      if (!fresh || fresh.status !== "processing"
        || fresh.claimedAt?.getTime() !== now.getTime()) {
        return {
          ok: false, status: fresh?.status ?? "missing",
          claimedAt: fresh?.claimedAt?.getTime() ?? null,
          error: "Another worker already claimed this job.",
        };
      }
      ctx.invalidateQueries();
      return { ok: true, status: "processing", claimedAt: now.getTime(), error: null };
    },
  }),
  submitRenderResult: defineAction({
    description: "Owner only: submits the finished render photo (image-edit result, JPEG/PNG) with its mistake-check checklist; the photo becomes visible only to the job's owner in the Render page slider, download and history.",
    request: z.object({
      jobId: z.string().min(1).max(80),
      imageBase64: z.string().min(1000).max(4_500_000),
      mime: z.enum(["image/jpeg", "image/png"]),
      checklist: z.array(z.object({
        item: z.string().min(1).max(200),
        status: z.enum(["pass", "fail", "unsure"]),
        note: z.string().max(400),
      })).min(1).max(40),
      summary: z.string().max(600).optional(),
    }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string().nullable() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { ok: false, status: "error", error: "Only the owner can submit a render result." };
      }
      if (!imageMagicOk(args.imageBase64, args.mime)) {
        return { ok: false, status: "error", error: "Result image is not a valid JPEG/PNG — please send a valid photo." };
      }
      await expireStaleBridgeJobs(ctx);
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, args.jobId)))[0];
      if (!job || job.provider !== "bridge") {
        return { ok: false, status: "missing", error: "Render job not found." };
      }
      if (job.status !== "processing" && job.status !== "pending") {
        return {
          ok: false, status: job.status,
          error: `Job already ${job.status} — result cannot be accepted.`,
        };
      }
      const items: CheckItem[] = args.checklist.map((c, i) => ({
        key: `bridge-${i + 1}`, label: c.item, status: c.status, note: c.note,
      }));
      const check = finalizeCheck(items, args.summary ?? "", 1, 1, [], null);
      await db.update(schema.renderJobs).set({
        status: "done", stage: "done",
        resultImage: args.imageBase64, resultMime: args.mime,
        checkResult: JSON.stringify(check),
        payload: null, error: null,
        completedAt: new Date(), updatedAt: new Date(),
      }).where(eq(schema.renderJobs.id, job.id));
      await pruneRenderHistory(ctx, job.createdBy, job.projectId);
      ctx.invalidateQueries();
      return { ok: true, status: "done", error: null };
    },
  }),
  failRenderJob: defineAction({
    description: "Owner only: marks a pending or processing bridge render job failed with a plain reason shown to its owner with a Retry button; the pack is kept so retry re-queues the same snapshot + references.",
    request: z.object({
      jobId: z.string().min(1).max(80),
      reason: z.string().trim().min(1).max(500),
    }),
    response: z.object({ ok: z.boolean(), status: z.string(), error: z.string().nullable() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { ok: false, status: "error", error: "Only the owner can fail a render job." };
      }
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, args.jobId)))[0];
      if (!job || job.provider !== "bridge") {
        return { ok: false, status: "missing", error: "Render job not found." };
      }
      if (job.status !== "pending" && job.status !== "processing") {
        return {
          ok: false, status: job.status,
          error: `Job already ${job.status} — it cannot be marked failed.`,
        };
      }
      await db.update(schema.renderJobs).set({
        status: "failed", stage: "failed", error: args.reason,
        updatedAt: new Date(),
      }).where(eq(schema.renderJobs.id, job.id));
      ctx.invalidateQueries();
      return { ok: true, status: "failed", error: null };
    },
  }),

};

// Render actions merged in (image-edit pipeline above).
const AllActions = { ...Actions, ...renderActions };
export { AllActions as Actions };

