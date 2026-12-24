// Loads the TypeScript risk-look entry (scripts/research/risk/appKit.ts) from a plain .mjs script, bundled with Vite's
// SSR build into node_modules/.cache/praxis-risk/ (never committed). Nothing is downloaded; no secret is read here.
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Bundle the entry and return its exports ({ main, appKit }). */
export async function loadRisk() {
  const { build } = await import("vite");
  // one folder per process, so parallel runs never empty each other's bundle
  const outDir = path.join(
    ROOT,
    "node_modules",
    ".cache",
    "praxis-risk",
    `${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  mkdirSync(outDir, { recursive: true });
  const built = await build({
    root: ROOT,
    configFile: false,
    logLevel: "error",
    resolve: { alias: { "@": path.join(ROOT, "src") } },
    build: {
      ssr: path.join(ROOT, "scripts", "research", "risk", "appKit.ts"),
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
  if (!entry) throw new Error("the risk-look bundle has no entry chunk");
  return import(pathToFileURL(path.join(outDir, entry.fileName)).href);
}
