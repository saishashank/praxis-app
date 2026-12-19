// Loads the TypeScript D-1912 entry (src/lib/research/in/cli.ts) from a plain .mjs script. Bundled like
// scripts/replay/engine.mjs with Vite's SSR build into node_modules/.cache/praxis-d1912/ (never committed). Nothing is
// downloaded; no secret is read here.
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const OUT_DIR = path.join(
  ROOT,
  "node_modules",
  ".cache",
  "praxis-d1912",
  `${process.pid}-${randomBytes(4).toString("hex")}`,
);

/** Bundle src/lib/research/in/cli.ts and return its exports ({ main, ... }). */
export async function loadD1912() {
  const { build } = await import("vite");
  mkdirSync(OUT_DIR, { recursive: true });
  const built = await build({
    root: ROOT,
    configFile: false,
    logLevel: "error",
    resolve: { alias: { "@": path.join(ROOT, "src") } },
    build: {
      ssr: path.join(ROOT, "src", "lib", "research", "in", "cli.ts"),
      outDir: OUT_DIR,
      emptyOutDir: true,
      minify: false,
      sourcemap: false,
      copyPublicDir: false,
      target: "node22",
    },
    ssr: { external: ["@libsql/client"] },
  });
  const result = Array.isArray(built) ? built[0] : built;
  const entry = result.output.find((o) => o.type === "chunk" && o.isEntry);
  if (!entry) throw new Error("the D-1912 bundle has no entry chunk");
  return import(pathToFileURL(path.join(OUT_DIR, entry.fileName)).href);
}
