// Loads the TypeScript D-1912 entry (src/lib/research/in/cli.ts) from a plain .mjs script. Bundled like
// scripts/replay/engine.mjs with Vite's SSR build into node_modules/.cache/praxis-d1912/ (never committed). Nothing is
// downloaded; no secret is read here.
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
// One folder per process and entry, so parallel runs never empty each other's bundle.
const OUT = (tag) =>
  path.join(
    ROOT,
    "node_modules",
    ".cache",
    "praxis-d1912",
    `${process.pid}-${randomBytes(4).toString("hex")}-${tag}`,
  );

async function bundle(entryAbs, tag) {
  const { build } = await import("vite");
  const outDir = OUT(tag);
  mkdirSync(outDir, { recursive: true });
  const built = await build({
    root: ROOT,
    configFile: false,
    logLevel: "error",
    resolve: { alias: { "@": path.join(ROOT, "src") } },
    build: {
      ssr: entryAbs,
      outDir,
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
  if (!entry) throw new Error(`the D-1912 ${tag} bundle has no entry chunk`);
  return import(pathToFileURL(path.join(outDir, entry.fileName)).href);
}

/** Bundle src/lib/research/in/cli.ts and return its exports ({ main, ... }). */
export function loadD1912() {
  return bundle(path.join(ROOT, "src", "lib", "research", "in", "cli.ts"), "cli");
}

/** Bundle the report-only AU P6 cost provider (it imports the picks folder, which src/lib/research may not). */
export function loadAuCost() {
  return bundle(path.join(ROOT, "scripts", "research", "d1912", "auCost.ts"), "aucost");
}
