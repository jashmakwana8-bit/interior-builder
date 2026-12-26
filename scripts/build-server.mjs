// Bundles the server entry into api/index.js (the Vercel function).
import { build } from "esbuild";

await build({
  entryPoints: ["server/entry.ts"],
  outfile: "api/index.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  logLevel: "info",
});
console.log("api/index.js built");
