// 2D plan file intake: DXF (ASCII parse -> clean preview image +
// extracted text/dimension hints). PDF page pick + high-res render
// lives in App.tsx (SDK PdfViewer). Images (PNG/JPG/WEBP) go through
// the existing image path.
// SKP/DWG are proprietary binary formats — never faked; the UI shows
// the export guide instead.

export const PLAN_ACCEPT =
  ".png,.jpg,.jpeg,.webp,.pdf,.dxf,.skp,.dwg,image/png,image/jpeg,image/webp,application/pdf";
export const PLAN_FORMATS_LABEL = "PNG · JPG · WEBP · PDF · DXF";

/* PDF rendering lives in App.tsx via the SDK PdfViewer. The chosen
   page canvas is extracted at high resolution and fed to the same
   plan-reading pipeline as images/DXF. */

/* ================= DXF (ASCII) ================= */
export type DxfPrim =
  | { kind: "poly"; pts: [number, number][]; closed: boolean }
  | { kind: "arc"; cx: number; cy: number; r: number; a0: number; a1: number }
  | { kind: "text"; x: number; y: number; h: number; rot: number; text: string };

export interface DxfPlan {
  prims: DxfPrim[];
  texts: string[];
  dims: string[];
  entityCount: number;
  bounds: { x0: number; y0: number; x1: number; y1: number };
  insUnits: number | null;
}

type Pair = [number, string];

function cleanMText(raw: string): string {
  return raw
    .replace(/\\P/g, " ")
    .replace(/\\[A-Za-z][^;]*;/g, "")
    .replace(/[{}]/g, "")
    .replace(/%%[cCdDpP]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseDxf(text: string): DxfPlan {
  if (/AutoCAD Binary DXF/i.test(text.slice(0, 200))) {
    throw new Error("This is a binary DXF, which cannot be read here. In your CAD software use Save As and choose ASCII DXF, then upload again.");
  }
  const lines = text.split(/\r\n|\r|\n/);
  const pairs: Pair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = parseInt(lines[i]!.trim(), 10);
    if (!Number.isFinite(code)) continue;
    pairs.push([code, lines[i + 1] ?? ""]);
  }
  if (!pairs.length) throw new Error("This DXF file could not be read. Save it as ASCII DXF and upload again.");

  const blocks = new Map<string, { base: [number, number]; prims: DxfPrim[] }>();
  const prims: DxfPrim[] = [];
  const texts: string[] = [];
  const dims: string[] = [];
  let entityCount = 0;
  let insUnits: number | null = null;

  const num = (v: string | undefined, d = 0) => {
    const n = parseFloat(v ?? "");
    return Number.isFinite(n) ? n : d;
  };
  const get = (codes: Pair[], code: number) => codes.find(([c]) => c === code)?.[1];
  const getAll = (codes: Pair[], code: number) => codes.filter(([c]) => c === code).map(([, v]) => v);

  const transform = (list: DxfPrim[], dx: number, dy: number, sx: number, sy: number, rotDeg: number): DxfPrim[] => {
    const r = (rotDeg * Math.PI) / 180;
    const cos = Math.cos(r), sin = Math.sin(r);
    const P = (x: number, y: number): [number, number] => {
      const lx = x * sx, ly = y * sy;
      return [dx + lx * cos - ly * sin, dy + lx * sin + ly * cos];
    };
    return list.map((p) => {
      if (p.kind === "poly") return { kind: "poly" as const, pts: p.pts.map(([x, y]) => P(x, y)), closed: p.closed };
      if (p.kind === "arc") {
        const [cx, cy] = P(p.cx, p.cy);
        return { kind: "arc" as const, cx, cy, r: p.r * Math.abs(sx), a0: p.a0 + rotDeg, a1: p.a1 + rotDeg };
      }
      const [x, y] = P(p.x, p.y);
      return { kind: "text" as const, x, y, h: p.h * Math.abs(sy), rot: p.rot + rotDeg, text: p.text };
    });
  };

  // Convert one entity's code list into primitives (INSERT expands blocks).
  const entityPrims = (type: string, codes: Pair[], sink: DxfPrim[], collectText: boolean) => {
    const x = num(get(codes, 10)), y = num(get(codes, 20));
    switch (type) {
      case "LINE": {
        sink.push({ kind: "poly", pts: [[x, y], [num(get(codes, 11)), num(get(codes, 21))]], closed: false });
        break;
      }
      case "LWPOLYLINE": {
        const xs = getAll(codes, 10).map((v) => num(v));
        const ys = getAll(codes, 20).map((v) => num(v));
        const pts: [number, number][] = xs.map((vx, i) => [vx, ys[i] ?? 0]);
        if (pts.length >= 2) sink.push({ kind: "poly", pts, closed: (parseInt(get(codes, 70) ?? "0", 10) & 1) === 1 });
        break;
      }
      case "ARC": {
        sink.push({ kind: "arc", cx: x, cy: y, r: num(get(codes, 40)), a0: num(get(codes, 50)), a1: num(get(codes, 51), 360) });
        break;
      }
      case "CIRCLE": {
        sink.push({ kind: "arc", cx: x, cy: y, r: num(get(codes, 40)), a0: 0, a1: 360 });
        break;
      }
      case "ELLIPSE": {
        const mx = num(get(codes, 11)), my = num(get(codes, 21));
        const ratio = num(get(codes, 40), 1);
        const major = Math.hypot(mx, my) || 1;
        const ang = Math.atan2(my, mx);
        const t0 = num(get(codes, 41)), t1 = num(get(codes, 42), Math.PI * 2);
        const pts: [number, number][] = [];
        const steps = 40;
        for (let i = 0; i <= steps; i++) {
          const t = t0 + ((t1 - t0) * i) / steps;
          const lx = Math.cos(t) * major, ly = Math.sin(t) * major * ratio;
          pts.push([x + lx * Math.cos(ang) - ly * Math.sin(ang), y + lx * Math.sin(ang) + ly * Math.cos(ang)]);
        }
        sink.push({ kind: "poly", pts, closed: Math.abs(t1 - t0) > Math.PI * 1.9 });
        break;
      }
      case "SPLINE": {
        const xs = getAll(codes, 10).map((v) => num(v));
        const ys = getAll(codes, 20).map((v) => num(v));
        const pts: [number, number][] = xs.map((vx, i) => [vx, ys[i] ?? 0]);
        if (pts.length >= 2) sink.push({ kind: "poly", pts, closed: false });
        break;
      }
      case "SOLID":
      case "3DFACE": {
        const pts: [number, number][] = [
          [x, y],
          [num(get(codes, 11)), num(get(codes, 21))],
          [num(get(codes, 12)), num(get(codes, 22))],
          [num(get(codes, 13)), num(get(codes, 23))],
        ];
        sink.push({ kind: "poly", pts, closed: true });
        break;
      }
      case "POINT": {
        sink.push({ kind: "poly", pts: [[x, y], [x, y]], closed: false });
        break;
      }
      case "TEXT":
      case "ATTRIB":
      case "ATTDEF": {
        const t = cleanMText(get(codes, 1) ?? "");
        if (t) {
          sink.push({ kind: "text", x, y, h: num(get(codes, 40), 100), rot: num(get(codes, 50)), text: t });
          if (collectText) texts.push(t);
        }
        break;
      }
      case "MTEXT": {
        const t = cleanMText([...getAll(codes, 3), get(codes, 1) ?? ""].join(""));
        if (t) {
          sink.push({ kind: "text", x, y, h: num(get(codes, 40), 100), rot: num(get(codes, 50)), text: t });
          if (collectText) texts.push(t);
        }
        break;
      }
      case "DIMENSION": {
        const override = cleanMText(get(codes, 1) ?? "");
        const measured = num(get(codes, 42), NaN);
        const label = override && override !== "<>" ? override
          : Number.isFinite(measured) && measured > 0 ? String(Math.round(measured * 100) / 100) : "";
        if (label && collectText) dims.push(label);
        const x13 = get(codes, 13), x14 = get(codes, 14);
        if (x13 !== undefined && x14 !== undefined) {
          sink.push({ kind: "poly", pts: [[num(x13), num(get(codes, 23))], [num(x14), num(get(codes, 24))]], closed: false });
        }
        if (label) {
          sink.push({ kind: "text", x, y, h: num(get(codes, 40), 100) || 100, rot: 0, text: label });
        }
        break;
      }
      case "INSERT": {
        const name = (get(codes, 2) ?? "").trim();
        const block = blocks.get(name);
        if (block) {
          const sx = num(get(codes, 41), 1) || 1;
          const sy = num(get(codes, 42), 1) || 1;
          const rot = num(get(codes, 50));
          const shifted = transform(block.prims, -block.base[0], -block.base[1], 1, 1, 0);
          sink.push(...transform(shifted, x, y, sx, sy, rot));
        }
        break;
      }
      default:
        break;
    }
  };

  let section = "";
  let i = 0;
  let currentBlock: { name: string; base: [number, number]; prims: DxfPrim[] } | null = null;
  let polylinePts: [number, number][] | null = null;
  let polylineClosed = false;
  let polylineSink: DxfPrim[] | null = null;

  while (i < pairs.length) {
    const [code, value] = pairs[i]!;
    if (code !== 0) {
      if (section === "HEADER" && value === "$INSUNITS") {
        const next = pairs[i + 1];
        if (next) insUnits = parseInt(next[1], 10);
      }
      i++;
      continue;
    }
    const type = value.trim().toUpperCase();
    if (type === "SECTION") {
      // Header variables follow with no code-0 separator; consume only
      // the section name pair so $INSUNITS etc. stay readable.
      section = (pairs[i + 1]?.[1] ?? "").trim().toUpperCase();
      i += 2;
      continue;
    }
    // collect this entity's codes until the next code 0
    const codes: Pair[] = [];
    i++;
    while (i < pairs.length && pairs[i]![0] !== 0) {
      codes.push(pairs[i]!);
      i++;
    }
    if (type === "SECTION") { section = (get(codes, 2) ?? "").trim().toUpperCase(); continue; }
    if (type === "ENDSEC") { section = ""; currentBlock = null; continue; }
    if (type === "EOF") break;

    if (section === "BLOCKS") {
      if (type === "BLOCK") {
        currentBlock = {
          name: (get(codes, 2) ?? "").trim(),
          base: [num(get(codes, 10)), num(get(codes, 20))],
          prims: [],
        };
        continue;
      }
      if (type === "ENDBLK") {
        if (currentBlock && currentBlock.name) {
          blocks.set(currentBlock.name, { base: currentBlock.base, prims: currentBlock.prims });
        }
        currentBlock = null;
        continue;
      }
      if (currentBlock) {
        if (type === "POLYLINE") {
          polylinePts = [];
          polylineClosed = (parseInt(get(codes, 70) ?? "0", 10) & 1) === 1;
          polylineSink = currentBlock.prims;
        } else if (type === "VERTEX" && polylinePts) {
          polylinePts.push([num(get(codes, 10)), num(get(codes, 20))]);
        } else if (type === "SEQEND" && polylinePts && polylineSink) {
          if (polylinePts.length >= 2) polylineSink.push({ kind: "poly", pts: polylinePts, closed: polylineClosed });
          polylinePts = null; polylineSink = null;
        } else {
          entityPrims(type, codes, currentBlock.prims, false);
        }
      }
      continue;
    }

    if (section !== "ENTITIES") continue;
    entityCount++;
    if (type === "POLYLINE") {
      polylinePts = [];
      polylineClosed = (parseInt(get(codes, 70) ?? "0", 10) & 1) === 1;
      polylineSink = prims;
    } else if (type === "VERTEX" && polylinePts) {
      polylinePts.push([num(get(codes, 10)), num(get(codes, 20))]);
    } else if (type === "SEQEND" && polylinePts && polylineSink) {
      if (polylinePts.length >= 2) polylineSink.push({ kind: "poly", pts: polylinePts, closed: polylineClosed });
      polylinePts = null; polylineSink = null;
    } else {
      entityPrims(type, codes, prims, true);
    }
  }

  const drawable = prims.filter((p) => p.kind !== "text");
  if (!drawable.length) {
    throw new Error("No plan lines were found in this DXF. Check that the file contains the 2D plan drawing (not only a title block), or export the plan as PDF and upload that.");
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const grow = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    x0 = Math.min(x0, x); y0 = Math.min(y0, y);
    x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  };
  for (const p of prims) {
    if (p.kind === "poly") for (const [x, y] of p.pts) grow(x, y);
    else if (p.kind === "arc") { grow(p.cx - p.r, p.cy - p.r); grow(p.cx + p.r, p.cy + p.r); }
    else { grow(p.x, p.y); grow(p.x + p.text.length * p.h * 0.62, p.y + p.h); }
  }
  if (!Number.isFinite(x0) || x1 - x0 <= 0 || y1 - y0 <= 0) {
    throw new Error("This DXF plan has no measurable size. Export the plan as PDF and upload that instead.");
  }
  return {
    prims,
    texts: [...new Set(texts)].slice(0, 120),
    dims: [...new Set(dims)].slice(0, 120),
    entityCount,
    bounds: { x0, y0, x1, y1 },
    insUnits: Number.isFinite(insUnits) ? insUnits : null,
  };
}

export function renderDxfPlan(dxf: DxfPlan, targetLongPx = 2400): HTMLCanvasElement {
  const { x0, y0, x1, y1 } = dxf.bounds;
  const w = x1 - x0, h = y1 - y0;
  const pad = Math.max(w, h) * 0.04;
  const scale = targetLongPx / (Math.max(w, h) + pad * 2);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(2, Math.round((w + pad * 2) * scale));
  canvas.height = Math.max(2, Math.round((h + pad * 2) * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const X = (x: number) => (x - x0 + pad) * scale;
  const Y = (y: number) => canvas.height - (y - y0 + pad) * scale;
  ctx.strokeStyle = "#111111";
  ctx.fillStyle = "#111111";
  ctx.lineWidth = Math.max(1.4, targetLongPx / 1100);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const p of dxf.prims) {
    if (p.kind === "poly") {
      if (!p.pts.length) continue;
      ctx.beginPath();
      p.pts.forEach(([x, y], idx) => {
        if (idx === 0) ctx.moveTo(X(x), Y(y));
        else ctx.lineTo(X(x), Y(y));
      });
      if (p.closed) ctx.closePath();
      ctx.stroke();
    } else if (p.kind === "arc") {
      ctx.beginPath();
      const a0 = (-p.a0 * Math.PI) / 180;
      let a1 = (-p.a1 * Math.PI) / 180;
      if (p.a1 - p.a0 >= 359) a1 = a0 - Math.PI * 2;
      ctx.arc(X(p.cx), Y(p.cy), Math.max(0.5, p.r * scale), a0, a1, true);
      ctx.stroke();
    } else {
      const px = Math.max(9, p.h * scale);
      ctx.save();
      ctx.translate(X(p.x), Y(p.y));
      ctx.rotate((-p.rot * Math.PI) / 180);
      ctx.font = `600 ${px}px sans-serif`;
      ctx.textBaseline = "alphabetic";
      ctx.fillText(p.text, 0, 0);
      ctx.restore();
    }
  }
  return canvas;
}

export function dxfHints(dxf: DxfPlan): string[] {
  const unitName: Record<number, string> = {
    1: "inches", 2: "feet", 4: "millimetres", 5: "centimetres", 6: "metres",
  };
  const hints: string[] = [];
  if (dxf.insUnits !== null && unitName[dxf.insUnits]) {
    hints.push(`DXF drawing units: ${unitName[dxf.insUnits]}`);
  }
  for (const d of dxf.dims) hints.push(`Dimension: ${d}`);
  for (const t of dxf.texts) hints.push(t);
  return hints.slice(0, 160);
}
