// D-1915: the one place the outlets ask for the night's health. Null with picks_health_gate off (the outlets then
// behave as before; the record is stored all the same).
import type { Client } from "@libsql/client";
import { getConfig } from "@/lib/config/store";
import { readNightHealth } from "./nightHealth";
import type { NightHealthView } from "./nightHealthTypes";
import type { CalendarRow } from "@/lib/data/calendar";

export async function nightGate(
  db: Pick<Client, "execute">,
  q: { market: string; now: string; calendar?: readonly CalendarRow[] },
): Promise<NightHealthView | null> {
  const on = Number(await getConfig(db as Client, "picks_health_gate")) === 1; // money-float-ok: a 0/1 flag
  return on ? readNightHealth(db, q) : null;
}
