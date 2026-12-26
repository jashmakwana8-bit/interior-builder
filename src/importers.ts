// Client-side 3D file importers: GLB (glTF binary), OBJ, FBX (ASCII + binary).
// Output: non-indexed colored triangles in the file's own units, Y-up,
// origin moved so bbox center-x/z = 0 and floor y = 0. Caller confirms real size.

export interface ImportedMesh {
  data: Float32Array; // pos3 normal3 color3
  size: [number, number, number]; // raw units w,h,d
  triangles: number;
  format: string;
  note?: string;
}

type Tri = { p: number[][]; c: [number, number, number] };

function finish(tris: Tri[], format: string, note?: string): ImportedMesh {
  if (!tris.length) throw new Error("No triangles found in this file.");
  let minX = 1e9, minY = 1e9, minZ = 1e9, maxX = -1e9, maxY = -1e9, maxZ = -1e9;
  for (const t of tris) for (const p of t.p) {
    minX = Math.min(minX, p[0]!); maxX = Math.max(maxX, p[0]!);
    minY = Math.min(minY, p[1]!); maxY = Math.max(maxY, p[1]!);
    minZ = Math.min(minZ, p[2]!); maxZ = Math.max(maxZ, p[2]!);
  }
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  const out = new Float32Array(tris.length * 27);
  let o = 0;
  for (const t of tris) {
    const pts = t.p.map((p) => [p[0]! - cx, p[1]! - minY, p[2]! - cz]);
    const [a, b, c] = [pts[0]!, pts[1]!, pts[2]!];
    const ux = b[0]! - a[0]!, uy = b[1]! - a[1]!, uz = b[2]! - a[2]!;
    const vx = c[0]! - a[0]!, vy = c[1]! - a[1]!, vz = c[2]! - a[2]!;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    for (const p of pts) {
      out[o++] = p[0]!; out[o++] = p[1]!; out[o++] = p[2]!;
      out[o++] = nx; out[o++] = ny; out[o++] = nz;
      out[o++] = t.c[0]; out[o++] = t.c[1]; out[o++] = t.c[2];
    }
  }
  return {
    data: out,
    size: [maxX - minX, maxY - minY, maxZ - minZ],
    triangles: tris.length,
    format,
    note,
  };
}

const DEFAULT_COLOR: [number, number, number] = [0.72, 0.62, 0.52];

// ---------------- GLB ----------------
export function parseGLB(buf: ArrayBuffer): ImportedMesh {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error("Not a GLB file.");
  let offset = 12;
  let json: any = null;
  let bin: ArrayBuffer | null = null;
  while (offset < buf.byteLength) {
    const len = dv.getUint32(offset, true);
    const type = dv.getUint32(offset + 4, true);
    const chunk = buf.slice(offset + 8, offset + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk));
    else if (type === 0x004e4942) bin = chunk;
    offset += 8 + len;
  }
  if (!json) throw new Error("GLB has no JSON chunk.");
  if (!bin) throw new Error("GLB has no embedded geometry buffer (external .bin not supported in V1 — export as single GLB).");

  const accessorData = (idx: number): { arr: ArrayLike<number>; itemSize: number; count: number } => {
    const acc = json.accessors[idx];
    const view = json.bufferViews[acc.bufferView];
    const compSize = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[acc.componentType as number] ?? 4;
    const itemSize = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[acc.type as string] ?? 1;
    const byteOffset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const stride = view.byteStride ?? compSize * itemSize;
    const total = acc.count * itemSize;
    const out = new Float64Array(total);
    const bdv = new DataView(bin!);
    for (let i = 0; i < acc.count; i++) {
      for (let k = 0; k < itemSize; k++) {
        const at = byteOffset + i * stride + k * compSize;
        out[i * itemSize + k] =
          acc.componentType === 5126 ? bdv.getFloat32(at, true) :
          acc.componentType === 5125 ? bdv.getUint32(at, true) :
          acc.componentType === 5123 ? bdv.getUint16(at, true) :
          acc.componentType === 5121 ? bdv.getUint8(at) :
          acc.componentType === 5122 ? bdv.getInt16(at, true) : bdv.getInt8(at);
      }
    }
    if (acc.normalized) {
      const max = acc.componentType === 5121 ? 255 : acc.componentType === 5123 ? 65535 : 1;
      for (let i = 0; i < total; i++) out[i] = out[i]! / max;
    }
    return { arr: out, itemSize, count: acc.count };
  };

  // node world matrices (column-major 4x4, simple)
  type M = number[];
  const ident = (): M => [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
  const mul = (a: M, b: M): M => {
    const o = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r]! * b[c * 4 + k]!;
      o[c * 4 + r] = s;
    }
    return o;
  };
  const nodeMatrix = (node: any): M => {
    if (node.matrix) return node.matrix.slice();
    const t = node.translation ?? [0, 0, 0];
    const q = node.rotation ?? [0, 0, 0, 1];
    const s = node.scale ?? [1, 1, 1];
    const [x, y, z, w] = q;
    const r: M = [
      1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0,
      2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0,
      2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0,
      0, 0, 0, 1,
    ];
    const sc: M = [s[0],0,0,0, 0,s[1],0,0, 0,0,s[2],0, t[0],t[1],t[2],1];
    return mul(sc, r);
  };
  const apply = (m: M, p: number[]): number[] => [
    m[0]! * p[0]! + m[4]! * p[1]! + m[8]! * p[2]! + m[12]!,
    m[1]! * p[0]! + m[5]! * p[1]! + m[9]! * p[2]! + m[13]!,
    m[2]! * p[0]! + m[6]! * p[1]! + m[10]! * p[2]! + m[14]!,
  ];

  const tris: Tri[] = [];
  const scene = json.scenes?.[json.scene ?? 0];
  const roots: number[] = scene?.nodes ?? (json.nodes ?? []).map((_: any, i: number) => i);
  const visit = (nodeIdx: number, parent: M) => {
    const node = json.nodes[nodeIdx];
    if (!node) return;
    const world = mul(parent, nodeMatrix(node));
    if (node.mesh !== undefined) {
      const mesh = json.meshes[node.mesh];
      for (const prim of mesh.primitives ?? []) {
        if (prim.mode !== undefined && prim.mode !== 4) continue;
        const pos = accessorData(prim.attributes.POSITION);
        const colAttr = prim.attributes.COLOR_0 !== undefined ? accessorData(prim.attributes.COLOR_0) : null;
        let matColor: [number, number, number] = DEFAULT_COLOR;
        if (prim.material !== undefined) {
          const f = json.materials?.[prim.material]?.pbrMetallicRoughness?.baseColorFactor;
          if (f) matColor = [f[0], f[1], f[2]];
        }
        const idx = prim.indices !== undefined
          ? accessorData(prim.indices).arr
          : Array.from({ length: pos.count }, (_, i) => i);
        for (let i = 0; i + 2 < idx.length; i += 3) {
          const pts: number[][] = [];
          let c = matColor;
          for (let k = 0; k < 3; k++) {
            const vi = idx[i + k]!;
            pts.push(apply(world, [pos.arr[vi * 3]!, pos.arr[vi * 3 + 1]!, pos.arr[vi * 3 + 2]!]));
            if (colAttr && k === 0) {
              const isz = colAttr.itemSize;
              c = [colAttr.arr[vi * isz]! * matColor[0], colAttr.arr[vi * isz + 1]! * matColor[1], colAttr.arr[vi * isz + 2]! * matColor[2]];
            }
          }
          tris.push({ p: pts, c });
          if (tris.length > 400000) throw new Error("Model too heavy for V1 editor (over 400k triangles). Decimate it first — heavy models are the main cause of lag.");
        }
      }
    }
    for (const child of node.children ?? []) visit(child, world);
  };
  for (const r of roots) visit(r, ident());
  return finish(tris, "GLB");
}

// ---------------- OBJ ----------------
export function parseOBJ(text: string): ImportedMesh {
  const verts: number[][] = [];
  const tris: Tri[] = [];
  let color: [number, number, number] = DEFAULT_COLOR;
  const palette: [number, number, number][] = [
    [0.72, 0.62, 0.52], [0.55, 0.45, 0.38], [0.45, 0.52, 0.58], [0.62, 0.5, 0.42], [0.5, 0.58, 0.48],
  ];
  let matIdx = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("v ")) {
      const p = line.split(/\s+/).slice(1).map(Number);
      verts.push([p[0] ?? 0, p[1] ?? 0, p[2] ?? 0]);
    } else if (line.startsWith("usemtl")) {
      color = palette[matIdx++ % palette.length]!;
    } else if (line.startsWith("f ")) {
      const idx = line.split(/\s+/).slice(1).map((tok) => {
        const n = parseInt(tok.split("/")[0]!, 10);
        return n < 0 ? verts.length + n : n - 1;
      }).filter((n) => Number.isFinite(n) && verts[n]);
      for (let i = 1; i + 1 < idx.length; i++) {
        tris.push({ p: [verts[idx[0]!]!, verts[idx[i]!]!, verts[idx[i + 1]!]!], c: color });
      }
      if (tris.length > 400000) throw new Error("Model too heavy for V1 editor (over 400k triangles).");
    }
  }
  return finish(tris, "OBJ", "OBJ carries no units or embedded textures in V1 — confirm the real size below; colors are approximate.");
}

// ---------------- FBX ----------------
// Supports ASCII FBX fully for geometry, and binary FBX geometry nodes
// (Vertices + PolygonVertexIndex, zlib arrays). Materials/textures and
// V-Ray/Corona shading do not survive FBX — that is a format limit, shown in UI.
export async function parseFBX(buf: ArrayBuffer): Promise<ImportedMesh> {
  const head = new TextDecoder().decode(buf.slice(0, 32));
  if (head.startsWith("Kaydara FBX Binary")) return parseFBXBinary(buf);
  return parseFBXAscii(new TextDecoder().decode(buf));
}

function fbxTris(verts: number[], polyIdx: number[], upAxis: number): Tri[] {
  // FBX is usually Y-up or Z-up (3ds Max). Convert to Y-up: if Z-up, (x, z, -y).
  const conv = (i: number): number[] => {
    const x = verts[i * 3]!, y = verts[i * 3 + 1]!, z = verts[i * 3 + 2]!;
    return upAxis === 2 ? [x, z, -y] : [x, y, z];
  };
  const tris: Tri[] = [];
  let poly: number[] = [];
  for (const raw of polyIdx) {
    const end = raw < 0;
    poly.push(end ? -raw - 1 : raw);
    if (end) {
      for (let i = 1; i + 1 < poly.length; i++) {
        tris.push({ p: [conv(poly[0]!), conv(poly[i]!), conv(poly[i + 1]!)], c: DEFAULT_COLOR });
      }
      poly = [];
      if (tris.length > 400000) throw new Error("Model too heavy for V1 editor (over 400k triangles).");
    }
  }
  return tris;
}

function parseFBXAscii(text: string): ImportedMesh {
  const upMatch = text.match(/"UpAxis",\s*"int",\s*"[^"]*",\s*"",\s*(\d)/);
  const upAxis = upMatch ? parseInt(upMatch[1]!, 10) : 1;
  const tris: Tri[] = [];
  const geomBlocks = text.split(/Geometry:\s*\d+,\s*"Geometry::[^"]*",\s*"Mesh"\s*\{/).slice(1);
  const blocks = geomBlocks.length ? geomBlocks : [text];
  for (const block of blocks) {
    const vMatch = block.match(/Vertices:\s*\*(\d+)\s*\{\s*a:\s*([\d.,eE+\-\s]+)\}/);
    const pMatch = block.match(/PolygonVertexIndex:\s*\*(\d+)\s*\{\s*a:\s*([\d,\-\s]+)\}/);
    if (!vMatch || !pMatch) continue;
    const verts = vMatch[2]!.split(",").map(Number);
    const idx = pMatch[2]!.split(",").map((s) => parseInt(s, 10));
    tris.push(...fbxTris(verts, idx, upAxis));
  }
  if (!tris.length) throw new Error("No mesh geometry found in this FBX. Try exporting again with Embed Media, or export GLB from 3ds Max 2023+.");
  return finish(tris, "FBX", "FBX materials (V-Ray/Corona) do not transfer — recolor after placing. Confirm real size below.");
}

interface FbxNode { name: string; props: any[]; children: FbxNode[] }

async function parseFBXBinary(buf: ArrayBuffer): Promise<ImportedMesh> {
  const dv = new DataView(buf);
  const version = dv.getUint32(23, true);
  const wide = version >= 7500;
  const readNode = async (offset: number): Promise<{ node: FbxNode | null; next: number }> => {
    let p = offset;
    const readNum = () => { const v = wide ? Number(dv.getBigUint64(p, true)) : dv.getUint32(p, true); p += wide ? 8 : 4; return v; };
    const endOffset = readNum();
    const numProps = readNum();
    const propLen = readNum();
    if (endOffset === 0) return { node: null, next: p + 1 };
    const nameLen = dv.getUint8(p); p += 1;
    const name = new TextDecoder().decode(buf.slice(p, p + nameLen)); p += nameLen;
    const props: any[] = [];
    const propsEnd = p + propLen;
    for (let i = 0; i < numProps; i++) {
      const type = String.fromCharCode(dv.getUint8(p)); p += 1;
      if (type === "Y") { props.push(dv.getInt16(p, true)); p += 2; }
      else if (type === "C") { props.push(dv.getUint8(p) !== 0); p += 1; }
      else if (type === "I") { props.push(dv.getInt32(p, true)); p += 4; }
      else if (type === "F") { props.push(dv.getFloat32(p, true)); p += 4; }
      else if (type === "D") { props.push(dv.getFloat64(p, true)); p += 8; }
      else if (type === "L") { props.push(Number(dv.getBigInt64(p, true))); p += 8; }
      else if (type === "S" || type === "R") {
        const len = dv.getUint32(p, true); p += 4;
        props.push(type === "S" ? new TextDecoder().decode(buf.slice(p, p + len)) : buf.slice(p, p + len));
        p += len;
      } else if ("fdilb".includes(type)) {
        const count = dv.getUint32(p, true); const encoding = dv.getUint32(p + 4, true); const compLen = dv.getUint32(p + 8, true);
        p += 12;
        let raw = buf.slice(p, p + compLen); p += compLen;
        if (encoding === 1) {
          const ds = new DecompressionStream("deflate");
          raw = await new Response(new Blob([raw]).stream().pipeThrough(ds)).arrayBuffer();
        }
        const rdv = new DataView(raw);
        const arr: number[] = [];
        const sz = type === "d" || type === "l" ? 8 : type === "b" ? 1 : 4;
        for (let k = 0; k < count; k++) {
          const at = k * sz;
          arr.push(type === "d" ? rdv.getFloat64(at, true) : type === "f" ? rdv.getFloat32(at, true)
            : type === "i" ? rdv.getInt32(at, true) : type === "l" ? Number(rdv.getBigInt64(at, true)) : rdv.getUint8(at));
        }
        props.push(arr);
      } else { throw new Error(`Unsupported FBX property type ${type}`); }
    }
    p = propsEnd;
    const children: FbxNode[] = [];
    const sentinel = wide ? 25 : 13;
    while (p < endOffset - sentinel) {
      const { node, next } = await readNode(p);
      if (!node) break;
      children.push(node);
      p = next;
    }
    return { node: { name, props, children }, next: endOffset };
  };

  let offset = 27;
  const roots: FbxNode[] = [];
  while (offset < buf.byteLength - 13) {
    const { node, next } = await readNode(offset);
    if (!node) break;
    roots.push(node);
    offset = next;
  }
  let upAxis = 1;
  const findAll = (nodes: FbxNode[], name: string, acc: FbxNode[] = []): FbxNode[] => {
    for (const n of nodes) { if (n.name === name) acc.push(n); findAll(n.children, name, acc); }
    return acc;
  };
  for (const p70 of findAll(roots, "Properties70")) {
    for (const p of p70.children) {
      if (p.props[0] === "UpAxis" && typeof p.props[4] === "number") upAxis = p.props[4];
    }
  }
  const tris: Tri[] = [];
  for (const geom of findAll(roots, "Geometry")) {
    const vNode = geom.children.find((c) => c.name === "Vertices");
    const pNode = geom.children.find((c) => c.name === "PolygonVertexIndex");
    if (vNode && pNode && Array.isArray(vNode.props[0]) && Array.isArray(pNode.props[0])) {
      tris.push(...fbxTris(vNode.props[0] as number[], pNode.props[0] as number[], upAxis));
    }
  }
  if (!tris.length) throw new Error("No mesh geometry found in this binary FBX. Try GLB export from 3ds Max 2023+, or FBX with Embed Media.");
  return finish(tris, "FBX", "Binary FBX: geometry imported; V-Ray/Corona materials do not transfer — recolor after placing. Confirm real size below.");
}

export async function importFile(file: File): Promise<ImportedMesh> {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "glb" || ext === "gltf") {
    if (ext === "gltf") throw new Error("Separate .gltf + .bin is not supported in V1 — export a single .glb file.");
    return parseGLB(await file.arrayBuffer());
  }
  if (ext === "obj") return parseOBJ(await file.text());
  if (ext === "fbx") return parseFBX(await file.arrayBuffer());
  if (ext === "dae") return parseDAE(await file.text());
  throw new Error(`.${ext} cannot be opened directly in the browser.`);
}

// Guess real-world feet from raw size: meters, cm, mm, inches, feet.
export function guessFeet(size: [number, number, number]): { ft: [number, number, number]; unit: string } {
  const h = size[1];
  const candidates: { unit: string; factor: number }[] = [
    { unit: "meters", factor: 3.28084 },
    { unit: "centimeters", factor: 0.0328084 },
    { unit: "millimeters", factor: 0.00328084 },
    { unit: "inches", factor: 1 / 12 },
    { unit: "feet", factor: 1 },
  ];
  // Furniture height plausibly 0.5–9 ft; pick factor landing closest to ~3ft log-scale.
  let best = candidates[0]!;
  let bestScore = Infinity;
  for (const c of candidates) {
    const ft = h * c.factor;
    if (ft < 0.3 || ft > 12) continue;
    const score = Math.abs(Math.log(ft / 3));
    if (score < bestScore) { bestScore = score; best = c; }
  }
  return {
    ft: [size[0] * best.factor, size[1] * best.factor, size[2] * best.factor],
    unit: best.unit,
  };
}

// ---------------- DAE / COLLADA (SketchUp export) ----------------
// SketchUp exports DAE with named component nodes, Z-up, a <unit meter>
// scale and lambert diffuse colours (textures are not embedded in a
// single .dae, so colour is kept and texture is honestly noted).
type M4 = number[];
const mIdent = (): M4 => [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
function mMul(a: M4, b: M4): M4 {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r]! * b[c * 4 + k]!;
    o[c * 4 + r] = s;
  }
  return o;
}
function mApply(m: M4, p: number[]): number[] {
  return [
    m[0]! * p[0]! + m[4]! * p[1]! + m[8]! * p[2]! + m[12]!,
    m[1]! * p[0]! + m[5]! * p[1]! + m[9]! * p[2]! + m[13]!,
    m[2]! * p[0]! + m[6]! * p[1]! + m[10]! * p[2]! + m[14]!,
  ];
}
const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`)) ?? tag.match(new RegExp(`${name}\\s*=\\s*'([^']*)'`));
  return m ? m[1]! : null;
};
const nums = (s: string): number[] => s.trim().split(/\s+/).filter(Boolean).map(Number).filter((n) => Number.isFinite(n));

export function parseDAE(text: string): ImportedMesh {
  if (!/<COLLADA[\s>]/i.test(text)) throw new Error("This .dae file is not a COLLADA model. Export it again from SketchUp (File > Export > 3D Model > DAE).");
  const unitMatch = text.match(/<unit[^>]*meter\s*=\s*"([\d.eE+-]+)"/i);
  const meter = unitMatch ? parseFloat(unitMatch[1]!) : 1;
  const upAxis = (text.match(/<up_axis>\s*([A-Z_]+)\s*<\/up_axis>/i)?.[1] ?? "Y_UP").toUpperCase();

  // float arrays by id
  const arrays = new Map<string, number[]>();
  for (const m of text.matchAll(/<float_array[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/float_array>/gi)) {
    arrays.set(m[1]!, nums(m[2]!));
  }
  // source id -> float array (via accessor source="#arr-id")
  const sources = new Map<string, number[]>();
  for (const m of text.matchAll(/<source[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/source>/gi)) {
    const acc = m[2]!.match(/<accessor[^>]*source="#([^"]+)"/i);
    const arr = acc ? arrays.get(acc[1]!) : arrays.get(`${m[1]}-array`) ?? arrays.get(m[1]!);
    if (arr) sources.set(m[1]!, arr);
  }
  // effects: diffuse colour; materials: id -> effect id
  const effectColor = new Map<string, [number, number, number]>();
  for (const m of text.matchAll(/<effect[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/effect>/gi)) {
    const d = m[2]!.match(/<diffuse>[\s\S]*?<color[^>]*>([\d.\s eE+-]+)<\/color>/i);
    if (d) {
      const c = nums(d[1]!);
      if (c.length >= 3) effectColor.set(m[1]!, [c[0]!, c[1]!, c[2]!]);
    }
  }
  const materialColor = new Map<string, [number, number, number]>();
  for (const m of text.matchAll(/<material[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/material>/gi)) {
    const eff = m[2]!.match(/<instance_effect[^>]*url="#([^"]+)"/i);
    const col = eff ? effectColor.get(eff[1]!) : undefined;
    if (col) materialColor.set(m[1]!, col);
  }

  interface DaePrim { tris: Tri[]; materialSymbol: string | null }
  const geometries = new Map<string, DaePrim[]>();
  for (const gm of text.matchAll(/<geometry[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/geometry>/gi)) {
    const gid = gm[1]!;
    const body = gm[2]!;
    // vertices id -> position source
    const vertPos = new Map<string, number[]>();
    for (const vm of body.matchAll(/<vertices[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/vertices>/gi)) {
      const inp = vm[2]!.match(/<input[^>]*semantic="POSITION"[^>]*source="#([^"]+)"/i)
        ?? vm[2]!.match(/<input[^>]*source="#([^"]+)"[^>]*semantic="POSITION"/i);
      const arr = inp ? sources.get(inp[1]!) : undefined;
      if (arr) vertPos.set(vm[1]!, arr);
    }
    const prims: DaePrim[] = [];
    const primRe = /<(triangles|polylist|polygons)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
    for (const pm of body.matchAll(primRe)) {
      const kind = pm[1]!.toLowerCase();
      const materialSymbol = attr(pm[2]!, "material");
      const inner = pm[3]!;
      const inputs: { semantic: string; source: string; offset: number }[] = [];
      for (const im of inner.matchAll(/<input\b[^>]*>/gi)) {
        const semantic = (attr(im[0], "semantic") ?? "").toUpperCase();
        const source = (attr(im[0], "source") ?? "").replace(/^#/, "");
        const offset = parseInt(attr(im[0], "offset") ?? "0", 10) || 0;
        if (semantic && source) inputs.push({ semantic, source, offset });
      }
      const stride = inputs.length ? Math.max(...inputs.map((x) => x.offset)) + 1 : 1;
      const vIn = inputs.find((x) => x.semantic === "VERTEX");
      const cIn = inputs.find((x) => x.semantic === "COLOR");
      const posArr = vIn ? vertPos.get(vIn.source) ?? sources.get(vIn.source) : undefined;
      const colArr = cIn ? sources.get(cIn.source) : undefined;
      if (!posArr) continue;
      const pBlocks = [...inner.matchAll(/<p>([\s\S]*?)<\/p>/gi)].map((x) => nums(x[1]!).map((n) => Math.round(n)));
      const vcounts = kind === "polylist"
        ? nums(inner.match(/<vcount>([\s\S]*?)<\/vcount>/i)?.[1] ?? "").map((n) => Math.round(n))
        : null;
      const tris: Tri[] = [];
      const ptAt = (idx: number[]): { p: number[]; c: [number, number, number] | null } | null => {
        const vi = idx[vIn!.offset]!;
        const p = [posArr[vi * 3]!, posArr[vi * 3 + 1]!, posArr[vi * 3 + 2]!];
        if (!p.every((v) => Number.isFinite(v))) return null;
        let c: [number, number, number] | null = null;
        if (colArr && cIn) {
          const ci = idx[cIn.offset]!;
          // colour arrays are RGB or RGBA; stride guess from length is
          // unreliable, so assume RGB unless index overflows
          const base = ci * 3;
          if (base + 2 < colArr.length) c = [colArr[base]!, colArr[base + 1]!, colArr[base + 2]!];
        }
        return { p, c };
      };
      for (const p of pBlocks) {
        const vertsIdx: number[][] = [];
        for (let k = 0; k + stride <= p.length; k += stride) vertsIdx.push(p.slice(k, k + stride));
        if (kind === "triangles") {
          for (let k = 0; k + 2 < vertsIdx.length; k += 3) {
            const a = ptAt(vertsIdx[k]!), b = ptAt(vertsIdx[k + 1]!), c = ptAt(vertsIdx[k + 2]!);
            if (a && b && c) tris.push({ p: [a.p, b.p, c.p], c: a.c ?? DEFAULT_COLOR });
          }
        } else {
          let at = 0;
          const counts = vcounts && vcounts.length ? vcounts : [vertsIdx.length];
          for (const count of counts) {
            const poly = vertsIdx.slice(at, at + count);
            at += count;
            for (let k = 1; k + 1 < poly.length; k++) {
              const a = ptAt(poly[0]!), b = ptAt(poly[k]!), c = ptAt(poly[k + 1]!);
              if (a && b && c) tris.push({ p: [a.p, b.p, c.p], c: a.c ?? DEFAULT_COLOR });
            }
          }
        }
        if (tris.length > 400000) throw new Error("Model too heavy for the editor (over 400k triangles). Simplify it in SketchUp first — heavy models are the main cause of lag.");
      }
      if (tris.length) prims.push({ tris, materialSymbol });
    }
    if (prims.length) geometries.set(gid, prims);
  }
  if (!geometries.size) throw new Error("No mesh geometry found in this DAE file. Export again from SketchUp (File > Export > 3D Model > DAE) and make sure the object is selected.");

  // node tree: parse visual scene (and library nodes for instance_node)
  interface DaeNode {
    name: string; matrix: M4;
    instances: { geomId: string; materialBySymbol: Map<string, string> }[];
    childRefs: string[]; children: DaeNode[];
  }
  const parseNodes = (xml: string): DaeNode[] => {
    const roots: DaeNode[] = [];
    const stack: DaeNode[] = [];
    const tagRe = /<(\/?)(node|matrix|translate|rotate|scale|instance_geometry|instance_node|instance_material)\b([^>]*)>(\s*[^<]*)?/gi;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(xml))) {
      const closing = m[1] === "/";
      const tag = m[2]!.toLowerCase();
      const attrs = m[3] ?? "";
      const selfClose = /\/\s*$/.test(attrs);
      if (tag === "node") {
        if (closing) { stack.pop(); continue; }
        const node: DaeNode = {
          name: attr(attrs, "name") ?? attr(attrs, "id") ?? "node",
          matrix: mIdent(), instances: [], childRefs: [], children: [],
        };
        const parent = stack[stack.length - 1];
        if (parent) parent.children.push(node); else roots.push(node);
        if (!selfClose) stack.push(node);
        continue;
      }
      const cur = stack[stack.length - 1];
      if (!cur || closing) continue;
      if (tag === "matrix") {
        const v = nums(m[4] ?? "");
        if (v.length === 16) {
          // COLLADA matrix is row-major; convert to column-major
          const cm = new Array(16).fill(0);
          for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) cm[c * 4 + r] = v[r * 4 + c]!;
          cur.matrix = mMul(cur.matrix, cm);
        }
      } else if (tag === "translate") {
        const v = nums(m[4] ?? "");
        const t = mIdent(); t[12] = v[0] ?? 0; t[13] = v[1] ?? 0; t[14] = v[2] ?? 0;
        cur.matrix = mMul(cur.matrix, t);
      } else if (tag === "scale") {
        const v = nums(m[4] ?? "");
        const s = mIdent(); s[0] = v[0] ?? 1; s[5] = v[1] ?? 1; s[10] = v[2] ?? 1;
        cur.matrix = mMul(cur.matrix, s);
      } else if (tag === "rotate") {
        const v = nums(m[4] ?? "");
        const [ax, ay, az, deg] = [v[0] ?? 0, v[1] ?? 0, v[2] ?? 1, v[3] ?? 0];
        const len = Math.hypot(ax, ay, az) || 1;
        const x = ax / len, y = ay / len, z = az / len;
        const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r), ic = 1 - c;
        const rot: M4 = [
          c + x * x * ic, y * x * ic + z * s, z * x * ic - y * s, 0,
          x * y * ic - z * s, c + y * y * ic, z * y * ic + x * s, 0,
          x * z * ic + y * s, y * z * ic - x * s, c + z * z * ic, 0,
          0, 0, 0, 1,
        ];
        cur.matrix = mMul(cur.matrix, rot);
      } else if (tag === "instance_geometry") {
        const url = (attr(attrs, "url") ?? "").replace(/^#/, "");
        if (url) cur.instances.push({ geomId: url, materialBySymbol: new Map() });
      } else if (tag === "instance_node") {
        const url = (attr(attrs, "url") ?? "").replace(/^#/, "");
        if (url) cur.childRefs.push(url);
      } else if (tag === "instance_material") {
        const symbol = attr(attrs, "symbol");
        const target = (attr(attrs, "target") ?? "").replace(/^#/, "");
        const inst = cur.instances[cur.instances.length - 1];
        if (symbol && target && inst) inst.materialBySymbol.set(symbol, target);
      }
    }
    return roots;
  };

  const libraryNodes = new Map<string, DaeNode>();
  const libMatch = text.match(/<library_nodes>([\s\S]*?)<\/library_nodes>/i);
  if (libMatch) {
    // index top-level library nodes by id with a light scan
    for (const nm of libMatch[1]!.matchAll(/<node[^>]*id="([^"]+)"/gi)) {
      void nm;
    }
    const roots = parseNodes(libMatch[1]!);
    // ids were not retained on DaeNode; re-scan order matches roots order
    const ids = [...libMatch[1]!.matchAll(/<node[^>]*id="([^"]+)"/gi)].map((x) => x[1]!);
    roots.forEach((root, idx) => { if (ids[idx]) libraryNodes.set(ids[idx]!, root); });
  }
  const sceneMatch = text.match(/<visual_scene[^>]*>([\s\S]*?)<\/visual_scene>/i);
  const sceneRoots = sceneMatch ? parseNodes(sceneMatch[1]!) : [];

  const tris: Tri[] = [];
  const convert = (p: number[]): number[] => {
    const s = meter;
    if (upAxis === "Z_UP") return [p[0]! * s, p[2]! * s, -p[1]! * s];
    if (upAxis === "X_UP") return [-p[1]! * s, p[0]! * s, p[2]! * s];
    return [p[0]! * s, p[1]! * s, p[2]! * s];
  };
  const visit = (node: DaeNode, parent: M4, depth: number) => {
    if (depth > 24) return;
    const world = mMul(parent, node.matrix);
    for (const inst of node.instances) {
      const prims = geometries.get(inst.geomId);
      if (!prims) continue;
      for (const prim of prims) {
        const matId = prim.materialSymbol ? inst.materialBySymbol.get(prim.materialSymbol) : undefined;
        const matCol = (matId ? materialColor.get(matId) : undefined)
          ?? (prim.materialSymbol ? materialColor.get(prim.materialSymbol) : undefined);
        for (const t of prim.tris) {
          tris.push({
            p: t.p.map((p) => convert(mApply(world, p))),
            c: t.c === DEFAULT_COLOR && matCol ? matCol : t.c,
          });
          if (tris.length > 400000) throw new Error("Model too heavy for the editor (over 400k triangles). Simplify it in SketchUp first.");
        }
      }
    }
    for (const ref of node.childRefs) {
      const target = libraryNodes.get(ref);
      if (target) visit(target, world, depth + 1);
    }
    for (const child of node.children) visit(child, world, depth + 1);
  };
  if (sceneRoots.length) {
    for (const root of sceneRoots) visit(root, mIdent(), 0);
  }
  if (!tris.length) {
    // No usable scene graph: place every geometry at origin.
    for (const prims of geometries.values()) {
      for (const prim of prims) {
        const matCol = prim.materialSymbol ? materialColor.get(prim.materialSymbol) : undefined;
        for (const t of prim.tris) {
          tris.push({ p: t.p.map((p) => convert(p)), c: t.c === DEFAULT_COLOR && matCol ? matCol : t.c });
        }
      }
    }
  }
  return finish(tris, "DAE", "SketchUp DAE imported with colours. Textures are not inside a single .dae file — re-apply material or attach a reference photo if needed. Confirm the real size below.");
}
