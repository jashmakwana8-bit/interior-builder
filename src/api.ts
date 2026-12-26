/* Typed action client for the standalone deploy: every call POSTs
   { action, args } to /api/actions on the same site. Types come
   straight from the server action definitions (type-only import,
   erased at build). */
import type { Actions } from "../server/actions";
import type { z } from "zod";

type ActionMap = typeof Actions;
export type Api = {
  [K in keyof ActionMap]: (
    args: z.infer<ActionMap[K]["request"]>,
  ) => Promise<z.infer<ActionMap[K]["response"]>>;
};
export type ApiResponse<A extends Api, K extends keyof A> = Awaited<ReturnType<A[K] & ((...args: never[]) => unknown)>>;

async function callAction(action: string, args: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch("/api/actions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, args: args ?? {} }),
    });
  } catch {
    throw new Error("Could not reach the server. Check your connection and try again.");
  }
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) {
    throw new Error(body?.error ?? `Server error (${res.status}). Try again.`);
  }
  return body;
}

export const api = new Proxy({} as Api, {
  get(_target, prop) {
    if (typeof prop !== "string") return undefined;
    return (args: unknown) => callAction(prop, args);
  },
});

/* Input limits matching the server request schemas. */
export const FIELDS = {
  saveProject: { name: { maxLength: 120 } },
};

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
