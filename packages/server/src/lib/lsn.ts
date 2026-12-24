/** PostgreSQL LSN and WAL file name arithmetic. LSNs travel as text ("16/B374D848") and compute as bigint. */
export const parseLsn = (lsn: string): bigint => {
  const m = /^([0-9A-F]{1,8})\/([0-9A-F]{1,8})$/i.exec(lsn);
  if (!m) throw new Error(`Invalid LSN: ${lsn}`);
  return (BigInt(`0x${m[1]}`) << 32n) | BigInt(`0x${m[2]}`);
};
export const formatLsn = (v: bigint): string =>
  `${(v >> 32n).toString(16).toUpperCase()}/${(v & 0xffffffffn).toString(16).toUpperCase()}`;

export const DEFAULT_SEGMENT_SIZE = 16 * 1024 * 1024;
const hex8 = (n: bigint | number) => n.toString(16).toUpperCase().padStart(8, '0');

export const segmentName = (timeline: number, segno: bigint, segSize = DEFAULT_SEGMENT_SIZE): string => {
  const perId = 0x100000000n / BigInt(segSize);
  return hex8(timeline) + hex8(segno / perId) + hex8(segno % perId);
};
export const parseSegmentName = (name: string, segSize = DEFAULT_SEGMENT_SIZE) => {
  const m = /^([0-9A-F]{8})([0-9A-F]{8})([0-9A-F]{8})$/.exec(name);
  if (!m) return null;
  const perId = 0x100000000n / BigInt(segSize);
  return { timeline: Number.parseInt(m[1]!, 16), segno: BigInt(`0x${m[2]}`) * perId + BigInt(`0x${m[3]}`) };
};
export const segnoOf = (lsn: bigint, segSize = DEFAULT_SEGMENT_SIZE) => lsn / BigInt(segSize);
export const segmentStart = (segno: bigint, segSize = DEFAULT_SEGMENT_SIZE) => segno * BigInt(segSize);
export const historyName = (timeline: number) => `${hex8(timeline)}.history`;

export interface HistoryEntry {
  timeline: number;
  switchLsn: string;
}
/** Parses a timeline history file: each line is `<parent tli> <switch LSN> <reason>`. */
export const parseHistory = (content: string): HistoryEntry[] =>
  content
    .split('\n')
    .map((l) => /^\s*(\d+)\s+([0-9A-F]+\/[0-9A-F]+)/i.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ timeline: Number(m[1]), switchLsn: m[2]!.toUpperCase() }));
