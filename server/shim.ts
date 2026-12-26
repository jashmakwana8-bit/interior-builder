/* Standalone replacements for the hosted-runtime helpers the app
   logic was written against: action definitions, the request context
   (viewer + database), and zod re-exported.
   There is NO inference service and NO API key in this deploy:
   plan reading and render photos both go through the bridge queue
   (BRIDGE_SECRET) exactly like each other. The inference stub below
   exists only so shared code typechecks; bridge mode never calls it. */
import { z } from "zod";
import { createDb, type Db } from "./db";

export { z };

export interface Viewer {
  isOwner?: boolean;
  source?: string;
  delegate?: string;
  onBehalfOf?: unknown;
}

export interface InferenceImage {
  dataBase64: string;
  mimeType: "image/jpeg" | "image/png";
  filename?: string;
  caption?: string;
}

export interface Ctx {
  viewer: Viewer | null;
  db<T = unknown>(): Db;
  inference: {
    complete<T>(
      prompt: string,
      opts: {
        schema: z.ZodType<T>;
        system?: string;
        images?: InferenceImage[];
        timeout_secs?: number;
      },
    ): Promise<T>;
  };
  invalidateQueries(): void;
}

export interface ActionDef<TReq, TRes> {
  description: string;
  request: z.ZodType<TReq>;
  response: z.ZodType<TRes>;
  handler(ctx: Ctx, args: TReq): Promise<TRes>;
}

export function defineAction<TReq, TRes>(def: ActionDef<TReq, TRes>): ActionDef<TReq, TRes> {
  return def;
}

const queueOnlyInference = {
  async complete<T>(): Promise<T> {
    throw new Error(
      "Plan reading goes through the queue on this site — no API key is used. Press Re-read image to send it again.",
    );
  },
};

export function makeCtx(viewer: Viewer | null): Ctx {
  const db = createDb();
  return {
    viewer,
    db: () => db,
    inference: queueOnlyInference,
    invalidateQueries: () => { /* the client polls; nothing to push */ },
  };
}
