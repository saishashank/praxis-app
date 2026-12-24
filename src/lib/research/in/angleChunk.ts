// D-1912 Stage 0: a reader for the M15 angle files (`angles_<year>.bin.gz`, layout "PXA1") that returns ONE angle's
// stored raw values per session and code. Used only for the AU rank-only turnover (report only): it hands the holding
// rule scores and nothing else; no price and no return is read. Pure (a buffer in, values out).
//   gzip of: "PXA1", u32 LE header length H, JSON header, zero padding to a 4-byte boundary, then 4-byte-aligned data
//   blocks addressed by `byteOffset` relative to the data start. Cell k of session i lies in [offsets[i], offsets[i+1]);
//   its code is codes[universeCodes[k]]; angle `raw[g]` is a Float32Array(cells) per grid point g.
import { gunzipSync } from "node:zlib";

type Ref = { byteOffset: number; length: number };
type Header = {
  magic: string;
  sessions: { t: number; d: string }[];
  codes: string[];
  offsets: Ref;
  universeCodes: Ref;
  angles: { id: string; raw: Ref[] }[];
};

const MAGIC = "PXA1";
const pad4 = (n: number): number => (n + 3) & ~3; // threshold-ok: 4-byte alignment

export type AngleSession = {
  readonly d: string;
  readonly values: readonly (readonly [string, number])[];
};

/** One angle's raw value per (session, code) of a chunk at grid point `grid`; NaN values are left out. */
export function readAngleRaw(file: Uint8Array, angleId: string, grid = 0): AngleSession[] {
  let buf = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  if (buf.toString("ascii", 0, 4) !== MAGIC) throw new Error("not a PXA1 chunk");
  const headerLen = buf.readUInt32LE(4);
  const header = JSON.parse(buf.toString("utf8", 8, 8 + headerLen)) as Header;
  const dataStart = 8 + pad4(headerLen);
  const view = <T extends Uint32Array | Uint16Array | Float32Array>(
    Ctor: { new (b: ArrayBuffer, o: number, n: number): T; BYTES_PER_ELEMENT: number },
    ref: Ref,
  ): T => {
    const copy = Buffer.alloc(ref.length * Ctor.BYTES_PER_ELEMENT);
    buf.copy(copy, 0, dataStart + ref.byteOffset, dataStart + ref.byteOffset + copy.length);
    return new Ctor(copy.buffer as ArrayBuffer, copy.byteOffset, ref.length);
  };
  const a = header.angles.find((x) => x.id === angleId);
  if (!a || !a.raw[grid]) throw new Error(`angle ${angleId} (grid ${grid}) is not in the chunk`);
  const offsets = view(Uint32Array, header.offsets);
  const codeIx = view(Uint16Array, header.universeCodes);
  const raw = view(Float32Array, a.raw[grid]!);
  return header.sessions.map((s, i) => {
    const values: [string, number][] = [];
    for (let k = offsets[i]!; k < offsets[i + 1]!; k++) {
      const v = raw[k]!;
      if (Number.isFinite(v)) values.push([header.codes[codeIx[k]!]!, v]);
    }
    return { d: s.d, values };
  });
}
