// WebGL1 renderer: cached buffers, per-item model matrix (drag = matrix
// change only, no geometry rebuild). Realism pass: PCF shadow map from a
// warm sun, ceiling/lamp point lights, hemisphere ambient, procedural
// material detail in the fragment shader (wood planks + grain, tile /
// marble, wall paint, fabric weave, rug weave), ACES filmic tone mapping
// with sRGB in/out so whites hold and corners keep warm detail.

export type Mat4 = Float32Array;

export function matIdentity(): Mat4 {
  const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m;
}
export function matMultiply(a: Mat4, b: Mat4): Mat4 {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r]! * b[c * 4 + k]!;
    o[c * 4 + r] = s;
  }
  return o;
}
export function matPerspective(fovY: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovY / 2);
  const m = new Float32Array(16);
  m[0] = f / aspect; m[5] = f;
  m[10] = (far + near) / (near - far); m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}
export function matOrtho(l: number, r: number, b: number, t: number, near: number, far: number): Mat4 {
  const m = matIdentity();
  m[0] = 2 / (r - l); m[5] = 2 / (t - b); m[10] = -2 / (far - near);
  m[12] = -(r + l) / (r - l); m[13] = -(t + b) / (t - b); m[14] = -(far + near) / (far - near);
  return m;
}
export function matLookAt(eye: number[], center: number[], up: number[]): Mat4 {
  const z = norm3([eye[0]! - center[0]!, eye[1]! - center[1]!, eye[2]! - center[2]!]);
  const x = norm3(cross3(up, z));
  const y = cross3(z, x);
  const m = matIdentity();
  m[0] = x[0]!; m[4] = x[1]!; m[8] = x[2]!;
  m[1] = y[0]!; m[5] = y[1]!; m[9] = y[2]!;
  m[2] = z[0]!; m[6] = z[1]!; m[10] = z[2]!;
  m[12] = -dot3(x, eye); m[13] = -dot3(y, eye); m[14] = -dot3(z, eye);
  return m;
}
export function matModel(tx: number, ty: number, tz: number, rotY: number, sx = 1, sy = 1, sz = 1): Mat4 {
  const c = Math.cos(rotY), s = Math.sin(rotY);
  const m = matIdentity();
  m[0] = c * sx; m[2] = -s * sx;
  m[5] = sy;
  m[8] = s * sz; m[10] = c * sz;
  m[12] = tx; m[13] = ty; m[14] = tz;
  return m;
}
export function cross3(a: number[], b: number[]): number[] {
  return [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
}
export function dot3(a: number[], b: number[]): number { return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!; }
export function norm3(a: number[]): number[] {
  const l = Math.hypot(a[0]!, a[1]!, a[2]!) || 1;
  return [a[0]! / l, a[1]! / l, a[2]! / l];
}

export interface DrawItem {
  key: string;
  data?: Float32Array; // uploaded once per key
  matrix: Mat4;
  mode?: "triangles" | "lines";
  alpha?: number;
  flat?: boolean; // unlit (outlines, grid, contact-shadow planes)
  glass?: boolean; // transparent with fresnel sheen, casts no shadow
  noShadow?: boolean;
}

export interface DrawOptions {
  /** scene centre (x,z) + radius in feet, for the sun shadow camera */
  center?: [number, number];
  radius?: number;
  ceilingY?: number;
  /** warm point lights: ceiling lights, fan light, pendants, bedside lamps */
  points?: { pos: [number, number, number]; intensity: number }[];
  shadowSize?: number;
  exposure?: number;
  /** eye-level interior (walk / render camera): stronger warm fill */
  indoor?: boolean;
}

const VERT = `
attribute vec3 aPos; attribute vec3 aNorm; attribute vec3 aColor;
uniform mat4 uMVP; uniform mat4 uModel;
varying vec3 vColor; varying vec3 vNorm; varying vec3 vWorld;
void main(){
  vec4 wp = uModel * vec4(aPos,1.0);
  vWorld = wp.xyz;
  vNorm = normalize(mat3(uModel) * aNorm);
  vColor = aColor;
  gl_Position = uMVP * vec4(aPos,1.0);
}`;

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec3 vColor; varying vec3 vNorm; varying vec3 vWorld;
uniform float uAlpha; uniform float uFlat; uniform float uGlass;
uniform vec3 uCam; uniform vec3 uSunDir; uniform mat4 uLightVP;
uniform sampler2D uShadowMap; uniform float uShadowTexel; uniform float uUseShadow;
uniform float uExposure; uniform float uCeilY; uniform float uIndoor;
uniform vec4 uPoints[4];

float hash12(vec2 p){
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p){
  vec2 i = floor(p); vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash12(i); float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0)); float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p){
  float v = 0.0; float a = 0.55;
  for(int i = 0; i < 2; i++){ v += a * vnoise(p); p = p * 2.13 + 17.7; a *= 0.5; }
  return v;
}
vec3 aces(vec3 x){
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}
float unpackDepth(vec4 rgba){
  return dot(rgba, vec4(1.0, 1.0 / 255.0, 1.0 / 65025.0, 1.0 / 16581375.0));
}
float shadowFactor(vec3 wp, vec3 n){
  if(uUseShadow < 0.5) return 1.0;
  vec4 lp = uLightVP * vec4(wp + n * 0.045, 1.0);
  vec3 proj = lp.xyz / lp.w;
  vec2 uv = proj.xy * 0.5 + 0.5;
  float depth = proj.z * 0.5 + 0.5;
  if(uv.x < 0.001 || uv.x > 0.999 || uv.y < 0.001 || uv.y > 0.999 || depth > 1.0) return 1.0;
  float bias = 0.0016;
  float lit = 0.0;
  for(int x = 0; x <= 1; x++){
    for(int y = 0; y <= 1; y++){
      vec2 off = (vec2(float(x), float(y)) - 0.5) * uShadowTexel * 2.6;
      float d = unpackDepth(texture2D(uShadowMap, uv + off));
      lit += (depth - bias <= d) ? 1.0 : 0.0;
    }
  }
  return lit / 4.0;
}

void main(){
  vec3 base = pow(vColor, vec3(2.2)); // vertex colours are sRGB hex
  vec3 n = normalize(vNorm);
  if(!gl_FrontFacing) n = -n;
  vec3 V = normalize(uCam - vWorld);

  if(uFlat > 0.5){
    gl_FragColor = vec4(vColor, uAlpha);
    return;
  }
  if(uGlass > 0.5){
    float fres = pow(1.0 - abs(dot(n, V)), 3.0);
    vec3 gcol = mix(vec3(0.55, 0.68, 0.74), vec3(0.95, 0.98, 1.0), fres * 0.85);
    float sunGlint = pow(max(dot(reflect(-uSunDir, n), V), 0.0), 60.0) * 0.5;
    gl_FragColor = vec4(gcol + sunGlint, uAlpha + fres * 0.35);
    return;
  }

  /* ---- procedural material detail (multiplier + spec character) ---- */
  float mx = max(vColor.r, max(vColor.g, vColor.b));
  float mn = min(vColor.r, min(vColor.g, vColor.b));
  float sat = mx - mn;
  float lum = dot(vColor, vec3(0.299, 0.587, 0.114));
  vec3 an = abs(n);
  vec2 uv = an.y > 0.7 ? vWorld.xz : (an.x > an.z ? vWorld.zy : vWorld.xy);
  float detail = 1.0;
  float specAmt = 0.05;
  float specPow = 18.0;

  if(n.y > 0.85 && vWorld.y < 0.075){
    if(sat > 0.10){
      // wood floor: 150mm planks, staggered joints, grain streaks
      float row = floor(vWorld.z / 0.49);
      float rowHash = hash12(vec2(row, 7.0));
      float jointX = vWorld.x + rowHash * 6.0;
      float plank = floor(jointX / 7.0);
      float plankShade = 0.86 + hash12(vec2(row, plank)) * 0.24;
      float grain = vnoise(vec2(vWorld.x * 1.6, vWorld.z * 46.0 + rowHash * 31.0));
      float grain2 = vnoise(vec2(vWorld.x * 6.0, vWorld.z * 130.0));
      float seamRow = smoothstep(0.0, 0.035, fract(vWorld.z / 0.49)) * smoothstep(1.0, 0.965, fract(vWorld.z / 0.49));
      float seamJoint = smoothstep(0.0, 0.008, fract(jointX / 7.0)) * smoothstep(1.0, 0.992, fract(jointX / 7.0));
      detail = plankShade * (0.90 + grain * 0.16 + grain2 * 0.06) * mix(0.82, 1.0, seamRow) * mix(0.95, 1.0, seamJoint);
      specAmt = 0.24; specPow = 44.0; // satin wood sheen with reflection
    } else {
      // tile / marble floor: 600mm tiles, grout, veining on pale stone
      vec2 g = abs(fract(vWorld.xz / 1.97) - 0.5);
      float grout = smoothstep(0.5, 0.478, max(g.x, g.y));
      float tileShade = 0.96 + hash12(floor(vWorld.xz / 1.97)) * 0.07;
      float vein = lum > 0.72 ? pow(1.0 - abs(fbm(vWorld.xz * 1.4) * 2.0 - 1.0), 6.0) * 0.16 : 0.0;
      detail = tileShade * mix(0.72, 1.0, grout) * (1.0 - vein) * (0.97 + fbm(vWorld.xz * 9.0) * 0.05);
      specAmt = 0.44; specPow = 84.0; // glossy tile/marble reflection
    }
  } else if(n.y > 0.85 && vWorld.y < 0.30 && sat > 0.08){
    // rug pile: woven noise + soft diamond pattern
    float weave = vnoise(vWorld.xz * 55.0) * 0.10 + vnoise(vWorld.xz * 13.0) * 0.08;
    float diamond = sin((vWorld.x + vWorld.z) * 4.4) * sin((vWorld.x - vWorld.z) * 4.4);
    detail = 0.90 + weave + smoothstep(0.72, 0.95, diamond) * 0.07;
    specAmt = 0.0;
  } else if(an.y < 0.6 && lum > 0.70 && sat < 0.20){
    // painted wall: subtle plaster variation, no flat grey
    detail = 0.965 + fbm(uv * 5.0) * 0.055 + vnoise(uv * 42.0) * 0.02;
    specAmt = 0.03; specPow = 12.0;
  } else if(sat > 0.07){
    // wood veneer / fabric: stretched grain + fine weave
    float grain = vnoise(vec2(uv.x * 2.4, uv.y * 30.0));
    float weave = vnoise(uv * 64.0);
    float threads = sin(uv.x * 240.0) * sin(uv.y * 240.0) * 0.014;
    float soft = fbm(uv * 3.0) * 0.05;
    detail = 0.93 + grain * 0.07 + weave * 0.03 + threads + soft;
    specAmt = lum < 0.45 ? 0.10 : 0.04; // darker wood = satin, fabric = matte
    specPow = 26.0;
  } else {
    // ceramic / metal / appliance: faint variation, clearer reflection
    detail = 0.97 + fbm(uv * 8.0) * 0.045;
    specAmt = lum > 0.55 ? 0.34 : 0.22;
    specPow = 64.0;
  }
  vec3 albedo = base * detail;

  /* ---- lighting: warm sun + hemisphere + ceiling/lamp points ---- */
  float shadow = shadowFactor(vWorld, n);
  float sunDiff = clamp((dot(n, uSunDir) + 0.28) / 1.28, 0.0, 1.0);
  vec3 sunCol = vec3(1.0, 0.88, 0.70) * (uIndoor > 0.5 ? 0.72 : 0.90);
  vec3 light = sunCol * sunDiff * mix(0.22, 1.0, shadow);

  float hemi = 0.5 + 0.5 * n.y;
  vec3 ambient = mix(vec3(0.23, 0.18, 0.13), vec3(0.39, 0.35, 0.29), hemi);
  ambient *= uIndoor > 0.5 ? 1.04 : 1.0;
  light += ambient;

  // warm bounce fill from the opposite side, keeps shadow sides readable
  vec3 fillDir = normalize(vec3(-0.5, 0.45, -0.55));
  light += vec3(0.48, 0.42, 0.34) * clamp(dot(n, fillDir), 0.0, 1.0) * 0.17;

  for(int i = 0; i < 4; i++){
    vec4 pt = uPoints[i];
    if(pt.w <= 0.001) continue;
    vec3 toL = pt.xyz - vWorld;
    float dist = length(toL);
    vec3 L = toL / max(dist, 0.001);
    float atten = pt.w / (1.0 + 0.09 * dist * dist);
    float diff = clamp((dot(n, L) + 0.35) / 1.35, 0.0, 1.0);
    light += vec3(1.0, 0.82, 0.56) * diff * atten;
  }

  vec3 col = albedo * light;

  // specular: sun + a soft ceiling sheen on horizontal surfaces
  vec3 H = normalize(uSunDir + V);
  col += vec3(1.0, 0.93, 0.82) * pow(max(dot(n, H), 0.0), specPow) * specAmt * mix(0.25, 1.0, shadow);
  if(n.y > 0.85) col += vec3(1.0, 0.9, 0.75) * pow(max(dot(reflect(-V, n), vec3(0.0, 1.0, 0.0)), 0.0), 8.0) * specAmt * 0.35;

  // LED strips / bulbs / cove glow warm (saturated warm-white only,
  // so cream walls and bedding never glow flat)
  float emissive = smoothstep(0.80, 0.90, lum) * smoothstep(0.16, 0.30, vColor.r - vColor.b);
  col += vec3(1.0, 0.80, 0.50) * emissive * 1.05;

  // contact / corner AO: floor line and ceiling line on vertical surfaces
  if(an.y < 0.6){
    float floorAO = mix(0.72, 1.0, smoothstep(0.0, 0.85, vWorld.y));
    float ceilAO = mix(0.84, 1.0, smoothstep(0.0, 1.1, uCeilY - vWorld.y));
    col *= floorAO * ceilAO;
  }

  col = aces(col * uExposure);
  col = pow(col, vec3(1.0 / 2.2));
  gl_FragColor = vec4(col, uAlpha);
}`;

const DEPTH_VERT = `
attribute vec3 aPos;
uniform mat4 uMVP;
void main(){ gl_Position = uMVP * vec4(aPos, 1.0); }`;
const DEPTH_FRAG = `
precision highp float;
vec4 packDepth(float d){
  vec4 enc = fract(d * vec4(1.0, 255.0, 65025.0, 16581375.0));
  enc -= enc.yzww * vec4(1.0 / 255.0, 1.0 / 255.0, 1.0 / 255.0, 0.0);
  return enc;
}
void main(){ gl_FragColor = packDepth(gl_FragCoord.z); }`;

export class Renderer {
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;
  private depthProg: WebGLProgram;
  private buffers = new Map<string, { buf: WebGLBuffer; count: number }>();
  private loc: Record<string, number> = {};
  private uni: Record<string, WebGLUniformLocation | null> = {};
  private depthLoc = 0;
  private depthUni: WebGLUniformLocation | null = null;
  private shadowTex: WebGLTexture | null = null;
  private shadowFbo: WebGLFramebuffer | null = null;
  private shadowSize = 0;
  private frameEmaMs = 16;
  private slowFrames = 0;
  private qualityStep = 0; // 0 full, 1 smaller shadow, 2 no shadow + lower res
  ok = true;

  constructor(private canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl", { antialias: true, alpha: false });
    if (!gl) { this.ok = false; throw new Error("WebGL not available"); }
    this.gl = gl;
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? "shader");
      return sh;
    };
    const link = (vert: string, frag: string) => {
      const prog = gl.createProgram()!;
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, vert));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, frag));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "link");
      return prog;
    };
    this.prog = link(VERT, FRAG);
    this.depthProg = link(DEPTH_VERT, DEPTH_FRAG);
    for (const n of ["aPos", "aNorm", "aColor"]) this.loc[n] = gl.getAttribLocation(this.prog, n);
    for (const n of ["uMVP", "uModel", "uAlpha", "uFlat", "uGlass", "uCam", "uSunDir", "uLightVP",
      "uShadowMap", "uShadowTexel", "uUseShadow", "uExposure", "uCeilY", "uIndoor", "uPoints[0]"]) {
      this.uni[n] = gl.getUniformLocation(this.prog, n);
    }
    this.depthLoc = gl.getAttribLocation(this.depthProg, "aPos");
    this.depthUni = gl.getUniformLocation(this.depthProg, "uMVP");
  }

  resize() {
    const cap = this.qualityStep >= 2 ? 1.0 : 1.5;
    const dpr = Math.min(window.devicePixelRatio || 1, cap);
    const w = Math.max(2, Math.floor(this.canvas.clientWidth * dpr));
    const h = Math.max(2, Math.floor(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
    }
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    return this.canvas.width / this.canvas.height;
  }

  private bufferFor(item: DrawItem) {
    let entry = this.buffers.get(item.key);
    if (!entry && item.data) {
      const gl = this.gl;
      const buf = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, item.data, gl.STATIC_DRAW);
      entry = { buf, count: item.data.length / 9 };
      if (this.buffers.size > 400) { // simple cache bound
        const first = this.buffers.keys().next().value as string;
        const old = this.buffers.get(first);
        if (old) gl.deleteBuffer(old.buf);
        this.buffers.delete(first);
      }
      this.buffers.set(item.key, entry);
    }
    return entry;
  }

  private ensureShadowTarget(size: number): boolean {
    const gl = this.gl;
    if (this.shadowTex && this.shadowSize === size) return true;
    if (this.shadowTex) gl.deleteTexture(this.shadowTex);
    if (this.shadowFbo) gl.deleteFramebuffer(this.shadowFbo);
    this.shadowTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.shadowFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.shadowTex, 0);
    const depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, size, size);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.shadowSize = complete ? size : 0;
    return complete;
  }

  draw(items: DrawItem[], viewProj: Mat4, camPos: number[], clear: [number, number, number], opts: DrawOptions = {}) {
    const drawStart = performance.now();
    const gl = this.gl;
    const center = opts.center ?? [6, 5];
    const radius = Math.max(6, opts.radius ?? 14);
    const sunDir = norm3([0.55, 0.95, 0.65]); // warm daylight from south-east, high
    let shadowSize = opts.shadowSize ?? 1024;
    if (this.qualityStep === 1) shadowSize = Math.min(shadowSize, 512);
    if (this.qualityStep >= 2) shadowSize = 0;

    /* ---- shadow pass ---- */
    let lightVP = matIdentity();
    let useShadow = 0;
    if (shadowSize > 0 && this.ensureShadowTarget(shadowSize)) {
      const eye = [center[0] + sunDir[0]! * radius * 2.2, sunDir[1]! * radius * 2.2, center[1] + sunDir[2]! * radius * 2.2];
      lightVP = matMultiply(
        matOrtho(-radius, radius, -radius, radius, 0.5, radius * 4.6),
        matLookAt(eye, [center[0], 0, center[1]], [0, 1, 0]),
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
      gl.viewport(0, 0, shadowSize, shadowSize);
      gl.clearColor(1, 1, 1, 1);
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(2.0, 4.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(this.depthProg);
      for (const item of items) {
        if (item.mode === "lines" || item.flat || item.glass || item.noShadow || (item.alpha ?? 1) < 1) continue;
        const entry = this.bufferFor(item);
        if (!entry) continue;
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        gl.enableVertexAttribArray(this.depthLoc);
        gl.vertexAttribPointer(this.depthLoc, 3, gl.FLOAT, false, 36, 0);
        gl.uniformMatrix4fv(this.depthUni, false, matMultiply(lightVP, item.matrix));
        gl.drawArrays(gl.TRIANGLES, 0, entry.count);
      }
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      useShadow = 1;
    }

    /* ---- main pass ---- */
    gl.clearColor(clear[0], clear[1], clear[2], 1);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.uniform3f(this.uni.uCam!, camPos[0]!, camPos[1]!, camPos[2]!);
    gl.uniform3f(this.uni.uSunDir!, sunDir[0]!, sunDir[1]!, sunDir[2]!);
    gl.uniformMatrix4fv(this.uni.uLightVP!, false, lightVP);
    gl.uniform1f(this.uni.uUseShadow!, useShadow);
    gl.uniform1f(this.uni.uShadowTexel!, 1 / shadowSize);
    gl.uniform1f(this.uni.uExposure!, opts.exposure ?? 1.0);
    gl.uniform1f(this.uni.uCeilY!, opts.ceilingY ?? 10);
    gl.uniform1f(this.uni.uIndoor!, opts.indoor ? 1 : 0);
    const points = new Float32Array(16);
    (opts.points ?? []).slice(0, 4).forEach((pt, i) => {
      points[i * 4] = pt.pos[0]; points[i * 4 + 1] = pt.pos[1];
      points[i * 4 + 2] = pt.pos[2]; points[i * 4 + 3] = pt.intensity;
    });
    if (this.uni["uPoints[0]"]) gl.uniform4fv(this.uni["uPoints[0]"]!, points);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.uniform1i(this.uni.uShadowMap!, 0);

    const opaque = items.filter((i) => (i.alpha ?? 1) >= 1 && !i.glass);
    const trans = items.filter((i) => (i.alpha ?? 1) < 1 || i.glass);
    const render = (list: DrawItem[], transparent: boolean) => {
      if (transparent) { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); }
      for (const item of list) {
        const entry = this.bufferFor(item);
        if (!entry) continue;
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        const stride = 36;
        gl.enableVertexAttribArray(this.loc.aPos!);
        gl.vertexAttribPointer(this.loc.aPos!, 3, gl.FLOAT, false, stride, 0);
        gl.enableVertexAttribArray(this.loc.aNorm!);
        gl.vertexAttribPointer(this.loc.aNorm!, 3, gl.FLOAT, false, stride, 12);
        gl.enableVertexAttribArray(this.loc.aColor!);
        gl.vertexAttribPointer(this.loc.aColor!, 3, gl.FLOAT, false, stride, 24);
        gl.uniformMatrix4fv(this.uni.uModel!, false, item.matrix);
        gl.uniformMatrix4fv(this.uni.uMVP!, false, matMultiply(viewProj, item.matrix));
        gl.uniform1f(this.uni.uAlpha!, item.alpha ?? 1);
        gl.uniform1f(this.uni.uFlat!, item.flat ? 1 : 0);
        gl.uniform1f(this.uni.uGlass!, item.glass ? 1 : 0);
        gl.drawArrays(item.mode === "lines" ? gl.LINES : gl.TRIANGLES, 0, entry.count);
      }
      if (transparent) { gl.disable(gl.BLEND); gl.depthMask(true); }
    };
    render(opaque, false);
    render(trans, true);
    // Adaptive quality: if frames stay slow (weak GPU / software GL),
    // step down shadow resolution, then shadows + pixel ratio, so the
    // editor always stays responsive instead of blocking the page.
    const frameMs = performance.now() - drawStart;
    this.frameEmaMs = this.frameEmaMs * 0.9 + frameMs * 0.1;
    if (this.frameEmaMs > 45 && this.qualityStep < 2) {
      if (++this.slowFrames > 24) { this.qualityStep++; this.slowFrames = 0; this.frameEmaMs = 16; }
    } else this.slowFrames = 0;
  }

  dispose() {
    const gl = this.gl;
    for (const e of this.buffers.values()) gl.deleteBuffer(e.buf);
    this.buffers.clear();
    if (this.shadowTex) gl.deleteTexture(this.shadowTex);
    if (this.shadowFbo) gl.deleteFramebuffer(this.shadowFbo);
  }
}
