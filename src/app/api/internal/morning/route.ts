// Signed Morning Brief and attention reminder from the Worker slot `morning` (M5 T13, decision 28). POST only.
import { TursoNonceStore } from "@/lib/security/replay";
import { authDb, mainDb } from "@/lib/db/client";
import { sydneyDate } from "@/lib/data/pipeline/rules.mjs";
import { createMorningHandler } from "@/lib/health/morningRoute";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(req: Request): Promise<Response> {
  const env = process.env;
  return createMorningHandler({
    env,
    store: new TursoNonceStore(env.TURSO_MAIN_URL, env.TURSO_MAIN_TOKEN),
    nowSec: () => Math.floor(Date.now() / 1000),
    today: (nowSec) => sydneyDate(nowSec * 1000),
    ctx: () => ({ db: mainDb(), env }),
    auth: () => authDb(),
  })(req);
}
