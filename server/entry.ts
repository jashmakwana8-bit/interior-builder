/* HTTP entry for the standalone deploy (Vercel Node function).
   Routes:
     POST /api/actions                      { action, args } — app actions
     GET  /api/health                       setup check (booleans only)
     GET  /api/bridge/jobs                  render queue (bridge secret)
     GET  /api/bridge/jobs/:id              full render pack
     POST /api/bridge/jobs/:id/claim        claim a render job
     POST /api/bridge/jobs/:id/result       submit finished photo
     POST /api/bridge/jobs/:id/fail         mark render failed
     GET  /api/bridge/plan-jobs             plan-reading queue
     GET  /api/bridge/plan-jobs/:id         full plan pack + instructions
     POST /api/bridge/plan-jobs/:id/claim   claim a plan job
     POST /api/bridge/plan-jobs/:id/result  submit extraction object
     POST /api/bridge/plan-jobs/:id/fail    mark plan reading failed
   Bridge routes require  Authorization: Bearer <BRIDGE_SECRET>
   where BRIDGE_SECRET comes from hosting env only — it is not in
   this code, the zip, or any client page. No API key of any kind
   is needed: plan reading and render photos both come back
   through this bridge. The two pilot sign-ins (Darshit / Neel)
   use the session token the app passes with each action; browser
   users are never owner. */
import { createHash, timingSafeEqual } from "node:crypto";
import { Actions } from "./actions";
import { makeCtx, type Ctx } from "./shim";
import { dbMode } from "./db";

export const config = { maxDuration: 300 };

type Req = {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  on(event: string, cb: (chunk?: Buffer) => void): void;
};
type Res = {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
};

const MAX_BODY = 30 * 1024 * 1024;

function send(res: Res, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

function readBody(req: Req): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk) => {
      if (!chunk) return;
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error("Request too large.")); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => reject(new Error("Could not read the request.")));
  });
}

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

function secretOk(req: Req): "ok" | "missing-env" | "wrong" {
  const secret = process.env.BRIDGE_SECRET?.trim();
  if (!secret) return "missing-env";
  const header = req.headers.authorization;
  const given = typeof header === "string" && header.startsWith("Bearer ")
    ? header.slice("Bearer ".length).trim()
    : "";
  if (!given) return "wrong";
  const a = Buffer.from(sha256Hex(given));
  const b = Buffer.from(sha256Hex(secret));
  return timingSafeEqual(a, b) ? "ok" : "wrong";
}

const bridgeCtx = () => makeCtx({ isOwner: true });
const userCtx = () => makeCtx(null);

type ActionName = keyof typeof Actions;

async function runAction(
  ctx: Ctx,
  name: string,
  args: unknown,
): Promise<{ status: number; body: unknown }> {
  const def = (Actions as Record<string, {
    request: { parse(v: unknown): unknown };
    handler(ctx: Ctx, args: never): Promise<unknown>;
  }>)[name];
  if (!def) return { status: 404, body: { error: `Unknown action: ${name}` } };
  let parsed: unknown;
  try {
    parsed = def.request.parse(args ?? {});
  } catch (e) {
    const issues = (e as { issues?: { path: (string | number)[]; message: string }[] }).issues;
    const detail = issues?.length
      ? issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
      : "Invalid request.";
    return { status: 400, body: { error: detail } };
  }
  const result = await def.handler(ctx, parsed as never);
  return { status: 200, body: result };
}

export default async function handler(req: Req, res: Res): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = (req.method ?? "GET").toUpperCase();

    if (path === "/api/health" && method === "GET") {
      send(res, 200, {
        ok: true,
        app: "Interior Builder",
        database: dbMode(),
        env: {
          SUPABASE_URL: !!process.env.SUPABASE_URL,
          SUPABASE_SERVICE_KEY: !!process.env.SUPABASE_SERVICE_KEY,
          BRIDGE_SECRET: !!process.env.BRIDGE_SECRET,
          DARSHIT_PIN: !!process.env.DARSHIT_PIN,
          NEEL_PIN: !!process.env.NEEL_PIN,
        },
      });
      return;
    }

    if (path === "/api/actions" && method === "POST") {
      const raw = await readBody(req);
      let payload: { action?: string; args?: unknown };
      try { payload = JSON.parse(raw) as typeof payload; }
      catch { send(res, 400, { error: "Request was not valid JSON." }); return; }
      const name = String(payload.action ?? "");
      const ctx = userCtx();
      const { status, body } = await runAction(ctx, name, payload.args);
      send(res, status, body);
      return;
    }

    if (path.startsWith("/api/bridge/")) {
      const auth = secretOk(req);
      if (auth === "missing-env") {
        send(res, 503, { ok: false, error: "BRIDGE_SECRET is not set in hosting settings yet." });
        return;
      }
      if (auth === "wrong") {
        send(res, 401, { ok: false, error: "Bridge secret is missing or wrong." });
        return;
      }
      const ctx = bridgeCtx();
      const jobMatch = path.match(/^\/api\/bridge\/jobs\/([^/]+)(\/(claim|result|fail))?$/);

      if (path === "/api/bridge/jobs" && method === "GET") {
        const status = url.searchParams.get("status") ?? undefined;
        const limitRaw = Number(url.searchParams.get("limit") ?? "");
        const args: Record<string, unknown> = {};
        if (status) args.status = status;
        if (Number.isFinite(limitRaw) && limitRaw > 0) args.limit = Math.min(50, Math.floor(limitRaw));
        const { status: code, body } = await runAction(ctx, "listRenderJobs" as ActionName, args);
        send(res, code, body);
        return;
      }
      if (jobMatch && !jobMatch[3] && method === "GET") {
        const { status, body } = await runAction(ctx, "getRenderJob", { jobId: decodeURIComponent(jobMatch[1]!) });
        send(res, status, body);
        return;
      }
      if (jobMatch && jobMatch[3] === "claim" && method === "POST") {
        await readBody(req).catch(() => "");
        const { status, body } = await runAction(ctx, "claimRenderJob", { jobId: decodeURIComponent(jobMatch[1]!) });
        send(res, status, body);
        return;
      }
      if (jobMatch && (jobMatch[3] === "result" || jobMatch[3] === "fail") && method === "POST") {
        const raw = await readBody(req);
        let payload: Record<string, unknown>;
        try { payload = JSON.parse(raw) as Record<string, unknown>; }
        catch { send(res, 400, { ok: false, error: "Request was not valid JSON." }); return; }
        const action = jobMatch[3] === "result" ? "submitRenderResult" : "failRenderJob";
        const { status, body } = await runAction(ctx, action, {
          ...payload,
          jobId: decodeURIComponent(jobMatch[1]!),
        });
        send(res, status, body);
        return;
      }
      const planMatch = path.match(/^\/api\/bridge\/plan-jobs\/([^/]+)(\/(claim|result|fail))?$/);
      if (path === "/api/bridge/plan-jobs" && method === "GET") {
        const status = url.searchParams.get("status") ?? undefined;
        const limitRaw = Number(url.searchParams.get("limit") ?? "");
        const args: Record<string, unknown> = {};
        if (status) args.status = status;
        if (Number.isFinite(limitRaw) && limitRaw > 0) args.limit = Math.min(50, Math.floor(limitRaw));
        const { status: code, body } = await runAction(ctx, "listPlanJobs" as ActionName, args);
        send(res, code, body);
        return;
      }
      if (planMatch && !planMatch[3] && method === "GET") {
        const { status, body } = await runAction(ctx, "getPlanJob", { jobId: decodeURIComponent(planMatch[1]!) });
        send(res, status, body);
        return;
      }
      if (planMatch && planMatch[3] === "claim" && method === "POST") {
        await readBody(req).catch(() => "");
        const { status, body } = await runAction(ctx, "claimPlanJob", { jobId: decodeURIComponent(planMatch[1]!) });
        send(res, status, body);
        return;
      }
      if (planMatch && (planMatch[3] === "result" || planMatch[3] === "fail") && method === "POST") {
        const raw = await readBody(req);
        let payload: Record<string, unknown>;
        try { payload = JSON.parse(raw) as Record<string, unknown>; }
        catch { send(res, 400, { ok: false, error: "Request was not valid JSON." }); return; }
        const action = planMatch[3] === "result" ? "submitPlanResult" : "failPlanJob";
        const { status, body } = await runAction(ctx, action, {
          ...payload,
          jobId: decodeURIComponent(planMatch[1]!),
        });
        send(res, status, body);
        return;
      }
      send(res, 404, { ok: false, error: "Unknown bridge route." });
      return;
    }

    send(res, 404, { error: "Not found." });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Server error. Try again.";
    send(res, 500, { error: message });
  }
}
