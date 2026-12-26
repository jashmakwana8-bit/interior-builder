// Procedural low-poly geometry: colored triangles, feet units.
// Vertex layout: pos3 normal3 color3 (9 floats).

export type RGB = [number, number, number];

export function hexRgb(hex: string): RGB {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
export function shade(hex: string, f: number): RGB {
  const [r, g, b] = hexRgb(hex);
  return [Math.min(1, r * f), Math.min(1, g * f), Math.min(1, b * f)];
}

export class MeshBuilder {
  data: number[] = [];
  tri(a: number[], b: number[], c: number[], color: RGB) {
    const ux = b[0]! - a[0]!, uy = b[1]! - a[1]!, uz = b[2]! - a[2]!;
    const vx = c[0]! - a[0]!, vy = c[1]! - a[1]!, vz = c[2]! - a[2]!;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    for (const p of [a, b, c]) this.data.push(p[0]!, p[1]!, p[2]!, nx, ny, nz, color[0], color[1], color[2]);
  }
  quad(a: number[], b: number[], c: number[], d: number[], color: RGB) {
    this.tri(a, b, c, color); this.tri(a, c, d, color);
  }
  // Axis-aligned box centered at (cx,cy,cz). Optional rotY radians around center.
  box(cx: number, cy: number, cz: number, w: number, h: number, d: number, hex: string, rotY = 0) {
    const x0 = -w / 2, x1 = w / 2, y0 = -h / 2, y1 = h / 2, z0 = -d / 2, z1 = d / 2;
    const cos = Math.cos(rotY), sin = Math.sin(rotY);
    const P = (x: number, y: number, z: number) => [cx + x * cos + z * sin, cy + y, cz - x * sin + z * cos];
    const top = shade(hex, 1.08), side = shade(hex, 0.92), front = shade(hex, 1.0), dark = shade(hex, 0.78);
    this.quad(P(x0, y1, z1), P(x1, y1, z1), P(x1, y1, z0), P(x0, y1, z0), top); // top
    this.quad(P(x0, y0, z0), P(x1, y0, z0), P(x1, y0, z1), P(x0, y0, z1), dark); // bottom
    this.quad(P(x0, y0, z1), P(x1, y0, z1), P(x1, y1, z1), P(x0, y1, z1), front); // +z
    this.quad(P(x1, y0, z0), P(x0, y0, z0), P(x0, y1, z0), P(x1, y1, z0), dark); // -z
    this.quad(P(x1, y0, z1), P(x1, y0, z0), P(x1, y1, z0), P(x1, y1, z1), side); // +x
    this.quad(P(x0, y0, z0), P(x0, y0, z1), P(x0, y1, z1), P(x0, y1, z0), side); // -x
  }
  // Bevelled box: faces inset by r, chamfer strips on every edge, corner
  // triangles — furniture catches a highlight on its edges instead of
  // razor-sharp CG corners. Same footprint as box().
  roundBox(cx: number, cy: number, cz: number, w: number, h: number, d: number, hex: string, r = 0.06) {
    const a = w / 2, b = h / 2, c = d / 2;
    const rr = Math.max(0.005, Math.min(r, a * 0.45, b * 0.45, c * 0.45));
    const ia = a - rr, ib = b - rr, ic = c - rr;
    const top = shade(hex, 1.07), side = shade(hex, 0.93), front = shade(hex, 1.0), dark = shade(hex, 0.8);
    const P = (x: number, y: number, z: number) => [cx + x, cy + y, cz + z];
    // 6 inset faces
    this.quad(P(-ia, b, ic), P(ia, b, ic), P(ia, b, -ic), P(-ia, b, -ic), top);
    this.quad(P(-ia, -b, -ic), P(ia, -b, -ic), P(ia, -b, ic), P(-ia, -b, ic), dark);
    this.quad(P(-ia, -ib, c), P(ia, -ib, c), P(ia, ib, c), P(-ia, ib, c), front);
    this.quad(P(ia, -ib, -c), P(-ia, -ib, -c), P(-ia, ib, -c), P(ia, ib, -c), dark);
    this.quad(P(a, -ib, ic), P(a, -ib, -ic), P(a, ib, -ic), P(a, ib, ic), side);
    this.quad(P(-a, -ib, -ic), P(-a, -ib, ic), P(-a, ib, ic), P(-a, ib, -ic), side);
    // 12 chamfer edge strips
    for (const sz of [-1, 1]) {
      this.quad(P(-ia, b, sz * ic), P(ia, b, sz * ic), P(ia, ib, sz * c), P(-ia, ib, sz * c), top); // top front/back
      this.quad(P(-ia, -ib, sz * c), P(ia, -ib, sz * c), P(ia, -b, sz * ic), P(-ia, -b, sz * ic), dark); // bottom
      this.quad(P(sz * a, -ib, ic), P(sz * a, -ib, -ic), P(sz * ia, -b, -ic), P(sz * ia, -b, ic), side);
      this.quad(P(sz * ia, b, ic), P(sz * ia, b, -ic), P(sz * a, ib, -ic), P(sz * a, ib, ic), top);
      this.quad(P(sz * a, -ib, -ic), P(sz * a, ib, -ic), P(sz * ia, ib, -c), P(sz * ia, -ib, -c), dark);
      this.quad(P(sz * ia, -ib, c), P(sz * ia, ib, c), P(sz * a, ib, ic), P(sz * a, -ib, ic), front);
    }
    // 8 corner triangles
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      this.tri(P(sx * ia, sy * b, sz * ic), P(sx * a, sy * ib, sz * ic), P(sx * ia, sy * ib, sz * c),
        sy > 0 ? top : dark);
    }
  }
  // Pleated fabric panel (curtains): vertical folds via sine displacement,
  // fold shading baked per segment. Width along x, hangs from yTop to yBot.
  pleatedPanel(cx: number, yTop: number, yBot: number, cz: number, w: number, depth: number, hex: string, folds = 7) {
    const seg = Math.max(10, folds * 3);
    for (let i = 0; i < seg; i++) {
      const t0 = i / seg, t1 = (i + 1) / seg;
      const x0 = cx - w / 2 + t0 * w, x1 = cx - w / 2 + t1 * w;
      const z0 = cz + Math.sin(t0 * folds * Math.PI * 2) * depth;
      const z1 = cz + Math.sin(t1 * folds * Math.PI * 2) * depth;
      const shadeF = 0.95 + 0.08 * (0.5 + 0.5 * Math.cos(((t0 + t1) / 2) * folds * Math.PI * 2));
      const col = shade(hex, shadeF);
      // slight gather: folds pull in at the rod, flare a touch at the hem
      this.quad([x0, yBot, z0 * 1.04], [x1, yBot, z1 * 1.04], [x1, yTop, cz + (z1 - cz) * 0.72], [x0, yTop, cz + (z0 - cz) * 0.72], col);
    }
  }
  cylinder(cx: number, cy: number, cz: number, r: number, h: number, hex: string, seg = 12, rTop?: number) {
    const rt = rTop ?? r;
    const col = shade(hex, 1), top = shade(hex, 1.1);
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      const p = (a: number, rr: number, y: number) => [cx + Math.cos(a) * rr, y, cz + Math.sin(a) * rr];
      this.quad(p(a0, r, cy - h / 2), p(a1, r, cy - h / 2), p(a1, rt, cy + h / 2), p(a0, rt, cy + h / 2), col);
      this.tri([cx, cy + h / 2, cz], p(a0, rt, cy + h / 2), p(a1, rt, cy + h / 2), top);
    }
  }
  // Flat disc facing +z (round mirror / wall decor), depth along z.
  discZ(cx: number, cy: number, cz: number, r: number, depth: number, hex: string, seg = 22) {
    const col = shade(hex, 1), face = shade(hex, 1.08);
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      const p = (a: number, z: number) => [cx + Math.cos(a) * r, cy + Math.sin(a) * r, z];
      this.quad(p(a0, cz - depth / 2), p(a1, cz - depth / 2), p(a1, cz + depth / 2), p(a0, cz + depth / 2), col);
      this.tri([cx, cy, cz + depth / 2], p(a0, cz + depth / 2), p(a1, cz + depth / 2), face);
      this.tri([cx, cy, cz - depth / 2], p(a1, cz - depth / 2), p(a0, cz - depth / 2), col);
    }
  }
  sphere(cx: number, cy: number, cz: number, r: number, hex: string, squash = 1) {
    const lat = 7, lon = 10;
    const col = shade(hex, 1);
    for (let i = 0; i < lat; i++) {
      const t0 = (i / lat) * Math.PI, t1 = ((i + 1) / lat) * Math.PI;
      for (let j = 0; j < lon; j++) {
        const p0 = (j / lon) * Math.PI * 2, p1 = ((j + 1) / lon) * Math.PI * 2;
        const P = (t: number, p: number) => [
          cx + r * Math.sin(t) * Math.cos(p),
          cy + r * squash * Math.cos(t),
          cz + r * Math.sin(t) * Math.sin(p),
        ];
        this.quad(P(t0, p0), P(t0, p1), P(t1, p1), P(t1, p0), col);
      }
    }
  }
  // Horizontal cylinder along z (sofa arm roll, bolster, chair rail).
  cylinderZ(cx: number, cy: number, cz: number, r: number, len: number, hex: string, seg = 14) {
    const col = shade(hex, 1);
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      const P = (a: number, z: number) => [cx + Math.cos(a) * r, cy + Math.sin(a) * r, z];
      this.quad(P(a0, cz - len / 2), P(a1, cz - len / 2), P(a1, cz + len / 2), P(a0, cz + len / 2), col);
      this.tri([cx, cy, cz + len / 2], P(a0, cz + len / 2), P(a1, cz + len / 2), shade(hex, 1.05));
      this.tri([cx, cy, cz - len / 2], P(a1, cz - len / 2), P(a0, cz - len / 2), shade(hex, 0.85));
    }
  }
  // Horizontal cylinder along x (back roll, towel rail, handles).
  cylinderX(cx: number, cy: number, cz: number, r: number, len: number, hex: string, seg = 14) {
    const col = shade(hex, 1);
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2, a1 = ((i + 1) / seg) * Math.PI * 2;
      const P = (a: number, x: number) => [x, cy + Math.sin(a) * r, cz + Math.cos(a) * r];
      this.quad(P(a0, cx - len / 2), P(a1, cx - len / 2), P(a1, cx + len / 2), P(a0, cx + len / 2), col);
      this.tri([cx + len / 2, cy, cz], P(a0, cx + len / 2), P(a1, cx + len / 2), shade(hex, 1.05));
      this.tri([cx - len / 2, cy, cz], P(a1, cx - len / 2), P(a0, cx - len / 2), shade(hex, 0.85));
    }
  }
  /* Plump cushion: big-radius bevelled body + softer top pad + piping
     cord around the top edge + stitched seam dashes on the front.
     This is what stops sofa/bed cushions reading as plain boxes. */
  cushion(cx: number, cy: number, cz: number, w: number, h: number, d: number, hex: string, r = 0.14) {
    this.roundBox(cx, cy, cz, w, h, d, hex, Math.min(r, h * 0.48, d * 0.4));
    this.roundBox(cx, cy + h * 0.34, cz, w * 0.94, h * 0.42, d * 0.92, shadeHex(hex, 1.07), Math.min(r, h * 0.4));
    const pipe = shadeHex(hex, 0.82);
    const py = cy + h * 0.30;
    this.cylinderX(cx, py, cz + d * 0.47, 0.022, w * 0.92, pipe, 8);
    this.cylinderX(cx, py, cz - d * 0.47, 0.022, w * 0.92, pipe, 8);
    this.cylinderZ(cx - w * 0.47, py, cz, 0.022, d * 0.92, pipe, 8);
    this.cylinderZ(cx + w * 0.47, py, cz, 0.022, d * 0.92, pipe, 8);
    const stitches = Math.max(4, Math.floor(w / 0.28));
    for (let i = 0; i < stitches; i++) {
      const x = cx - w * 0.42 + (w * 0.84 / Math.max(1, stitches - 1)) * i;
      this.box(x, cy - h * 0.18, cz + d / 2 - 0.012, 0.09, 0.025, 0.025, shadeHex(hex, 0.78));
    }
  }
  // Tapered round leg (tables, chairs, sofa) — never a square post.
  leg(x: number, z: number, h: number, hex: string, rTop = 0.075, rBot = 0.05) {
    this.cylinder(x, h / 2, z, rBot, h, hex, 10, rTop);
  }
  build(): Float32Array { return new Float32Array(this.data); }
}

export type FurnitureKind = "bed" | "wardrobe" | "tvunit" | "sidetable" | "sofa" | "chair" | "desk" | "bookshelf" | "rug" | "plant" | "lamp" | "dining" | "armchair" | "wc" | "basin" | "counter" | "fridge" | "shower" | "bath" | "car"
  | "bedlamp" | "curtain" | "ceilinglight" | "fan" | "cushion" | "throw" | "wallart" | "mirror" | "coffeetable"
  | "vase" | "book" | "pendant" | "chimney" | "towelrail" | "shelf" | "jar" | "ac";

// India standard sizes (mm/304.8): queen bed 1625x2080, wardrobe 600 deep,
// sofa3 2000x900, dining6 1800x900, counter 600 deep x 860 high.
/* Default palette: warm neutral contemporary — cream/ivory, beige
   upholstery, warm wood, soft brass. No flat saturated colours. */
export const FURNITURE: { kind: FurnitureKind; name: string; w: number; d: number; h: number; color: string }[] = [
  { kind: "bed", name: "Bed (queen)", w: 5.33, d: 6.83, h: 3.58, color: "#c9b8a3" }, // h = headboard top 1092mm, upholstered beige
  { kind: "wardrobe", name: "Wardrobe", w: 5.9, d: 1.97, h: 6.9, color: "#ddd0ba" }, // ivory laminate, full-height shutters
  { kind: "tvunit", name: "TV Unit", w: 5.25, d: 1.31, h: 4.6, color: "#cbb79b" }, // low console + panelled back wall
  { kind: "sidetable", name: "Side Table", w: 1.48, d: 1.31, h: 1.8, color: "#d3c2a6" },
  { kind: "sofa", name: "Sofa 3-seat", w: 6.56, d: 2.95, h: 2.62, color: "#c4b096" }, // h = back top 800mm, seat 430mm
  { kind: "armchair", name: "Armchair", w: 2.62, d: 2.79, h: 2.62, color: "#bfae97" },
  { kind: "dining", name: "Dining table 6", w: 5.91, d: 2.95, h: 2.46, color: "#a97e56" },
  { kind: "chair", name: "Chair", w: 1.48, d: 1.64, h: 2.95, color: "#c4ae94" },
  { kind: "desk", name: "Desk", w: 3.94, d: 1.97, h: 2.46, color: "#a97e56" },
  { kind: "bookshelf", name: "Bookshelf", w: 3, d: 1.1, h: 6, color: "#8a6a4a" },
  { kind: "counter", name: "Kitchen counter", w: 6.56, d: 1.97, h: 2.82, color: "#8a6a4a" },
  { kind: "wc", name: "WC", w: 1.25, d: 2.3, h: 2.62, color: "#eef1f2" },
  { kind: "basin", name: "Basin", w: 1.8, d: 1.48, h: 2.69, color: "#eef1f2" },
  { kind: "fridge", name: "Fridge", w: 2.3, d: 2.3, h: 5.58, color: "#b8c4ce" },
  { kind: "car", name: "Car", w: 5.9, d: 14.4, h: 4.9, color: "#7a8c9c" },
  { kind: "shower", name: "Shower", w: 2.95, d: 2.95, h: 6.56, color: "#9fd2e8" },
  { kind: "bath", name: "Bath", w: 5.58, d: 2.46, h: 1.97, color: "#eef1f2" },
  { kind: "rug", name: "Rug", w: 7, d: 5, h: 0.08, color: "#d8cbb4" }, // large patterned ivory rug
  { kind: "plant", name: "Plant", w: 1.4, d: 1.4, h: 3.4, color: "#4d7050" },
  { kind: "lamp", name: "Floor Lamp", w: 1.1, d: 1.1, h: 5, color: "#e8dcc4" }, // ivory drum shade, brass stem
  // detailing pieces (real sizes; y-offset objects sit on furniture/ceiling)
  { kind: "bedlamp", name: "Bedside Lamp", w: 1.15, d: 1.15, h: 1.97, color: "#e8dcc4" }, // 600mm tall, on 550mm side table
  { kind: "curtain", name: "Curtains", w: 6, d: 1.0, h: 7.38, color: "#d6c3a3" }, // sheer + drape + pelmet, rod 150mm above 2100 head
  { kind: "ceilinglight", name: "Ceiling Light", w: 1.6, d: 1.6, h: 0.5, color: "#f2e6b8" },
  { kind: "fan", name: "Ceiling Fan", w: 4, d: 4, h: 0.95, color: "#a97e56" }, // warm wood blades + light kit
  { kind: "cushion", name: "Cushion", w: 1.31, d: 0.5, h: 1.31, color: "#bb8a6d" },
  { kind: "throw", name: "Throw / Runner", w: 5, d: 1.2, h: 0.16, color: "#c3a077" },
  { kind: "wallart", name: "Wall Frame / Art", w: 2.62, d: 0.14, h: 1.7, color: "#c9b8a3" },
  { kind: "mirror", name: "Mirror", w: 1.8, d: 0.12, h: 2.95, color: "#bcd6e2" },
  { kind: "coffeetable", name: "Coffee Table", w: 3.61, d: 1.97, h: 1.48, color: "#e9e2d2" }, // marble top 450mm, brass legs
  { kind: "vase", name: "Vase / Decor", w: 0.55, d: 0.55, h: 0.9, color: "#a08b74" },
  { kind: "book", name: "Books", w: 0.9, d: 0.65, h: 0.16, color: "#96685a" },
  { kind: "pendant", name: "Pendant Light", w: 1.5, d: 1.5, h: 2.3, color: "#b08d57" }, // brass dome
  { kind: "ac", name: "Split AC", w: 2.62, d: 0.75, h: 0.98, color: "#f0ece2" }, // wall unit, high on wall
  { kind: "chimney", name: "Kitchen Chimney", w: 2.95, d: 1.64, h: 3.3, color: "#9aa5ab" },
  { kind: "towelrail", name: "Towel Rail + Towel", w: 2, d: 0.35, h: 2.3, color: "#93a48b" },
  { kind: "shelf", name: "Wall Shelf", w: 2.62, d: 0.9, h: 0.55, color: "#8a6a4a" },
  { kind: "jar", name: "Counter Jar / Kettle", w: 0.6, d: 0.6, h: 0.85, color: "#c7d3d8" },
];

/* Built-in real-model variants per category: clicking any object offers
   these designs (geometry + finish) plus importing the designer's own
   GLB/OBJ/FBX. First entry = classic default look. */
export interface FurnitureVariant { id: string; name: string; color: string }
export const VARIANTS: Partial<Record<FurnitureKind, FurnitureVariant[]>> = {
  bedlamp: [
    { id: "drum", name: "Drum shade", color: "#e8dcc4" },
    { id: "cone", name: "Brass cone", color: "#c9a227" },
    { id: "globe", name: "Glass globe", color: "#f2ead8" },
    { id: "crystal", name: "Crystal stack", color: "#dfe8ee" },
  ],
  lamp: [
    { id: "drum", name: "Drum shade", color: "#e8dcc4" },
    { id: "cone", name: "Brass cone", color: "#c9a227" },
    { id: "globe", name: "Glass globe", color: "#f2ead8" },
    { id: "arc", name: "Arc lamp", color: "#2b2b2b" },
  ],
  bed: [
    { id: "upholstered", name: "Upholstered beige", color: "#c9b8a3" },
    { id: "slatted", name: "Wood slat panel", color: "#8a6a4a" },
    { id: "storage", name: "Storage drawers", color: "#6e5138" },
    { id: "platform", name: "Low platform", color: "#a9744f" },
  ],
  sofa: [
    { id: "fabric", name: "Beige fabric 3-seat", color: "#c4b096" },
    { id: "chesterfield", name: "Chesterfield", color: "#6b4a3a" },
    { id: "modern", name: "Modern slim-arm", color: "#5d6d7a" },
    { id: "velvet", name: "Velvet teal", color: "#2f5d5a" },
  ],
  armchair: [
    { id: "fabric", name: "Beige fabric", color: "#bfae97" },
    { id: "chesterfield", name: "Chesterfield", color: "#6b4a3a" },
    { id: "modern", name: "Modern slim-arm", color: "#5d6d7a" },
    { id: "velvet", name: "Velvet mustard", color: "#c2a15c" },
  ],
  sidetable: [
    { id: "wood", name: "Cream drawers", color: "#d3c2a6" },
    { id: "marble", name: "Marble top", color: "#e9e7e2" },
    { id: "metal", name: "Metal frame", color: "#2b2b2b" },
    { id: "rattan", name: "Rattan", color: "#c9a876" },
  ],
  coffeetable: [
    { id: "marble", name: "Marble top + brass", color: "#e9e2d2" },
    { id: "wood", name: "Wood", color: "#8a6a4a" },
    { id: "metal", name: "Metal + glass", color: "#3e4a54" },
    { id: "round", name: "Round drum", color: "#8a6a4a" },
  ],
  wardrobe: [
    { id: "hinged", name: "Ivory hinged doors", color: "#ddd0ba" },
    { id: "sliding", name: "Sliding doors", color: "#7a5c40" },
    { id: "mirror", name: "Mirror doors", color: "#bcd6e2" },
    { id: "louvered", name: "Louvered", color: "#a9744f" },
  ],
  curtain: [
    { id: "sheer", name: "Drape + sheer + pelmet", color: "#d6c3a3" },
    { id: "blackout", name: "Blackout full", color: "#7a6a58" },
    { id: "roman", name: "Roman blind", color: "#d9c7a7" },
    { id: "eyelet", name: "Eyelet full width", color: "#93a48b" },
  ],
  cushion: [
    { id: "square", name: "Square", color: "#bb8a6d" },
    { id: "round", name: "Round", color: "#c2a15c" },
    { id: "bolster", name: "Bolster roll", color: "#93a48b" },
    { id: "velvet", name: "Velvet", color: "#2f5d5a" },
  ],
  rug: [
    { id: "bordered", name: "Patterned bordered", color: "#d8cbb4" },
    { id: "plain", name: "Plain weave", color: "#cbbfa9" },
    { id: "round", name: "Round rug", color: "#b0765a" },
    { id: "striped", name: "Striped", color: "#8a7f72" },
  ],
  chair: [
    { id: "wood", name: "Wood dining", color: "#96684a" },
    { id: "upholstered", name: "Upholstered", color: "#8a7f72" },
    { id: "wishbone", name: "Wishbone", color: "#c9a876" },
    { id: "metal", name: "Metal frame", color: "#2b2b2b" },
  ],
  dining: [
    { id: "wood", name: "Wood top", color: "#8a6a4a" },
    { id: "marble", name: "Marble top", color: "#e9e7e2" },
    { id: "glass", name: "Glass top", color: "#bcd6e2" },
  ],
  desk: [
    { id: "wood", name: "Wood + drawers", color: "#8a6a4a" },
    { id: "study", name: "Study + shelf", color: "#6e5138" },
    { id: "metal", name: "Metal frame", color: "#3e4a54" },
  ],
  tvunit: [
    { id: "panel", name: "Panelled back wall", color: "#cbb79b" },
    { id: "floating", name: "Floating console", color: "#8f6f52" },
    { id: "marble", name: "Marble panel", color: "#d8d2c4" },
  ],
  plant: [
    { id: "leafy", name: "Leafy pot", color: "#4d7050" },
    { id: "palm", name: "Palm", color: "#3f7a44" },
    { id: "monstera", name: "Monstera", color: "#2f5d3a" },
    { id: "bonsai", name: "Bonsai", color: "#5d8268" },
  ],
  fan: [
    { id: "classic", name: "Wood blades + light", color: "#a97e56" },
    { id: "five", name: "5-blade wood", color: "#8a6a4a" },
    { id: "hugger", name: "Hugger no light", color: "#d8d2c4" },
  ],
  ceilinglight: [
    { id: "dome", name: "Dome diffuser", color: "#f2e6b8" },
    { id: "flush", name: "Flush disc", color: "#f7f2e7" },
    { id: "crystal", name: "Crystal drops", color: "#dfe8ee" },
  ],
  pendant: [
    { id: "cone", name: "Brass dome", color: "#b08d57" },
    { id: "globe", name: "Glass globe", color: "#f2ead8" },
    { id: "rattan", name: "Rattan shade", color: "#c9a876" },
    { id: "brass", name: "Brass dome", color: "#c9a227" },
  ],
  wallart: [
    { id: "single", name: "Brass frame", color: "#c9b8a3" },
    { id: "triptych", name: "Triptych set", color: "#b0765a" },
    { id: "abstract", name: "Abstract canvas", color: "#5d7183" },
  ],
  mirror: [
    { id: "rect", name: "Rectangle", color: "#bcd6e2" },
    { id: "round", name: "Round", color: "#cfe2ec" },
    { id: "arch", name: "Arch top", color: "#bcd6e2" },
  ],
  bookshelf: [
    { id: "open", name: "Open shelves", color: "#6e5138" },
    { id: "cabinet", name: "Cabinet bottom", color: "#8f6f52" },
    { id: "ladder", name: "Ladder shelf", color: "#a9744f" },
  ],
  counter: [
    { id: "laminate", name: "Laminate + stone", color: "#6e5138" },
    { id: "handleless", name: "Handleless gloss", color: "#5d6d7a" },
    { id: "shaker", name: "Shaker classic", color: "#93a48b" },
  ],
  throw: [
    { id: "plain", name: "Plain throw", color: "#c3a077" },
    { id: "striped", name: "Striped runner", color: "#96685a" },
    { id: "knit", name: "Chunky knit", color: "#e8e2d6" },
  ],
  vase: [
    { id: "flowers", name: "Vase + flowers", color: "#8a7a68" },
    { id: "pampas", name: "Pampas grass", color: "#d9c7a7" },
    { id: "sculpture", name: "Sculpture", color: "#3e4a54" },
  ],
  fridge: [
    { id: "steel", name: "Stainless steel", color: "#b8c4ce" },
    { id: "black", name: "Matte black", color: "#2b2b2b" },
    { id: "white", name: "White", color: "#eef1f2" },
  ],
  chimney: [
    { id: "steel", name: "Stainless", color: "#9aa5ab" },
    { id: "black", name: "Black glass", color: "#22262a" },
    { id: "curved", name: "Curved glass", color: "#bcd6e2" },
  ],
};

// Build furniture in local space: origin at floor center, front faces +z.
// w/d/h are the object's real size in feet; parts scale proportionally.
// variant selects a built-in real-model design (see VARIANTS); the
// footprint/height never change, so wall collision stays exact.
export function buildFurniture(kind: FurnitureKind, w: number, d: number, h: number, color: string, variant?: string): Float32Array {
  const b = new MeshBuilder();
  const sx = w, sz = d;
  switch (kind) {
    case "bed": {
      // Real proportions in mm, independent of h: legs/plinth 100,
      // frame top 340, mattress 180 thick sitting ON the frame,
      // mattress top 520 (1'8"), blanket top ~560, pillows on the
      // mattress. h is ONLY the headboard top (default 1092mm);
      // editing it never floats or thickens the mattress.
      const MM = 1 / 304.8;
      const headTop = Math.max(h, 760 * MM);
      const frameTop = 340 * MM, mattressTop = 520 * MM;
      // legs + inset plinth
      for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
        b.box(lx * (sx / 2 - 0.16), 50 * MM, lz * (sz / 2 - 0.16), 0.14, 100 * MM, 0.14, shadeHex(color, 0.7));
      b.box(0, 55 * MM, 0, sx * 0.9, 110 * MM, sz * 0.92, shadeHex(color, 0.78)); // plinth
      // frame/base: 100..340mm, full footprint so the base reads solid
      b.roundBox(0, (100 * MM + frameTop) / 2, 0, sx, frameTop - 100 * MM, sz, color, 0.05);
      b.box(0, frameTop - 30 * MM, sz / 2 - 0.035, sx * 0.96, 60 * MM, 0.07, shadeHex(color, 1.12)); // foot rail face
      // headboard behind the pillows, inside the footprint
      b.roundBox(0, headTop / 2, -sz / 2 + 45 * MM, sx, headTop, 90 * MM, color, 0.06);
      if (variant === "slatted") {
        const slats = Math.max(6, Math.round(sx / 0.42));
        for (let i = 0; i < slats; i++)
          b.box(-sx / 2 + (sx / slats) * (i + 0.5), headTop * 0.62, -sz / 2 + 105 * MM, sx / slats * 0.55, headTop * 0.68, 45 * MM, shadeHex(color, 1.18));
      } else if (variant === "platform") {
        b.roundBox(0, headTop - 210 * MM, -sz / 2 + 115 * MM, sx * 0.8, 200 * MM, 60 * MM, shadeHex(color, 1.25), 0.09);
        b.box(0, 28 * MM, sz / 2 - 0.02, sx * 1.0, 56 * MM, 0.04, shadeHex(color, 0.72)); // low platform lip
      } else {
        // upholstered headboard: vertical channel panels + rounded top
        // roll, beige fabric with brass piping line under the roll
        const channels = 5;
        for (let i = 0; i < channels; i++)
          b.cushion(-sx / 2 + (sx / channels) * (i + 0.5), headTop - 235 * MM, -sz / 2 + 130 * MM,
            sx / channels - 0.035, 400 * MM, 85 * MM, i % 2 ? "#c4b096" : "#cdbba6", 0.1);
        b.cylinderX(0, headTop - 55 * MM, -sz / 2 + 95 * MM, 55 * MM, sx * 0.98, shadeHex(color, 1.05));
        b.box(0, headTop - 125 * MM, -sz / 2 + 178 * MM, sx * 0.96, 0.028, 0.028, "#b08d57");
      }
      if (variant === "storage") {
        for (const sgn of [-1, 1]) {
          b.box(sgn * sx * 0.25, 205 * MM, sz / 2 - 0.03, sx * 0.44, 190 * MM, 0.06, shadeHex(color, 1.14)); // drawer fronts
          b.box(sgn * sx * 0.25, 205 * MM, sz / 2 - 0.005, 0.5, 0.05, 0.05, "#2b2b2b");
        }
      }
      // mattress 340..520mm, from headboard face to near the foot
      const matZ0 = -sz / 2 + 90 * MM, matZ1 = sz / 2 - 40 * MM;
      b.roundBox(0, (frameTop + mattressTop) / 2, (matZ0 + matZ1) / 2, sx * 0.96, mattressTop - frameTop, matZ1 - matZ0, "#ece5d8", 0.09); // mattress, soft edges
      // layered bedding: upright Euro pillows against the headboard,
      // sleeping pillows in front, ivory sheet fold, taupe duvet
      const pilD = Math.min(1.35, sz * 0.22);
      const pilZ = matZ0 + pilD / 2 + 0.22;
      for (const sgn of [-1, 1])
        b.cushion(sgn * sx * 0.25, mattressTop + 300 * MM, matZ0 + 0.34, sx * 0.43, 560 * MM, 0.42, "#e9dfcd", 0.16); // Euro pillows
      b.cushion(-sx * 0.25, mattressTop + 70 * MM, pilZ, sx * 0.42, 150 * MM, pilD, "#f7f2e7", 0.18); // pillows, plump + piping
      b.cushion(sx * 0.25, mattressTop + 70 * MM, pilZ, sx * 0.42, 150 * MM, pilD, "#f7f2e7", 0.18);
      // ivory sheet band between pillows and duvet
      const sheetZ0 = matZ0 + (matZ1 - matZ0) * 0.30;
      b.roundBox(0, mattressTop + 14 * MM, (sheetZ0 + matZ1) / 2, sx * 0.97, 30 * MM, matZ1 - sheetZ0, "#f1ead9", 0.05);
      // duvet over the foot half, lying on the mattress (top ~560mm)
      const blZ0 = matZ0 + (matZ1 - matZ0) * 0.40;
      b.roundBox(0, mattressTop + 24 * MM, (blZ0 + matZ1) / 2, sx * 0.98, 50 * MM, matZ1 - blZ0, "#d9c9b4", 0.07); // warm taupe duvet
      b.roundBox(0, mattressTop + 54 * MM, blZ0 + 0.16, sx * 0.98, 34 * MM, 0.34, "#e6dac6", 0.06); // folded duvet edge
      // duvet drape over both sides + foot, quilt stitch lines on top
      for (const sgn of [-1, 1])
        b.roundBox(sgn * (sx * 0.49 - 0.03), mattressTop - 60 * MM, (blZ0 + matZ1) / 2, 0.07, 190 * MM, matZ1 - blZ0, "#cbb99f", 0.03);
      b.roundBox(0, mattressTop - 60 * MM, matZ1 - 0.03, sx * 0.96, 190 * MM, 0.07, "#cbb99f", 0.03);
      for (let i = 1; i <= 3; i++)
        b.box(0, mattressTop + 50 * MM, blZ0 + (matZ1 - blZ0) * (i / 4), sx * 0.94, 0.018, 0.035, "#b8a284");
      // clay runner across the foot (layered throw look)
      b.roundBox(0, mattressTop + 58 * MM, matZ1 - 0.55, sx * 0.99, 26 * MM, 0.85, "#bb8a6d", 0.05);
      break;
    }
    case "wardrobe": {
      // doors/handles stay inside the footprint so flush-to-wall is exact
      b.roundBox(0, h / 2, -0.03, sx, h, sz - 0.06, variant === "mirror" ? "#6e5138" : color, 0.035);
      if (variant === "sliding") {
        for (let i = 0; i < 2; i++) {
          const dw = sx / 2, cx = -sx / 2 + dw * (i + 0.5);
          b.box(cx, h * 0.47, sz / 2 - 0.035 - i * 0.035, dw - 0.04, h * 0.9, 0.05, shadeHex(color, i ? 1.1 : 0.96));
          b.box(cx + (i ? -dw / 2 + 0.14 : dw / 2 - 0.14), h * 0.47, sz / 2 - 0.02, 0.05, h * 0.3, 0.04, "#b8bcc0");
        }
        b.box(0, h * 0.945, sz / 2 - 0.04, sx, 0.07, 0.08, "#8b9bab"); // sliding track
        break;
      }
      const doors = Math.max(2, Math.round(sx / 1.6));
      for (let i = 0; i < doors; i++) {
        const dw = sx / doors;
        const cx = -sx / 2 + dw * (i + 0.5);
        if (variant === "mirror") {
          b.box(cx, h * 0.42, sz / 2 - 0.03, dw - 0.09, h * 0.78, 0.05, "#cfe2ec");
          b.box(cx - dw * 0.14, h * 0.55, sz / 2 - 0.005, dw * 0.3, h * 0.5, 0.02, "#eef6fa");
        } else if (variant === "louvered") {
          b.roundBox(cx, h * 0.42, sz / 2 - 0.045, dw - 0.09, h * 0.78, 0.04, shadeHex(color, 0.95), 0.02);
          const slats = Math.floor(h * 0.78 / 0.22);
          for (let s = 0; s < slats; s++)
            b.box(cx, h * 0.42 - h * 0.36 + s * 0.22, sz / 2 - 0.02, dw - 0.2, 0.07, 0.03, shadeHex(color, 1.16));
        } else {
          // full-height clean shutters with a slim moulding frame
          b.roundBox(cx, h * 0.49, sz / 2 - 0.03, dw - 0.07, h * 0.93, 0.06, shadeHex(color, 1.0), 0.02);
          const fw = dw - 0.34, fh = h * 0.80, fy = h * 0.49;
          b.box(cx, fy + fh / 2, sz / 2 - 0.004, fw, 0.045, 0.025, shadeHex(color, 0.7));
          b.box(cx, fy - fh / 2, sz / 2 - 0.004, fw, 0.045, 0.025, shadeHex(color, 0.7));
          b.box(cx - fw / 2, fy, sz / 2 - 0.004, 0.045, fh, 0.025, shadeHex(color, 0.7));
          b.box(cx + fw / 2, fy, sz / 2 - 0.004, 0.045, fh, 0.025, shadeHex(color, 0.7));
        }
        // long brass handle
        b.box(cx + (i % 2 === 0 ? dw / 2 - 0.15 : -dw / 2 + 0.15), h * 0.47, sz / 2 - 0.02, 0.05, h * 0.34, 0.05, "#b08d57");
      }
      b.roundBox(0, h - 0.04, 0, sx + 0.02, 0.08, sz - 0.02, shadeHex(color, 0.9), 0.03); // slim cornice
      b.box(0, 0.06, sz / 2 - 0.05, sx - 0.06, 0.12, 0.05, shadeHex(color, 0.7)); // plinth shadow line
      break;
    }
    case "tvunit": {
      if (variant === "floating") {
        b.box(0, h * 0.24, 0, sx, h * 0.26, sz, color);
        b.box(0, h * 0.24, sz / 2 - 0.025, sx * 0.46, h * 0.2, 0.05, shadeHex(color, 1.12));
        b.box(sx * 0.26, h * 0.24, sz / 2 - 0.025, sx * 0.46, h * 0.2, 0.05, shadeHex(color, 0.9));
        b.box(0, h * 0.68, -sz / 2 + 0.16, sx * 0.86, h * 0.58, 0.12, "#14181c");
        b.box(0, h * 0.68, -sz / 2 + 0.23, sx * 0.8, h * 0.52, 0.02, "#232a30");
        break;
      }
      // low console with drawer fronts + brass pulls
      b.roundBox(0, h * 0.16, 0, sx, h * 0.32, sz, variant === "marble" ? "#8a6a4a" : color, 0.03);
      b.box(-sx * 0.26, h * 0.16, sz / 2 - 0.025, sx * 0.46, h * 0.24, 0.05, shadeHex(color, 1.1));
      b.box(sx * 0.26, h * 0.16, sz / 2 - 0.025, sx * 0.46, h * 0.24, 0.05, shadeHex(color, 0.96));
      for (const sgn of [-1, 1]) b.box(sgn * sx * 0.26, h * 0.245, sz / 2 - 0.005, 0.55, 0.045, 0.04, "#b08d57");
      b.box(0, h * 0.335, 0, sx * 1.0, 0.05, sz * 1.0, "#e9e2d2"); // stone top
      // panelled back wall: ivory panel, moulding frames, warm LED
      // backlight strip glowing behind/above the TV
      b.box(0, h * 0.52, -sz / 2 + 0.08, sx * 0.99, h * 0.96, 0.07, variant === "marble" ? color : "#e6dbc6");
      for (const sgn of [-1, 1]) {
        const fx = sgn * sx * 0.44, fw2 = sx * 0.13, fh2 = h * 0.82, fy2 = h * 0.52;
        b.box(fx, fy2 + fh2 / 2, -sz / 2 + 0.125, fw2, 0.05, 0.03, "#c9b8a3");
        b.box(fx, fy2 - fh2 / 2, -sz / 2 + 0.125, fw2, 0.05, 0.03, "#c9b8a3");
        b.box(fx - fw2 / 2, fy2, -sz / 2 + 0.125, 0.05, fh2, 0.03, "#c9b8a3");
        b.box(fx + fw2 / 2, fy2, -sz / 2 + 0.125, 0.05, fh2, 0.03, "#c9b8a3");
      }
      b.box(0, h * 0.985, -sz / 2 + 0.14, sx * 1.0, 0.055, 0.04, "#ffdf9e"); // LED backlight
      b.box(0, h * 0.375, -sz / 2 + 0.14, sx * 1.0, 0.045, 0.04, "#ffdf9e"); // LED under panel
      b.box(0, h * 0.68, -sz / 2 + 0.2, sx * 0.86, h * 0.58, 0.12, "#14181c"); // TV
      b.box(0, h * 0.68, -sz / 2 + 0.27, sx * 0.8, h * 0.52, 0.02, "#232a30"); // screen glass
      b.box(-sx * 0.18, h * 0.72, -sz / 2 + 0.285, sx * 0.34, h * 0.4, 0.012, "#3d4a52", 0.0); // window reflection hint
      if (variant === "marble") for (let i = 0; i < 5; i++)
        b.box(-sx * 0.4 + i * sx * 0.2, h * 0.52, -sz / 2 + 0.125, 0.035, h * 0.9, 0.02, "#b8bcc0");
      break;
    }
    case "sidetable": {
      if (variant === "marble" || variant === "metal" || variant === "rattan") {
        b.cylinder(0, h - 0.06, 0, Math.min(sx, sz) * 0.48, 0.12, color, 18);
        if (variant === "metal") {
          b.cylinder(0, h * 0.48, 0, 0.05, h * 0.92, "#2b2b2b", 8);
          b.cylinder(0, 0.05, 0, Math.min(sx, sz) * 0.34, 0.1, "#2b2b2b", 14);
        } else {
          for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
            b.box(lx * (sx / 2 - 0.14), h * 0.44, lz * (sz / 2 - 0.14), 0.09, h * 0.88, 0.09, variant === "rattan" ? "#a8845a" : "#8a6a4a");
          if (variant === "rattan") b.cylinder(0, h * 0.42, 0, Math.min(sx, sz) * 0.4, h * 0.5, shadeHex(color, 0.88), 14);
        }
        break;
      }
      // two-drawer cream side table, brass knobs, tapered wood legs
      b.roundBox(0, h - 0.06, 0, sx, 0.12, sz, shadeHex(color, 1.08), 0.04); // top
      b.roundBox(0, h * 0.66, 0, sx * 0.94, h * 0.56, sz * 0.94, color, 0.05); // body
      for (const fy of [0.80, 0.52]) {
        b.roundBox(0, h * fy, sz * 0.46, sx * 0.8, h * 0.22, 0.05, shadeHex(color, 1.1), 0.02); // drawer front
        b.sphere(0, h * fy, sz * 0.5, 0.055, "#b08d57"); // brass knob
      }
      for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
        b.leg(lx * (sx / 2 - 0.12), lz * (sz / 2 - 0.12), h * 0.4, "#8a6a4a");
      break;
    }
    case "sofa": {
      // seat top 430mm, back top = h (default 800mm), arms ~620mm
      const MM = 1 / 304.8;
      const seatTop = Math.min(430 * MM, h * 0.6);
      b.roundBox(0, seatTop * 0.42, 0, sx, seatTop * 0.84, sz, color, 0.09); // soft base
      b.roundBox(0, (seatTop + h) / 2 - seatTop * 0.18, -sz / 2 + sz * 0.13, sx, h - seatTop * 0.64, sz * 0.26, shadeHex(color, 0.94), 0.1); // back, top = h
      b.cylinderX(0, h - 0.11, -sz / 2 + sz * 0.13, 0.11, sx * 0.96, shadeHex(color, 1.02)); // back top roll
      for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
        b.leg(lx * (sx / 2 - 0.24), lz * (sz / 2 - 0.24), 0.32, "#4a3826");
      const armTop = Math.min(620 * MM, h * 0.85);
      if (variant === "chesterfield") {
        for (const sgn of [-1, 1]) {
          b.roundBox(sgn * (sx / 2 - sx * 0.07), armTop / 2, 0, sx * 0.14, armTop, sz, shadeHex(color, 0.92), 0.09);
          b.roundBox(sgn * (sx / 2 - sx * 0.07), armTop - 0.02, 0, sx * 0.15, 0.24, sz * 0.96, shadeHex(color, 1.05), 0.11);
        }
        for (let i = 0; i < Math.floor(sx / 0.55); i++) for (let j = 0; j < 2; j++)
          b.sphere(-sx * 0.36 + i * 0.55, seatTop + 0.28 + j * 0.42, -sz * 0.145, 0.045, shadeHex(color, 0.68));
      } else if (variant === "modern") {
        for (const sgn of [-1, 1]) {
          b.box(sgn * (sx / 2 - sx * 0.035), armTop / 2, 0, sx * 0.07, armTop, sz, shadeHex(color, 0.9));
          b.box(sgn * (sx / 2 - 0.16), 0.09, sz / 2 - 0.16, 0.09, 0.18, 0.09, "#2b2b2b");
          b.box(sgn * (sx / 2 - 0.16), 0.09, -sz / 2 + 0.16, 0.09, 0.18, 0.09, "#2b2b2b");
        }
      } else {
        for (const sgn of [-1, 1]) {
          b.roundBox(sgn * (sx / 2 - sx * 0.07), armTop / 2, 0, sx * 0.14, armTop, sz, shadeHex(color, 0.9), 0.12);
          b.cylinderZ(sgn * (sx / 2 - sx * 0.07), armTop - 0.04, 0, sx * 0.065, sz * 0.94, shadeHex(color, 1.04)); // rolled arm top
          b.roundBox(sgn * (sx / 2 - sx * 0.07), armTop * 0.52, sz / 2 - 0.05, sx * 0.13, armTop * 0.62, 0.1, shadeHex(color, 0.96), 0.05); // arm front pad
        }
      }
      const seats = Math.max(2, Math.round(sx / 2.2));
      for (let i = 0; i < seats; i++) {
        const cw = (sx * 0.72) / seats;
        b.cushion(-sx * 0.36 + cw * (i + 0.5), seatTop - 60 * MM, sz * 0.1, cw - 0.07, 145 * MM, sz * 0.58, shadeHex(color, 1.1), 0.15); // seat cushion, top ~430
        b.cushion(-sx * 0.36 + cw * (i + 0.5), (seatTop + h) / 2, -sz * 0.23, cw - 0.07, (h - seatTop) * 0.86, sz * 0.2, shadeHex(color, 1.05), 0.16); // back cushion
      }
      // bolster rolls tucked against both arms (layered, tidy)
      for (const sgn of [-1, 1]) {
        b.cylinderZ(sgn * (sx / 2 - sx * 0.17), seatTop + 0.24, sz * 0.08, 0.24, sz * 0.52, sgn < 0 ? "#bb8a6d" : "#cbb28a");
        b.sphere(sgn * (sx / 2 - sx * 0.17), seatTop + 0.24, sz * 0.34, 0.24, sgn < 0 ? "#a87a5e" : "#bfa37c");
      }
      break;
    }
    case "chair": {
      const seatTop = Math.min(450 / 304.8, h * 0.62); // seat 450mm, back top = h (900mm)
      b.roundBox(0, seatTop - 0.08, 0, sx * 0.94, 0.16, sz * 0.92, color, 0.05);
      b.roundBox(0, (seatTop + h) / 2, -sz / 2 + 0.09, sx * 0.9, h - seatTop, 0.15, color, 0.06);
      b.cushion(0, seatTop + 0.03, sz * 0.02, sx * 0.82, 0.11, sz * 0.8, shadeHex(color, 1.18), 0.05);
      b.cylinderX(0, h - 0.07, -sz / 2 + 0.09, 0.07, sx * 0.86, shadeHex(color, 1.08)); // rounded top rail
      if (variant === "upholstered") {
        b.roundBox(0, seatTop + 0.09, sz * 0.02, sx * 0.84, 0.14, sz * 0.8, shadeHex(color, 1.22), 0.06);
        b.roundBox(0, (seatTop + h) / 2, -sz / 2 + 0.2, sx * 0.8, h - seatTop - 0.1, 0.12, shadeHex(color, 1.14), 0.06);
      } else if (variant === "wishbone") {
        b.box(0, h - 0.12, -sz / 2 + 0.09, sx * 0.92, 0.16, 0.1, shadeHex(color, 1.1));
        b.box(0, (seatTop + h) / 2, -sz / 2 + 0.14, 0.12, h - seatTop, 0.08, shadeHex(color, 0.9));
      }
      for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
        b.leg(lx * (sx / 2 - 0.13), lz * (sz / 2 - 0.13), seatTop - 0.1, shadeHex(color, 0.72));
      b.cylinderX(0, seatTop * 0.42, sz / 2 - 0.13, 0.035, sx - 0.26, shadeHex(color, 0.8), 8); // front stretcher
      break;
    }
    case "desk": {
      b.roundBox(0, h - 0.08, 0, sx, 0.16, sz, color, 0.04);
      b.roundBox(-sx / 2 + sx * 0.16, h * 0.42, 0, sx * 0.3, h * 0.8, sz * 0.9, shadeHex(color, 0.9), 0.03);
      b.box(sx / 2 - 0.09, h * 0.42, -sz / 2 + 0.09, 0.14, h * 0.84, 0.14, shadeHex(color, 0.8));
      b.box(sx / 2 - 0.09, h * 0.42, sz / 2 - 0.09, 0.14, h * 0.84, 0.14, shadeHex(color, 0.8));
      b.box(sx * 0.12, h + 0.55, -sz * 0.22, 1.7, 1.05, 0.08, "#14181c");
      b.box(sx * 0.12, h + 0.55, -sz * 0.22 + 0.05, 1.58, 0.94, 0.02, "#33566b");
      if (variant === "study") {
        b.box(-sx / 2 + 0.07, h + 0.75, -sz / 2 + 0.3, 0.12, 1.5, 0.6, shadeHex(color, 0.9));
        b.box(-sx / 2 + 0.07, h + 1.45, -sz / 2 + 0.3, 0.12, 0.1, 0.6, shadeHex(color, 0.9));
        for (let i = 0; i < 3; i++) b.box(-sx / 2 + 0.07, h + 0.35 + i * 0.45, -sz / 2 + 0.3, 0.5, 0.08, 0.55, shadeHex(color, 1.08));
      }
      break;
    }
    case "bookshelf": {
      b.box(-sx / 2 + 0.07, h / 2, 0, 0.14, h, sz, color);
      b.box(sx / 2 - 0.07, h / 2, 0, 0.14, h, sz, color);
      b.box(0, h - 0.07, 0, sx, 0.14, sz, color);
      b.box(0, h / 2, -sz / 2 + 0.05, sx, h, 0.08, shadeHex(color, 0.82));
      if (variant === "cabinet") {
        b.box(0, h * 0.16, 0, sx - 0.14, h * 0.3, sz * 0.92, shadeHex(color, 1.08));
        b.box(0, h * 0.16, sz * 0.47, 0.06, h * 0.2, 0.04, "#2b2b2b");
      }
      const shelves = 4;
      const bookCols = ["#96685a", "#5d7183", "#c2a15c", "#6d8268", "#7a6a7d", "#b0765a"];
      for (let s = 0; s < shelves; s++) {
        const y = (h / shelves) * s;
        b.box(0, y + 0.06, 0, sx - 0.14, 0.1, sz * 0.92, color);
        let bx = -sx / 2 + 0.25;
        let k = s * 3;
        while (bx < sx / 2 - 0.4) {
          const bw = 0.14 + ((k * 37) % 10) / 60;
          b.box(bx + bw / 2, y + 0.11 + h / shelves * 0.32, 0, bw, h / shelves * 0.64, sz * 0.62, bookCols[k % bookCols.length]!);
          bx += bw + 0.03; k++;
        }
      }
      break;
    }
    case "armchair": {
      const MM = 1 / 304.8;
      const seatTop = Math.min(430 * MM, h * 0.6);
      b.roundBox(0, seatTop * 0.42, 0, sx, seatTop * 0.84, sz, color, 0.09);
      b.roundBox(0, (seatTop + h) / 2 - seatTop * 0.18, -sz / 2 + sz * 0.13, sx, h - seatTop * 0.64, sz * 0.26, shadeHex(color, 0.94), 0.1);
      b.cylinderX(0, h - 0.11, -sz / 2 + sz * 0.13, 0.11, sx * 0.94, shadeHex(color, 1.02));
      for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
        b.leg(lx * (sx / 2 - 0.2), lz * (sz / 2 - 0.2), 0.32, "#4a3826");
      const armTop = Math.min(620 * MM, h * 0.85);
      if (variant === "chesterfield") {
        for (const sgn of [-1, 1]) {
          b.roundBox(sgn * (sx / 2 - sx * 0.11), armTop / 2, 0, sx * 0.22, armTop, sz, shadeHex(color, 0.92), 0.09);
          b.roundBox(sgn * (sx / 2 - sx * 0.11), armTop - 0.02, 0, sx * 0.22, 0.24, sz * 0.96, shadeHex(color, 1.05), 0.11);
        }
        for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++)
          b.sphere(-0.4 + i * 0.4, seatTop + 0.28 + j * 0.42, -sz * 0.145, 0.045, shadeHex(color, 0.68));
      } else if (variant === "modern") {
        for (const sgn of [-1, 1]) b.box(sgn * (sx / 2 - sx * 0.05), armTop / 2, 0, sx * 0.1, armTop, sz, shadeHex(color, 0.9));
      } else {
        for (const sgn of [-1, 1]) {
          b.roundBox(sgn * (sx / 2 - sx * 0.11), armTop / 2, 0, sx * 0.22, armTop, sz, shadeHex(color, 0.9), 0.12);
          b.cylinderZ(sgn * (sx / 2 - sx * 0.11), armTop - 0.04, 0, sx * 0.1, sz * 0.94, shadeHex(color, 1.04));
        }
      }
      b.cushion(0, seatTop - 60 * MM, sz * 0.1, sx * 0.56, 145 * MM, sz * 0.58, shadeHex(color, 1.1), 0.15);
      b.cushion(0, (seatTop + h) / 2, -sz * 0.23, sx * 0.56, (h - seatTop) * 0.86, sz * 0.2, shadeHex(color, 1.05), 0.16);
      break;
    }
    case "dining": {
      b.roundBox(0, h - 0.09, 0, sx, 0.18, sz, color, 0.05);
      if (variant === "marble") for (let i = 0; i < 4; i++)
        b.box(-sx * 0.36 + i * sx * 0.24, h + 0.005, (i % 2 ? -1 : 1) * sz * 0.18, sx * 0.16, 0.012, 0.035, "#b9b2a4", 0.5);
      b.box(0, h - 0.22, 0, sx * 0.9, 0.1, sz * 0.82, shadeHex(color, 0.88));
      for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
        b.leg(lx * (sx / 2 - 0.24), lz * (sz / 2 - 0.24), h - 0.2, shadeHex(color, 0.76), 0.11, 0.07);
      break;
    }
    case "wc": { // tank at back (-z), bowl faces +z
      b.box(0, h * 0.72, -sz / 2 + 0.28, sx, h * 0.56, 0.55, color);
      b.cylinder(0, h * 0.34, sz * 0.08, sx * 0.46, h * 0.68, shadeHex(color, 1.02), 14);
      b.cylinder(0, h * 0.52, sz * 0.08, sx * 0.5, 0.14, shadeHex(color, 0.94), 14);
      break;
    }
    case "basin": { // back edge -z
      b.box(0, h * 0.42, sz * 0.06, sx * 0.55, h * 0.84, sz * 0.55, shadeHex(color, 0.92));
      b.box(0, h - 0.12, 0, sx, 0.24, sz, color);
      b.cylinder(0, h - 0.02, sz * 0.05, sx * 0.3, 0.08, "#c7d3d8", 14);
      b.box(0, h + 0.35, -sz / 2 + 0.14, 0.12, 0.7, 0.12, "#9aa5ab");
      break;
    }
    case "counter": { // back -z, sink west / hob east on top
      b.roundBox(0, h * 0.46, 0, sx, h * 0.92, sz, color, 0.03);
      b.roundBox(0, h - 0.08, 0, sx, 0.16, sz, "#4a4642", 0.03); // stone worktop, top = h (860mm)
      const doors = Math.max(2, Math.round(sx / 1.8));
      for (let i = 0; i < doors; i++) {
        const dw = sx / doors;
        b.roundBox(-sx / 2 + dw * (i + 0.5), h * 0.44, sz / 2 - 0.03, dw - 0.1, h * 0.76, 0.06, shadeHex(color, variant === "handleless" ? 1.18 : 1.09), 0.02);
        b.roundBox(-sx / 2 + dw * (i + 0.5), h * 0.44, sz / 2 - 0.008, dw - 0.36, h * 0.58, 0.03, shadeHex(color, 1.0), 0.012);
        if (variant === "shaker") b.box(-sx / 2 + dw * (i + 0.5), h * 0.44, sz / 2 - 0.005, dw - 0.34, h * 0.56, 0.03, shadeHex(color, 0.92));
        if (variant !== "handleless") b.box(-sx / 2 + dw * (i + 0.5), h * 0.78, sz / 2 - 0.01, 0.42, 0.045, 0.045, "#b8bcc0");
      }
      b.box(-sx * 0.27, h - 0.02, 0, Math.min(2, sx * 0.34), 0.08, sz * 0.68, "#8fa5ad"); // sink
      b.box(sx * 0.27, h - 0.02, 0, Math.min(2, sx * 0.34), 0.08, sz * 0.72, "#22262a"); // hob
      for (const [ox, oz] of [[-0.42, -0.3], [0.42, -0.3], [-0.42, 0.3], [0.42, 0.3]] as const)
        b.cylinder(sx * 0.27 + ox, h + 0.01, oz, 0.24, 0.02, "#3a4046", 12);
      break;
    }
    case "fridge": {
      b.roundBox(0, h / 2, 0, sx, h, sz, color, 0.06);
      b.roundBox(0, h * 0.72, sz / 2 - 0.03, sx * 0.92, h * 0.5, 0.06, shadeHex(color, 1.06), 0.03);
      b.box(0, h * 0.24, sz / 2 - 0.03, sx * 0.92, h * 0.4, 0.06, shadeHex(color, 0.96));
      b.box(sx * 0.38, h * 0.62, sz / 2 - 0.035, 0.07, h * 0.3, 0.07, "#5d6d7a");
      break;
    }
    case "shower": {
      b.box(0, 0.09, 0, sx, 0.18, sz, "#cfd8dc");
      b.box(0, h * 0.52, -sz / 2 + 0.05, sx, h, 0.1, "#9fd2e8");
      b.box(-sx / 2 + 0.05, h * 0.52, 0, 0.1, h, sz, "#9fd2e8");
      b.cylinder(sx * 0.28, h * 0.94, -sz * 0.28, 0.42, 0.08, "#9aa5ab", 12);
      break;
    }
    case "bath": {
      b.roundBox(0, h * 0.5, 0, sx, h, sz, color, 0.16);
      b.roundBox(0, h * 0.84, 0, sx * 0.84, h * 0.28, sz * 0.78, "#bcd6e2", 0.12);
      break;
    }
    case "car": { // nose at -z
      b.box(0, h * 0.34, 0, sx, h * 0.42, sz, color);
      b.box(0, h * 0.72, sz * 0.04, sx * 0.86, h * 0.38, sz * 0.48, shadeHex(color, 0.82));
      b.box(0, h * 0.74, -sz * 0.16, sx * 0.8, h * 0.3, sz * 0.1, "#2e4a5a");
      b.box(0, h * 0.74, sz * 0.24, sx * 0.8, h * 0.3, sz * 0.1, "#2e4a5a");
      for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
        b.box(lx * (sx / 2 - 0.28), 0.95, lz * sz * 0.32, 0.55, 1.9, 1.9, "#1c1f22"); // wheels inside footprint
      b.box(-sx * 0.32, h * 0.42, -sz / 2 + 0.04, sx * 0.24, 0.32, 0.08, "#f2e6b8");
      b.box(sx * 0.32, h * 0.42, -sz / 2 + 0.04, sx * 0.24, 0.32, 0.08, "#f2e6b8");
      break;
    }
    case "rug": {
      if (variant === "round") {
        b.cylinder(0, 0.04, 0, Math.min(sx, sz) * 0.5, 0.08, shadeHex(color, 0.82), 24);
        b.cylinder(0, 0.085, 0, Math.min(sx, sz) * 0.42, 0.03, color, 24);
        break;
      }
      b.roundBox(0, 0.04, 0, sx, 0.08, sz, shadeHex(color, 0.78), 0.03); // outer border
      b.roundBox(0, 0.07, 0, sx * 0.93, 0.035, sz * 0.91, shadeHex(color, 0.92), 0.02); // border band
      b.roundBox(0, 0.085, 0, sx * 0.86, 0.03, sz * 0.83, color, 0.02); // ivory field
      if (variant === "striped") {
        for (let i = 0; i < 6; i++)
          b.box(-sx * 0.4 + i * sx * 0.16, 0.105, 0, sx * 0.07, 0.02, sz * 0.8, shadeHex(color, i % 2 ? 1.12 : 0.8));
      } else if (variant !== "plain") {
        // patterned medallions: diamond row in taupe/clay on the field
        const n = Math.max(2, Math.round(sx / 1.9));
        for (let i = 0; i < n; i++) {
          const mx = -sx * 0.36 + (sx * 0.72 / Math.max(1, n - 1)) * i;
          const ms = Math.min(1.15, sz * 0.34);
          b.box(mx, 0.105, 0, ms, 0.018, ms, i % 2 ? "#bb8a6d" : "#a08b74", Math.PI / 4);
          b.box(mx, 0.115, 0, ms * 0.55, 0.018, ms * 0.55, shadeHex(color, 1.06), Math.PI / 4);
        }
        for (const sgn of [-1, 1])
          b.box(0, 0.1, sgn * sz * 0.36, sx * 0.82, 0.016, 0.07, shadeHex(color, 0.8));
      }
      break;
    }
    case "plant": {
      if (variant === "palm") {
        b.cylinder(0, h * 0.13, 0, sx * 0.26, h * 0.26, "#8a6a4a", 12, sx * 0.32);
        b.cylinder(0, h * 0.55, 0, 0.07, h * 0.62, "#5a4630", 7);
        for (let i = 0; i < 7; i++) {
          const a = (i / 7) * Math.PI * 2;
          b.box(Math.cos(a) * sx * 0.3, h * 0.9, Math.sin(a) * sx * 0.3, sx * 0.62, 0.05, 0.34, shadeHex(color, 0.9 + (i % 3) * 0.14), -a);
        }
        break;
      }
      if (variant === "bonsai") {
        b.cylinder(0, h * 0.1, 0, sx * 0.42, h * 0.2, "#3e4a54", 12, sx * 0.46);
        b.cylinder(0, h * 0.38, 0, 0.11, h * 0.4, "#5a4630", 7);
        b.sphere(0, h * 0.72, 0, sx * 0.42, color, 0.62);
        b.sphere(sx * 0.3, h * 0.58, sz * 0.1, sx * 0.28, shadeHex(color, 1.15), 0.6);
        break;
      }
      b.cylinder(0, h * 0.16, 0, sx * 0.3, h * 0.32, "#e9e2d2", 12, sx * 0.36); // ivory planter
      b.cylinder(0, h * 0.33, 0, sx * 0.37, 0.07, "#b08d57", 12); // brass rim
      b.cylinder(0, h * 0.48, 0, 0.06, h * 0.4, "#5a4630", 6);
      b.sphere(0, h * 0.8, 0, sx * 0.4, color, 1.15);
      b.sphere(-sx * 0.24, h * 0.64, sz * 0.15, sx * 0.27, shadeHex(color, 1.18));
      b.sphere(sx * 0.24, h * 0.68, -sz * 0.13, sx * 0.26, shadeHex(color, 0.85));
      b.sphere(sx * 0.1, h * 0.92, sz * 0.18, sx * 0.24, shadeHex(color, 1.08));
      b.sphere(-sx * 0.14, h * 0.88, -sz * 0.2, sx * 0.22, shadeHex(color, 0.94));
      if (variant === "monstera") for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2 + 0.4;
        b.box(Math.cos(a) * sx * 0.34, h * (0.66 + (i % 2) * 0.14), Math.sin(a) * sx * 0.34, 0.62, 0.04, 0.5, shadeHex(color, 1.1), -a);
      }
      break;
    }
    case "lamp": {
      b.cylinder(0, 0.05, 0, sx * 0.34, 0.1, "#b08d57", 14);
      if (variant === "arc") {
        b.cylinder(-sx * 0.3, h * 0.42, 0, 0.045, h * 0.84, color, 8);
        b.box(0, h * 0.9, 0, sx * 0.95, 0.07, 0.07, color);
        b.cylinder(sx * 0.36, h * 0.82, 0, sx * 0.3, h * 0.16, color, 14, sx * 0.2);
        b.sphere(sx * 0.36, h * 0.74, 0, 0.1, "#fff3d6");
      } else if (variant === "globe") {
        b.cylinder(0, h * 0.4, 0, 0.045, h * 0.76, "#444444", 8);
        b.sphere(0, h * 0.86, 0, sx * 0.4, color, 0.95);
      } else if (variant === "cone") {
        b.cylinder(0, h * 0.45, 0, 0.045, h * 0.85, "#8a6a2a", 8);
        b.cylinder(0, h * 0.88, 0, sx * 0.46, h * 0.26, color, 14, sx * 0.14);
      } else {
        b.cylinder(0, h * 0.45, 0, 0.045, h * 0.85, "#b08d57", 8);
        b.cylinder(0, h * 0.88, 0, sx * 0.42, h * 0.24, color, 24, sx * 0.3);
        b.sphere(0, h * 0.8, 0, 0.11, "#ffe3a8");
      }
      break;
    }
    case "bedlamp": { // sits ON side table (object y = table top); total h ~600mm
      if (variant === "globe") {
        b.cylinder(0, 0.04, 0, sx * 0.3, 0.08, "#c9a227", 12);
        b.cylinder(0, h * 0.2, 0, 0.04, h * 0.36, "#c9a227", 8);
        b.sphere(0, h * 0.68, 0, sx * 0.42, color, 0.95);
      } else if (variant === "cone") {
        b.cylinder(0, 0.04, 0, sx * 0.3, 0.08, "#8a6a2a", 12);
        b.cylinder(0, h * 0.32, 0, 0.04, h * 0.56, "#8a6a2a", 8);
        b.cylinder(0, h * 0.78, 0, sx * 0.48, h * 0.44, color, 14, sx * 0.15);
        b.sphere(0, h * 0.64, 0, 0.09, "#fff3d6");
      } else if (variant === "crystal") {
        b.cylinder(0, 0.04, 0, sx * 0.3, 0.08, "#b8bcc0", 12);
        b.sphere(0, h * 0.24, 0, sx * 0.2, color);
        b.sphere(0, h * 0.46, 0, sx * 0.16, shadeHex(color, 1.06));
        b.cylinder(0, h * 0.78, 0, sx * 0.44, h * 0.42, "#f2ead8", 14, sx * 0.33);
        b.sphere(0, h * 0.7, 0, 0.09, "#fff3d6");
      } else {
        b.cylinder(0, 0.04, 0, sx * 0.3, 0.08, "#b08d57", 12);
        b.cylinder(0, h * 0.32, 0, 0.04, h * 0.56, "#b08d57", 8);
        b.cylinder(0, h * 0.78, 0, sx * 0.46, h * 0.44, color, 24, sx * 0.34); // ivory drum shade
        b.sphere(0, h * 0.7, 0, 0.09, "#ffe3a8");
      }
      break;
    }
    case "curtain": { // rod at top (h), two gathered panels + sheer centre
      if (variant === "roman") {
        b.box(0, h - 0.06, 0, sx, 0.12, 0.14, "#5d4a32");
        const folds = 6;
        for (let i = 0; i < folds; i++)
          b.box(0, h - 0.35 - i * (h * 0.62 / folds), 0.02 + (i % 2) * 0.05, sx * 0.94, h * 0.62 / folds * 0.92, 0.1, shadeHex(color, i % 2 ? 0.94 : 1.05));
        break;
      }
      if (variant === "blackout" || variant === "eyelet") {
        b.box(0, h - 0.05, 0, sx, 0.09, 0.09, "#5d4a32");
        b.sphere(-sx / 2 + 0.09, h - 0.05, 0, 0.09, "#c9a227");
        b.sphere(sx / 2 - 0.09, h - 0.05, 0, 0.09, "#c9a227");
        b.pleatedPanel(-sx * 0.25, h - 0.1, 0.04, 0.02, sx * 0.5, sz * 0.17, color, 6);
        b.pleatedPanel(sx * 0.25, h - 0.1, 0.04, 0.02, sx * 0.5, sz * 0.17, shadeHex(color, 0.96), 6);
        break;
      }
      // pelmet/valance across the top with brass trim line, rod behind it
      b.roundBox(0, h - 0.28, sz * 0.16, sx, 0.56, 0.16, shadeHex(color, 0.94), 0.05);
      b.box(0, h - 0.58, sz * 0.2, sx * 0.99, 0.045, 0.05, "#b08d57");
      for (let i = 0; i < Math.max(3, Math.floor(sx / 1.1)); i++)
        b.sphere(-sx / 2 + (sx / Math.max(3, Math.floor(sx / 1.1))) * (i + 0.5), h - 0.6, sz * 0.2, 0.07, shadeHex(color, 0.88));
      b.box(0, h - 0.05, 0, sx, 0.09, 0.09, "#5d4a32"); // rod
      b.sphere(-sx / 2 + 0.09, h - 0.05, 0, 0.09, "#b08d57");
      b.sphere(sx / 2 - 0.09, h - 0.05, 0, 0.09, "#b08d57");
      const pw = Math.min(1.65, sx * 0.27);
      for (const sgn of [-1, 1]) {
        // full gathered pleated drape hanging from under the pelmet
        b.pleatedPanel(sgn * (sx / 2 - pw / 2), h - 0.12, 0.03, 0.04, pw, sz * 0.2, color, 6);
        b.pleatedPanel(sgn * (sx / 2 - pw / 2), h - 0.12, 0.03, -sz * 0.1, pw * 0.9, sz * 0.14, shadeHex(color, 0.9), 6);
        b.box(sgn * (sx / 2 - pw / 2), h * 0.42, sz * 0.26, pw * 0.94, 0.12, 0.08, "#b08d57"); // brass tie-back
      }
      // sheer centre: fine pleats, bright warm white (daylight behind it)
      b.pleatedPanel(0, h - 0.12, 0.03, -sz * 0.22, Math.max(0.4, sx - pw * 1.5), sz * 0.05, "#f4ecdc", 9);
      break;
    }
    case "ceilinglight": { // object y = ceiling - h
      b.cylinder(0, h - 0.06, 0, sx * 0.2, 0.12, "#9aa5ab", 12);
      if (variant === "flush") {
        b.cylinder(0, h * 0.72, 0, sx * 0.5, h * 0.4, color, 20, sx * 0.5);
      } else if (variant === "crystal") {
        b.cylinder(0, h * 0.78, 0, sx * 0.3, h * 0.3, "#c9a227", 14);
        for (let i = 0; i < 8; i++) {
          const a = (i / 8) * Math.PI * 2;
          b.sphere(Math.cos(a) * sx * 0.36, h * 0.42, Math.sin(a) * sx * 0.36, 0.09, color);
          b.sphere(Math.cos(a + 0.4) * sx * 0.22, h * 0.24, Math.sin(a + 0.4) * sx * 0.22, 0.07, shadeHex(color, 1.06));
        }
        b.sphere(0, h * 0.14, 0, 0.11, "#fff3d6");
      } else {
        b.cylinder(0, h * 0.42, 0, sx * 0.48, h * 0.7, color, 18, sx * 0.3);
      }
      break;
    }
    case "fan": { // object y = ceiling - h; blades at bottom of h
      b.cylinder(0, h - 0.22, 0, 0.07, 0.45, "#8b9bab", 8); // downrod
      b.cylinder(0, h - 0.52, 0, 0.42, 0.24, "#6e5138", 14); // bronze motor
      if (variant !== "hugger") b.sphere(0, h - 0.72, 0, 0.28, "#ffe3a8", 0.7); // warm light kit
      const blades = variant === "five" ? 5 : 3;
      for (let i = 0; i < blades; i++) {
        const a = (i / blades) * Math.PI * 2;
        b.box(Math.cos(a) * sx * 0.27, h - 0.5, Math.sin(a) * sx * 0.27, sx * 0.46, 0.05, variant === "five" ? 0.44 : 0.62, color, -a);
      }
      break;
    }
    case "cushion": {
      if (variant === "round") {
        b.sphere(0, h / 2, 0, Math.min(sx, h) * 0.5, color, 1);
        b.sphere(0, h / 2, sz * 0.32, 0.07, shadeHex(color, 0.75));
      } else if (variant === "bolster") {
        b.roundBox(0, h * 0.3, 0, sx * 0.94, h * 0.58, sz * 1.15, color, h * 0.27);
        b.sphere(-sx * 0.47, h * 0.3, 0, h * 0.27, shadeHex(color, 0.88));
        b.sphere(sx * 0.47, h * 0.3, 0, h * 0.27, shadeHex(color, 0.88));
      } else {
        b.roundBox(0, h / 2, 0, sx, h, sz, color, Math.min(0.2, sz * 0.42)); // plump cushion
        b.roundBox(0, h / 2, sz * 0.3, sx * 0.8, h * 0.8, sz * 0.42, shadeHex(color, 1.12), Math.min(0.16, sz * 0.36));
      }
      break;
    }
    case "throw": {
      b.roundBox(0, h / 2, 0, sx, h, sz, color, 0.06);
      if (variant === "striped") {
        for (let i = 0; i < 5; i++)
          b.box(-sx * 0.4 + i * sx * 0.2, h * 0.86, 0, sx * 0.09, h * 0.4, sz * 0.86, shadeHex(color, i % 2 ? 1.28 : 0.8));
      } else {
        b.roundBox(0, h * 0.82, 0, sx * 0.94, h * 0.45, sz * 0.8, shadeHex(color, 1.13), 0.05);
      }
      break;
    }
    case "wallart": { // back at -z against wall
      if (variant === "triptych") {
        for (let i = -1; i <= 1; i++) {
          b.box(i * sx * 0.34, h / 2, 0, sx * 0.3, h * (i === 0 ? 1 : 0.82), sz, "#3e3428");
          b.box(i * sx * 0.34, h / 2, sz * 0.32, sx * 0.24, h * (i === 0 ? 0.86 : 0.68), sz * 0.4, shadeHex(color, 1 + i * 0.14));
        }
        break;
      }
      b.box(0, h / 2, 0, sx, h, sz, variant === "abstract" ? color : "#b08d57"); // brass frame
      b.box(0, h / 2, sz * 0.32, sx * 0.9, h * 0.88, sz * 0.4, "#f1ead9"); // ivory mat
      b.box(-sx * 0.14, h * 0.52, sz * 0.55, sx * 0.42, h * 0.62, 0.02, shadeHex(color, 0.92)); // warm abstract block
      b.discZ(sx * 0.2, h * 0.66, sz * 0.55, Math.min(sx, h) * 0.17, 0.02, "#bb8a6d"); // clay sun disc
      b.box(sx * 0.18, h * 0.3, sz * 0.55, sx * 0.34, 0.05, 0.02, "#b08d57");
      break;
    }
    case "mirror": {
      if (variant === "round") {
        b.discZ(0, h / 2, 0, Math.min(sx, h) * 0.5, sz, "#c9a227");
        b.discZ(0, h / 2, sz * 0.32, Math.min(sx, h) * 0.44, sz * 0.5, color);
        break;
      }
      if (variant === "arch") {
        b.box(0, h * 0.42, 0, sx, h * 0.84, sz, "#6e5138");
        b.roundBox(0, h * 0.9, 0, sx, h * 0.2, sz, "#6e5138", sx * 0.32);
        b.box(0, h * 0.42, sz * 0.3, sx * 0.88, h * 0.78, sz * 0.45, color);
        b.roundBox(0, h * 0.9, sz * 0.3, sx * 0.88, h * 0.17, sz * 0.45, color, sx * 0.28);
        break;
      }
      b.box(0, h / 2, 0, sx, h, sz, "#b08d57");
      b.box(0, h / 2, sz * 0.3, sx * 0.9, h * 0.92, sz * 0.45, color);
      b.box(-sx * 0.14, h * 0.62, sz * 0.4, sx * 0.3, h * 0.5, 0.02, "#e6f2f8");
      break;
    }
    case "coffeetable": { // top 450mm
      if (variant === "round") {
        b.cylinder(0, h * 0.5, 0, Math.min(sx, sz) * 0.48, h, color, 20, Math.min(sx, sz) * 0.44);
        b.cylinder(0, h - 0.04, 0, Math.min(sx, sz) * 0.5, 0.08, shadeHex(color, 1.12), 20);
        break;
      }
      b.roundBox(0, h - 0.07, 0, sx, 0.14, sz, color, 0.04); // marble top
      b.box(0, h - 0.17, 0, sx * 0.94, 0.05, sz * 0.9, "#b08d57"); // brass rim
      b.box(0, h * 0.3, 0, sx * 0.88, 0.08, sz * 0.82, "#8a6a4a"); // wood lower shelf
      for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
        b.leg(lx * (sx / 2 - 0.16), lz * (sz / 2 - 0.16), h - 0.12, "#b08d57", 0.06, 0.04);
      break;
    }
    case "vase": {
      if (variant === "sculpture") {
        b.box(0, h * 0.08, 0, sx * 0.8, h * 0.16, sz * 0.8, "#2b2b2b");
        b.sphere(0, h * 0.52, 0, sx * 0.42, color, 1.25);
        b.sphere(sx * 0.18, h * 0.82, 0, sx * 0.26, shadeHex(color, 1.2));
        break;
      }
      b.cylinder(0, h * 0.32, 0, sx * 0.42, h * 0.64, color, 12, sx * 0.26);
      if (variant === "pampas") {
        for (let i = -2; i <= 2; i++) b.box(i * 0.09, h * 0.82, 0, 0.07, h * 0.5, 0.07, shadeHex(color, 1.05), i * 0.06);
        break;
      }
      b.cylinder(0, h * 0.72, 0, 0.035, h * 0.4, "#4d7a52", 6);
      b.sphere(0, h * 0.94, 0, sx * 0.34, "#c09a8e");
      b.sphere(sx * 0.24, h * 0.84, sz * 0.1, sx * 0.24, "#d9b98a");
      break;
    }
    case "book": {
      b.box(0, h * 0.3, 0, sx, h * 0.6, sz, color);
      b.box(sx * 0.02, h * 0.78, 0, sx * 0.82, h * 0.45, sz * 0.82, "#3f6d8e", 0.12);
      break;
    }
    case "pendant": { // object y = ceiling - h; shade at bottom
      b.cylinder(0, h - h * 0.3, 0, 0.035, h * 0.6, "#222222", 6); // cord
      if (variant === "globe") {
        b.sphere(0, h * 0.24, 0, sx * 0.42, color, 0.95);
      } else if (variant === "rattan") {
        b.cylinder(0, h * 0.24, 0, sx * 0.5, h * 0.46, color, 14, sx * 0.2);
        for (let i = 0; i < 3; i++) b.cylinder(0, h * (0.1 + i * 0.14), 0, sx * (0.5 - i * 0.09), 0.035, shadeHex(color, 0.82), 14);
        b.sphere(0, h * 0.1, 0, 0.13, "#fff3d6");
      } else {
        b.cylinder(0, h * 0.22, 0, sx * 0.48, h * 0.42, color, 16, sx * 0.16); // shade
        b.sphere(0, h * 0.1, 0, 0.13, "#fff3d6");
      }
      break;
    }
    case "chimney": { // object y set so hood bottom ~1900mm, duct to ceiling
      if (variant === "curved") {
        b.cylinder(0, 0.42, -sz * 0.1, sx * 0.5, 0.84, color, 16, sx * 0.34);
        b.box(0, (h + 0.84) / 2, -sz * 0.14, sx * 0.42, h - 0.84, sz * 0.55, "#9aa5ab");
        break;
      }
      b.box(0, 0.42, 0, sx, 0.84, sz, color); // hood canopy
      b.box(0, 0.1, sz * 0.18, sx * 0.86, 0.2, sz * 0.6, shadeHex(color, 0.8)); // filter
      b.box(0, (h + 0.84) / 2, -sz * 0.14, sx * 0.42, h - 0.84, sz * 0.55, shadeHex(color, 1.06)); // duct
      break;
    }
    case "towelrail": { // back at -z; towel hangs from rail at top
      b.box(0, h - 0.06, sz * 0.1, sx, 0.09, 0.09, "#c7d3d8");
      b.box(-sx * 0.18, h * 0.52, sz * 0.16, sx * 0.52, h * 0.9, 0.1, color);
      b.box(-sx * 0.18, h * 0.16, sz * 0.2, sx * 0.52, h * 0.14, 0.12, shadeHex(color, 1.2));
      b.box(sx * 0.32, h * 0.66, sz * 0.16, sx * 0.3, h * 0.62, 0.1, shadeHex(color, 1.25));
      break;
    }
    case "shelf": {
      b.box(0, 0.06, 0, sx, 0.12, sz, color);
      b.box(0, h - 0.06, 0, sx, 0.12, sz, color);
      const cols = ["#96685a", "#5d7183", "#c2a15c", "#6d8268"];
      for (let i = 0; i < 4; i++)
        b.box(-sx / 2 + 0.3 + i * 0.3, h * 0.42, 0, 0.2, h * 0.62, sz * 0.6, cols[i % 4]!);
      b.cylinder(sx * 0.34, h * 0.34, 0, 0.2, h * 0.5, "#a85f3d", 10);
      b.sphere(sx * 0.34, h * 0.72, 0, 0.26, "#3f7a44");
      break;
    }
    case "jar": {
      b.cylinder(0, h * 0.42, 0, sx * 0.44, h * 0.84, color, 12);
      b.cylinder(0, h * 0.92, 0, sx * 0.36, h * 0.16, "#6e5138", 12);
      break;
    }
    case "ac": { // split AC indoor unit: back at -z against the wall
      b.roundBox(0, h / 2, 0, sx, h, sz, color, 0.09);
      b.box(0, h * 0.78, sz / 2 - 0.02, sx * 0.92, 0.05, 0.04, shadeHex(color, 0.88)); // top vent line
      b.box(0, h * 0.3, sz / 2 - 0.03, sx * 0.9, h * 0.34, 0.05, shadeHex(color, 0.94)); // louvre panel
      for (let i = 0; i < 3; i++)
        b.box(0, h * (0.2 + i * 0.1), sz / 2 - 0.005, sx * 0.86, 0.035, 0.03, shadeHex(color, 0.78));
      b.box(sx * 0.36, h * 0.52, sz / 2 - 0.01, 0.34, 0.16, 0.03, "#2e3a42"); // display
      b.sphere(sx * 0.36, h * 0.52, sz / 2 + 0.01, 0.035, "#7fd4a8"); // power light
      break;
    }
  }
  return b.build();
}

export function shadeHex(hex: string, f: number): string {
  const [r, g, b] = hexRgb(hex);
  const to = (v: number) => Math.round(Math.min(1, v * f) * 255).toString(16).padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`;
}

// Unit cube edges for selection outline / line drawing (pos3 color3 via shader flag)
export function boxEdges(): Float32Array {
  const c: number[][] = [];
  for (const x of [-0.5, 0.5]) for (const y of [0, 1]) for (const z of [-0.5, 0.5]) c.push([x, y, z]);
  const idx = [0, 1, 1, 3, 3, 2, 2, 0, 4, 5, 5, 7, 7, 6, 6, 4, 0, 4, 1, 5, 2, 6, 3, 7];
  const out: number[] = [];
  for (const i of idx) { const p = c[i]!; out.push(p[0]!, p[1]!, p[2]!, 0, 1, 0, 0.13, 0.83, 0.93); }
  return new Float32Array(out);
}

export function planeGeom(): Float32Array {
  const b = new MeshBuilder();
  b.quad([-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 0, -0.5], [-0.5, 0, -0.5], [0, 0, 0]);
  return b.build();
}

/* ================= plan-shape polygons =================
   A floor plan is NOT always a rectangle: L-shape, cut corner, angled
   wall, offset. The boundary polygon (feet, x east, z south) drives
   the floor slab, ceiling and export so the 3D shape matches the plan
   outline instead of its bounding rectangle. */
export interface Pt2 { x: number; z: number }

export function polygonArea(pts: Pt2[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!, q = pts[(i + 1) % pts.length]!;
    a += p.x * q.z - q.x * p.z;
  }
  return a / 2;
}

export function pointInPolygon(pt: Pt2, poly: Pt2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if ((a.z > pt.z) !== (b.z > pt.z)) {
      const xAt = a.x + ((pt.z - a.z) / (b.z - a.z)) * (b.x - a.x);
      if (pt.x < xAt) inside = !inside;
    }
  }
  return inside;
}

function cleanPolygon(pts: Pt2[]): Pt2[] {
  const out: Pt2[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.z - last.z) > 1e-6) out.push({ x: p.x, z: p.z });
  }
  while (out.length > 1) {
    const a = out[0]!, b = out[out.length - 1]!;
    if (Math.hypot(a.x - b.x, a.z - b.z) > 1e-6) break;
    out.pop();
  }
  // drop collinear points
  let changed = true;
  while (changed && out.length > 3) {
    changed = false;
    for (let i = 0; i < out.length; i++) {
      const a = out[(i + out.length - 1) % out.length]!;
      const b = out[i]!;
      const c = out[(i + 1) % out.length]!;
      const cross = (b.x - a.x) * (c.z - b.z) - (b.z - a.z) * (c.x - b.x);
      const dot = (b.x - a.x) * (c.x - b.x) + (b.z - a.z) * (c.z - b.z);
      if (Math.abs(cross) < 1e-7 && dot >= 0) { out.splice(i, 1); changed = true; break; }
    }
  }
  return out;
}

/** Ear-clipping triangulation of a simple polygon. Returns index
    triples into the cleaned polygon (also returned). */
export function triangulatePolygon(input: Pt2[]): { pts: Pt2[]; tris: [number, number, number][] } {
  const pts = cleanPolygon(input);
  if (pts.length < 3) return { pts, tris: [] };
  const idx = pts.map((_, i) => i);
  if (polygonArea(pts) < 0) idx.reverse();
  const tris: [number, number, number][] = [];
  const cross = (a: Pt2, b: Pt2, c: Pt2) =>
    (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
  const inTri = (p: Pt2, a: Pt2, b: Pt2, c: Pt2) => {
    const d1 = cross(a, b, p), d2 = cross(b, c, p), d3 = cross(c, a, p);
    const neg = d1 < -1e-9 || d2 < -1e-9 || d3 < -1e-9;
    const pos = d1 > 1e-9 || d2 > 1e-9 || d3 > 1e-9;
    return !(neg && pos);
  };
  let guard = 0;
  while (idx.length > 3 && guard++ < 10000) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length]!;
      const ib = idx[i]!;
      const ic = idx[(i + 1) % idx.length]!;
      const a = pts[ia]!, b = pts[ib]!, c = pts[ic]!;
      if (cross(a, b, c) <= 1e-9) continue; // reflex or collinear
      let ear = true;
      for (const j of idx) {
        if (j === ia || j === ib || j === ic) continue;
        if (inTri(pts[j]!, a, b, c)) { ear = false; break; }
      }
      if (!ear) continue;
      tris.push([ia, ib, ic]);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (idx.length === 3) tris.push([idx[0]!, idx[1]!, idx[2]!]);
  return { pts, tris };
}

/** Flat polygon face at height y (normal up when up=true). */
export function polygonFlat(b: MeshBuilder, poly: Pt2[], y: number, hex: string, up = true) {
  const { pts, tris } = triangulatePolygon(poly);
  const col = shade(hex, up ? 1.05 : 0.96);
  for (const [ia, ib, ic] of tris) {
    const a = pts[ia]!, bb = pts[ib]!, c = pts[ic]!;
    // normal of (a,b,c) in x-right/z-south coords: y = (b-a) x (c-a) z-x
    const ny = (bb.z - a.z) * (c.x - a.x) - (bb.x - a.x) * (c.z - a.z);
    const flip = up ? ny < 0 : ny > 0;
    if (flip) b.tri([a.x, y, a.z], [c.x, y, c.z], [bb.x, y, bb.z], col);
    else b.tri([a.x, y, a.z], [bb.x, y, bb.z], [c.x, y, c.z], col);
  }
}

/** Solid prism from a plan polygon between y0 and y1 (floor slab /
    ceiling slab) — exact plan outline, never the bounding rectangle. */
export function polygonPrism(b: MeshBuilder, poly: Pt2[], y0: number, y1: number, hex: string) {
  const { pts } = triangulatePolygon(poly);
  if (pts.length < 3) return;
  polygonFlat(b, pts, y1, hex, true);
  polygonFlat(b, pts, y0, shadeHex(hex, 0.72), false);
  const side = shade(hex, 0.88);
  const area = polygonArea(pts);
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!, c = pts[(i + 1) % pts.length]!;
    if (area >= 0) b.quad([a.x, y0, a.z], [c.x, y0, c.z], [c.x, y1, c.z], [a.x, y1, a.z], side);
    else b.quad([c.x, y0, c.z], [a.x, y0, a.z], [a.x, y1, a.z], [c.x, y1, c.z], side);
  }
}
