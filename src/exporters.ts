// 3D export: GLB (SketchUp 2024+/Blender/web), DAE/COLLADA (SketchUp),
// OBJ (universal), FBX ASCII (3ds Max route — Max has no native GLB).
// Input meshes are non-indexed colored triangles in FEET, Y-up
// (pos3 normal3 color3 per vertex). All files are written in METRES
// (FBX: centimetres with UnitScaleFactor, per FBX convention), with
// named objects per mesh and vertex colours preserved.

export interface ExportMesh {
  name: string;
  data: Float32Array; // pos3 normal3 color3, feet, world space
}

const FT_M = 0.3048;
const cleanName = (n: string) => n.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "_") || "Object";
const escXml = (n: string) => n.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Z-up millimetres for SketchUp (DAE) / 3ds Max (OBJ): x east, y north, z up
function vertsZupMm(m: ExportMesh): { pos: number[]; norm: number[]; col: number[]; count: number } {
  const count = Math.floor(m.data.length / 9);
  const pos: number[] = [], norm: number[] = [], col: number[] = [];
  for (let i = 0; i < count; i++) {
    const o = i * 9;
    pos.push(m.data[o]! * 304.8, -m.data[o + 2]! * 304.8, m.data[o + 1]! * 304.8);
    norm.push(m.data[o + 3]!, -m.data[o + 5]!, m.data[o + 4]!);
    col.push(m.data[o + 6]!, m.data[o + 7]!, m.data[o + 8]!);
  }
  return { pos, norm, col, count };
}
function verts(m: ExportMesh): { pos: number[]; norm: number[]; col: number[]; count: number } {
  const count = Math.floor(m.data.length / 9);
  const pos: number[] = [], norm: number[] = [], col: number[] = [];
  for (let i = 0; i < count; i++) {
    const o = i * 9;
    pos.push(m.data[o]! * FT_M, m.data[o + 1]! * FT_M, m.data[o + 2]! * FT_M);
    norm.push(m.data[o + 3]!, m.data[o + 4]!, m.data[o + 5]!);
    col.push(m.data[o + 6]!, m.data[o + 7]!, m.data[o + 8]!);
  }
  return { pos, norm, col, count };
}

function avgColor(m: ExportMesh): [number, number, number] {
  let r = 0, g = 0, b = 0;
  const count = Math.floor(m.data.length / 9);
  for (let i = 0; i < count; i++) {
    r += m.data[i * 9 + 6]!; g += m.data[i * 9 + 7]!; b += m.data[i * 9 + 8]!;
  }
  const n = Math.max(1, count);
  return [r / n, g / n, b / n];
}

/* ---------------- GLB (binary glTF 2.0) ---------------- */
export function exportGLB(meshes: ExportMesh[]): Blob {
  const chunks: Uint8Array[] = [];
  const bufferViews: object[] = [];
  const accessors: object[] = [];
  const glMeshes: object[] = [];
  const nodes: object[] = [];
  let byteOffset = 0;
  const pushBuffer = (arr: Float32Array) => {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
    padded.set(bytes);
    chunks.push(padded);
    const view = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.length });
    byteOffset += padded.length;
    return view;
  };
  meshes.forEach((m, mi) => {
    const v = verts(m);
    const posArr = new Float32Array(v.pos);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < v.count; i++) for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k]!, v.pos[i * 3 + k]!);
      max[k] = Math.max(max[k]!, v.pos[i * 3 + k]!);
    }
    const posAcc = accessors.length;
    accessors.push({ bufferView: pushBuffer(posArr), componentType: 5126, count: v.count, type: "VEC3", min, max });
    const normAcc = accessors.length;
    accessors.push({ bufferView: pushBuffer(new Float32Array(v.norm)), componentType: 5126, count: v.count, type: "VEC3" });
    const colAcc = accessors.length;
    accessors.push({ bufferView: pushBuffer(new Float32Array(v.col)), componentType: 5126, count: v.count, type: "VEC3" });
    glMeshes.push({
      name: cleanName(m.name),
      primitives: [{ attributes: { POSITION: posAcc, NORMAL: normAcc, COLOR_0: colAcc }, material: 0, mode: 4 }],
    });
    nodes.push({ name: cleanName(m.name), mesh: mi });
  });
  const binLength = byteOffset;
  const gltf = {
    asset: { version: "2.0", generator: "Interior Builder V1 (units: metres)" },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes, meshes: glMeshes,
    materials: [{
      name: "VertexColors", doubleSided: true,
      pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.9 },
    }],
    accessors, bufferViews,
    buffers: [{ byteLength: binLength }],
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPadded = new Uint8Array(Math.ceil(jsonBytes.length / 4) * 4).fill(0x20);
  jsonPadded.set(jsonBytes);
  const total = 12 + 8 + jsonPadded.length + 8 + binLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonPadded.length, true);
  dv.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(jsonPadded, 20);
  const binAt = 20 + jsonPadded.length;
  dv.setUint32(binAt, binLength, true);
  dv.setUint32(binAt + 4, 0x004e4942, true); // BIN
  let at = binAt + 8;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return new Blob([out.buffer as ArrayBuffer], { type: "model/gltf-binary" });
}

/* ---------------- OBJ + MTL (mm, Z-up — 3ds Max native) ---------------- */
export function exportOBJ(meshes: ExportMesh[], title: string, mtlName: string): { obj: Blob; mtl: Blob } {
  const lines: string[] = [`# ${title} — Interior Builder V1 export`, "# Units: millimetres, Z-up (3ds Max).", `mtllib ${mtlName}`];
  const mtl: string[] = ["# Interior Builder V1 materials"];
  let base = 1;
  meshes.forEach((m, mi) => {
    const v = vertsZupMm(m);
    const matName = `mat_${mi}_${cleanName(m.name)}`;
    // average colour for the MTL diffuse (Max ignores OBJ vertex colours)
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < v.count; i++) { r += v.col[i * 3]!; g += v.col[i * 3 + 1]!; b += v.col[i * 3 + 2]!; }
    const n = Math.max(1, v.count);
    mtl.push(`newmtl ${matName}`, `Kd ${(r / n).toFixed(3)} ${(g / n).toFixed(3)} ${(b / n).toFixed(3)}`, "Ka 0.1 0.1 0.1", "Ks 0 0 0", "d 1", "illum 2", "");
    lines.push(`o ${cleanName(m.name)}`, `usemtl ${matName}`);
    for (let i = 0; i < v.count; i++) {
      lines.push(`v ${v.pos[i * 3]!.toFixed(2)} ${v.pos[i * 3 + 1]!.toFixed(2)} ${v.pos[i * 3 + 2]!.toFixed(2)} ${v.col[i * 3]!.toFixed(3)} ${v.col[i * 3 + 1]!.toFixed(3)} ${v.col[i * 3 + 2]!.toFixed(3)}`);
    }
    for (let i = 0; i < v.count; i++) {
      lines.push(`vn ${v.norm[i * 3]!.toFixed(4)} ${v.norm[i * 3 + 1]!.toFixed(4)} ${v.norm[i * 3 + 2]!.toFixed(4)}`);
    }
    for (let i = 0; i < v.count; i += 3) {
      const a = base + i, bb = base + i + 1, c = base + i + 2;
      lines.push(`f ${a}//${a} ${bb}//${bb} ${c}//${c}`);
    }
    base += v.count;
  });
  return { obj: new Blob([lines.join("\n")], { type: "text/plain" }), mtl: new Blob([mtl.join("\n")], { type: "text/plain" }) };
}

/* ---------------- DAE / COLLADA (SketchUp, mm coords, Z-up) ---------------- */
export function exportDAE(meshes: ExportMesh[], title: string): Blob {
  const geoms: string[] = [];
  const nodes: string[] = [];
  const effects: string[] = [];
  const materials: string[] = [];
  meshes.forEach((m, mi) => {
    const v = vertsZupMm(m);
    const id = `geom${mi}`;
    const f = (arr: number[], prec: number) => arr.map((x) => x.toFixed(prec)).join(" ");
    const p: number[] = [];
    for (let i = 0; i < v.count; i++) p.push(i, i, i);
    geoms.push(`<geometry id="${id}" name="${escXml(cleanName(m.name))}"><mesh>
<source id="${id}-pos"><float_array id="${id}-pos-arr" count="${v.pos.length}">${f(v.pos, 4)}</float_array><technique_common><accessor source="#${id}-pos-arr" count="${v.count}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
<source id="${id}-norm"><float_array id="${id}-norm-arr" count="${v.norm.length}">${f(v.norm, 4)}</float_array><technique_common><accessor source="#${id}-norm-arr" count="${v.count}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
<source id="${id}-col"><float_array id="${id}-col-arr" count="${v.col.length}">${f(v.col, 3)}</float_array><technique_common><accessor source="#${id}-col-arr" count="${v.count}" stride="3"><param name="R" type="float"/><param name="G" type="float"/><param name="B" type="float"/></accessor></technique_common></source>
<vertices id="${id}-vtx"><input semantic="POSITION" source="#${id}-pos"/></vertices>
<triangles count="${Math.floor(v.count / 3)}" material="Mat${mi}"><input semantic="VERTEX" source="#${id}-vtx" offset="0"/><input semantic="NORMAL" source="#${id}-norm" offset="1"/><input semantic="COLOR" source="#${id}-col" offset="2"/><p>${p.join(" ")}</p></triangles>
</mesh></geometry>`);
    nodes.push(`<node id="node${mi}" name="${escXml(cleanName(m.name))}"><instance_geometry url="#${id}"><bind_material><technique_common><instance_material symbol="Mat${mi}" target="#Mat${mi}"/></technique_common></bind_material></instance_geometry></node>`);
    const [ar, ag, ab] = avgColor(m);
    effects.push(`<effect id="Effect${mi}"><profile_COMMON><technique sid="common"><lambert><diffuse><color>${ar.toFixed(3)} ${ag.toFixed(3)} ${ab.toFixed(3)} 1</color></diffuse></lambert></technique></profile_COMMON></effect>`);
    materials.push(`<material id="Mat${mi}" name="${escXml(cleanName(m.name))}_Mat"><instance_effect url="#Effect${mi}"/></material>`);
  });
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
<asset><contributor><authoring_tool>Interior Builder V1</authoring_tool></contributor><created>${new Date().toISOString()}</created><modified>${new Date().toISOString()}</modified><title>${escXml(title)}</title><unit name="millimeter" meter="0.001"/><up_axis>Z_UP</up_axis></asset>
<library_effects>${effects.join("")}</library_effects>
<library_materials>${materials.join("")}</library_materials>
<library_geometries>${geoms.join("\n")}</library_geometries>
<library_visual_scenes><visual_scene id="Scene" name="Scene">${nodes.join("\n")}</visual_scene></library_visual_scenes>
<scene><instance_visual_scene url="#Scene"/></scene>
</COLLADA>`;
  return new Blob([xml], { type: "model/vnd.collada+xml" });
}

/* ---------------- FBX ASCII 7.4 (3ds Max route, centimetres) ----------------
   Max imports ASCII FBX via the Autodesk FBX plugin. Geometry, named
   models, vertex colours and a Lambert material per mesh. */
export function exportFBX(meshes: ExportMesh[], title: string): Blob {
  const CM = FT_M * 100;
  const objs: string[] = [];
  const conns: string[] = [];
  meshes.forEach((m, mi) => {
    const v = verts(m);
    const geomId = 1000 + mi * 10, modelId = 1001 + mi * 10, matId = 1002 + mi * 10;
    const name = cleanName(m.name);
    const posCm: string[] = [];
    for (let i = 0; i < v.count; i++) {
      posCm.push((m.data[i * 9]! * CM).toFixed(3), (m.data[i * 9 + 1]! * CM).toFixed(3), (m.data[i * 9 + 2]! * CM).toFixed(3));
    }
    const idx: string[] = [];
    for (let i = 0; i < v.count; i += 3) idx.push(String(i), String(i + 1), String(-(i + 3))); // last index bitwise-not
    const colArr: string[] = [];
    for (let i = 0; i < v.count; i++) colArr.push(v.col[i * 3]!.toFixed(3), v.col[i * 3 + 1]!.toFixed(3), v.col[i * 3 + 2]!.toFixed(3), "1");
    const colIdx: string[] = [];
    for (let i = 0; i < v.count; i++) colIdx.push(String(i));
    objs.push(`\tGeometry: ${geomId}, "Geometry::${name}", "Mesh" {
\t\tVertices: *${posCm.length} {
\t\t\ta: ${posCm.join(",")}
\t\t}
\t\tPolygonVertexIndex: *${idx.length} {
\t\t\ta: ${idx.join(",")}
\t\t}
\t\tLayerElementColor: 0 {
\t\t\tVersion: 101
\t\t\tName: ""
\t\t\tMappingInformationType: "ByPolygonVertex"
\t\t\tReferenceInformationType: "IndexToDirect"
\t\t\tColors: *${colArr.length} {
\t\t\t\ta: ${colArr.join(",")}
\t\t\t}
\t\t\tColorIndex: *${colIdx.length} {
\t\t\t\ta: ${colIdx.join(",")}
\t\t\t}
\t\t}
\t\tLayer: 0 {
\t\t\tVersion: 100
\t\t\tLayerElement:  {
\t\t\t\tType: "LayerElementColor"
\t\t\t\tTypedIndex: 0
\t\t\t}
\t\t}
\t}
\tModel: ${modelId}, "Model::${name}", "Mesh" {
\t\tVersion: 232
\t\tProperties70:  {
\t\t\tP: "InheritType", "enum", "", "",1
\t\t\tP: "ScalingMax", "Vector3D", "Vector", "",0,0,0
\t\t\tP: "DefaultAttributeIndex", "int", "Integer", "",0
\t\t}
\t\tShading: T
\t\tCulling: "CullingOff"
\t}
\tMaterial: ${matId}, "Material::${name}_Mat", "" {
\t\tVersion: 102
\t\tShadingModel: "lambert"
\t\tMultiLayer: 0
\t\tProperties70:  {
\t\t\tP: "DiffuseColor", "Color", "", "A",1,1,1
\t\t\tP: "DiffuseFactor", "Number", "", "A",1
\t\t}
\t}`);
    conns.push(`\tC: "OO",${geomId},${modelId}`);
    conns.push(`\tC: "OO",${matId},${modelId}`);
    conns.push(`\tC: "OO",${modelId},0`);
  });
  const now = new Date();
  const fbx = `; FBX 7.4.0 project file
; ${title} — Interior Builder V1 export (units: centimetres)
FBXHeaderExtension:  {
\tFBXHeaderVersion: 1003
\tFBXVersion: 7400
\tCreationTimeStamp:  {
\t\tVersion: 1000
\t\tYear: ${now.getFullYear()}
\t\tMonth: ${now.getMonth() + 1}
\t\tDay: ${now.getDate()}
\t\tHour: ${now.getHours()}
\t\tMinute: ${now.getMinutes()}
\t\tSecond: ${now.getSeconds()}
\t\tMillisecond: 0
\t}
\tCreator: "Interior Builder V1"
}
GlobalSettings:  {
\tVersion: 1000
\tProperties70:  {
\t\tP: "UpAxis", "int", "Integer", "",1
\t\tP: "UpAxisSign", "int", "Integer", "",1
\t\tP: "FrontAxis", "int", "Integer", "",2
\t\tP: "FrontAxisSign", "int", "Integer", "",-1
\t\tP: "CoordAxis", "int", "Integer", "",0
\t\tP: "CoordAxisSign", "int", "Integer", "",1
\t\tP: "UnitScaleFactor", "double", "Number", "",1
\t\tP: "OriginalUnitScaleFactor", "double", "Number", "",1
\t}
}
Definitions:  {
\tVersion: 100
\tCount: ${meshes.length * 3 + 1}
\tObjectType: "GlobalSettings" {
\t\tCount: 1
\t}
\tObjectType: "Geometry" {
\t\tCount: ${meshes.length}
\t}
\tObjectType: "Model" {
\t\tCount: ${meshes.length}
\t}
\tObjectType: "Material" {
\t\tCount: ${meshes.length}
\t}
}
Objects:  {
${objs.join("\n")}
}
Connections:  {
${conns.join("\n")}
}
`;
  return new Blob([fbx], { type: "application/octet-stream" });
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ---------------- DXF 2D plan (mm, layered) ---------------- */
export interface DxfPlan {
  // wall centrelines as endpoints (feet) — angled walls stay angled
  walls: { x1: number; z1: number; x2: number; z2: number }[];
  rooms: { name: string; x: number; z: number; w: number; d: number; polygon?: { x: number; z: number }[] }[];
  openings: { type: string; x: number; z: number; width: number; angleDeg: number; hinge?: string; swing?: string; sill?: number; head?: number }[];
  overallW: number; overallD: number;
  boundary?: { x: number; z: number }[]; // exact plan outline, feet
}
export function exportDXF(plan: DxfPlan): Blob {
  const MM = 304.8;
  const lines: string[] = [];
  const pair = (code: number, val: string | number) => { lines.push(String(code), String(val)); };
  pair(0, "SECTION"); pair(2, "HEADER");
  pair(9, "$ACADVER"); pair(1, "AC1015");
  pair(9, "$INSUNITS"); pair(70, 4); // millimetres
  pair(0, "ENDSEC");
  pair(0, "SECTION"); pair(2, "TABLES");
  pair(0, "TABLE"); pair(2, "LAYER"); pair(70, 5);
  for (const [name, color] of [["WALLS", 7], ["ROOMS", 3], ["OPENINGS", 1], ["LABELS", 2], ["BOUNDARY", 5]] as const) {
    pair(0, "LAYER"); pair(2, name); pair(70, 0); pair(62, color); pair(6, "Continuous");
  }
  pair(0, "ENDTAB"); pair(0, "ENDSEC");
  pair(0, "SECTION"); pair(2, "ENTITIES");
  const line = (layer: string, x1: number, y1: number, x2: number, y2: number) => {
    pair(0, "LINE"); pair(8, layer);
    pair(10, (x1 * MM).toFixed(1)); pair(20, (-y1 * MM).toFixed(1)); pair(30, 0);
    pair(11, (x2 * MM).toFixed(1)); pair(21, (-y2 * MM).toFixed(1)); pair(31, 0);
  };
  for (const w of plan.walls) {
    line("WALLS", w.x1, w.z1, w.x2, w.z2);
  }
  if (plan.boundary && plan.boundary.length >= 3) {
    for (let i = 0; i < plan.boundary.length; i++) {
      const a = plan.boundary[i]!, b = plan.boundary[(i + 1) % plan.boundary.length]!;
      line("BOUNDARY", a.x, a.z, b.x, b.z);
    }
  }
  for (const r of plan.rooms) {
    if (r.polygon && r.polygon.length >= 3) {
      for (let i = 0; i < r.polygon.length; i++) {
        const a = r.polygon[i]!, b = r.polygon[(i + 1) % r.polygon.length]!;
        line("ROOMS", a.x, a.z, b.x, b.z);
      }
    } else {
      line("ROOMS", r.x, r.z, r.x + r.w, r.z);
      line("ROOMS", r.x + r.w, r.z, r.x + r.w, r.z + r.d);
      line("ROOMS", r.x + r.w, r.z + r.d, r.x, r.z + r.d);
      line("ROOMS", r.x, r.z + r.d, r.x, r.z);
    }
    pair(0, "TEXT"); pair(8, "LABELS");
    pair(10, ((r.x + r.w / 2) * MM).toFixed(1)); pair(20, (-(r.z + r.d / 2) * MM).toFixed(1)); pair(30, 0);
    pair(40, 250); pair(1, r.name); pair(72, 1); pair(73, 2);
    pair(11, ((r.x + r.w / 2) * MM).toFixed(1)); pair(21, (-(r.z + r.d / 2) * MM).toFixed(1)); pair(31, 0);
  }
  for (const o of plan.openings) {
    const horiz = Math.abs(((o.angleDeg % 180) + 180) % 180) < 45;
    const hw = o.width / 2;
    const ang = (o.angleDeg * Math.PI) / 180;
    const dx = Math.cos(ang) * hw, dz = Math.sin(ang) * hw;
    line("OPENINGS", o.x - dx, o.z - dz, o.x + dx, o.z + dz);
    if (o.type === "window" && o.sill !== undefined && o.head !== undefined) {
      pair(0, "TEXT"); pair(8, "LABELS");
      pair(10, (o.x * MM).toFixed(1)); pair(20, (-o.z * MM).toFixed(1)); pair(30, 0);
      pair(40, 180); pair(1, `W sill ${Math.round(o.sill * MM)} head ${Math.round(o.head * MM)}`);
      pair(72, 1); pair(73, 2);
      pair(11, (o.x * MM).toFixed(1)); pair(21, (-o.z * MM).toFixed(1)); pair(31, 0);
    }
    // door leaf ajar + swing arc, hinge/swing as read from the plan
    if (o.type === "door" && o.hinge && o.swing) {
      const hx = horiz ? o.x + (o.hinge === "E" ? hw : -hw) : o.x;
      const hz = horiz ? o.z : o.z + (o.hinge === "S" ? hw : -hw);
      const closed: [number, number] = horiz ? [o.hinge === "E" ? -1 : 1, 0] : [0, o.hinge === "S" ? -1 : 1];
      const toward: [number, number] = o.swing === "N" ? [0, -1] : o.swing === "S" ? [0, 1] : o.swing === "E" ? [1, 0] : [-1, 0];
      let prev: [number, number] | null = null;
      for (let i = 0; i <= 10; i++) {
        const t = (i / 10) * (Math.PI / 2);
        const px = hx + (closed[0] * Math.cos(t) + toward[0] * Math.sin(t)) * o.width;
        const pz = hz + (closed[1] * Math.cos(t) + toward[1] * Math.sin(t)) * o.width;
        if (prev) line("OPENINGS", prev[0], prev[1], px, pz);
        prev = [px, pz];
      }
      const t = Math.PI / 5;
      line("OPENINGS", hx, hz,
        hx + (closed[0] * Math.cos(t) + toward[0] * Math.sin(t)) * o.width,
        hz + (closed[1] * Math.cos(t) + toward[1] * Math.sin(t)) * o.width);
    }
  }
  pair(0, "ENDSEC"); pair(0, "EOF");
  return new Blob([lines.join("\n")], { type: "application/dxf" });
}

/* ---------------- ZIP (store-only, no compression) ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export async function makeZip(files: { name: string; blob: Blob }[]): Promise<Blob> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const data = new Uint8Array(await f.blob.arrayBuffer());
    const nameBytes = new TextEncoder().encode(f.name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((s, c) => s + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)] as BlobPart[], { type: "application/zip" });
}
