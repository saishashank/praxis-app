// D-1899: a short, log-safe note of a caught error, for the nightly lines that used to say only
// "failed" (A2 events, learn steps, the ML shadow, the learning Cortex's learner). The logs carry fixed
// codes only, never a company, a title, a URL or a token (D-1857, SEC-110), so the note is built from
// fixed parts alone:
//   - the error class name (a plain identifier, e.g. RangeError, ForwardLedgerError);
//   - its `code` when it is a plain lower- or upper-case word (ForwardLedgerError "no_inputs", a libsql
//     driver code "SERVER_ERROR"); a stock code such as "BHP" is three upper-case letters and is dropped;
//   - the start of its message only when it is a lower-case phrase (e.g. "division by zero",
//     "bad published_at", "no trading day within # days after #"): digits become "#", and anything
//     after the first ":" (where our messages put the value) is dropped;
//   - the network code of its cause (D-1930: ECONNRESET, UND_ERR_SOCKET), so `fetch failed` says why.
// Example: `RangeError(division by zero)`, `ForwardLedgerError:no_inputs(no family inputs for #-#-#)`.

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const CODE_RE = /^(?:[a-z][a-z0-9_]{1,39}|[A-Z][A-Z0-9]*_[A-Z0-9_]{1,38})$/;
const CAUSE_RE = /^(?:E[A-Z]{4,19}|(?:UND|EAI)_[A-Z_]{3,36})$/;
const PHRASE_RE = /^[a-z][a-z0-9_# ./-]{0,59}$/;

/** The log-safe note of a caught value; "unknown" when nothing fixed can be said. */
export function errorNote(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  const name = NAME_RE.test(error.name) ? error.name : "Error";
  const raw = (error as { code?: unknown }).code;
  const code = typeof raw === "string" && CODE_RE.test(raw) ? `:${raw}` : "";
  const head = (error.message.split(":")[0] ?? "").replace(/\d+/g, "#").trim();
  const phrase = PHRASE_RE.test(head) ? `(${head})` : "";
  const why = (error.cause as { code?: unknown } | null | undefined)?.code;
  const cause = typeof why === "string" && CAUSE_RE.test(why) ? `[${why}]` : "";
  return `${name}${code}${phrase}${cause}`;
}
