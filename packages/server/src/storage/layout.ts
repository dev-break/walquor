/**
 * Repository layout. It is self-describing: a catalog can be rebuilt from object
 * names and backup.json files alone, without the metadata database.
 *
 *   walquor/v1/<instance>/instance.json
 *   walquor/v1/<instance>/backups/<backup>/base.tar.zst.age | <db>.dump.age | …
 *   walquor/v1/<instance>/backups/<backup>/backup.json          written last: the commit marker
 *   walquor/v1/<instance>/wal/<TLI>/<segment>.<sha256>.<coversUntilMs>.zst.age
 *   walquor/v1/<instance>/wal/<TLI>/<segment>.partial.<endLsnHex>.<sha256>.<ms>.zst.age
 *   walquor/v1/<instance>/wal/<TLI>/<TLI>.history.<sha256>.0.zst.age
 *
 * WAL names contain the plaintext hash, so a worker that lost its lease can never
 * replace a published segment with different content.
 */
export const ROOT = 'walquor/v1/';
export const instancePrefix = (instanceId: string) => `${ROOT}${instanceId}/`;
export const backupPrefix = (instanceId: string, backupId: string) =>
  `${instancePrefix(instanceId)}backups/${backupId}/`;
export const walPrefix = (instanceId: string) => `${instancePrefix(instanceId)}wal/`;

export type WalKind = 'segment' | 'partial' | 'history';
export interface WalName {
  kind: WalKind;
  name: string;
  sha256: string;
  coversUntilMs: number;
  endLsn?: bigint;
}
export function walKey(instanceId: string, w: WalName) {
  const mid =
    w.kind === 'partial' ? `.partial.${w.endLsn!.toString(16)}` : w.kind === 'history' ? '.history' : '';
  return `${walPrefix(instanceId)}${w.name.slice(0, 8)}/${w.name}${mid}.${w.sha256}.${w.coversUntilMs}.zst.age`;
}
export function parseWalKey(key: string): WalName | null {
  const file = key.split('/').pop()!;
  let m = /^([0-9A-F]{24})\.([0-9a-f]{64})\.(\d+)\.zst\.age$/.exec(file);
  if (m) return { kind: 'segment', name: m[1]!, sha256: m[2]!, coversUntilMs: Number(m[3]) };
  m = /^([0-9A-F]{24})\.partial\.([0-9a-f]+)\.([0-9a-f]{64})\.(\d+)\.zst\.age$/.exec(file);
  if (m)
    return {
      kind: 'partial',
      name: m[1]!,
      endLsn: BigInt(`0x${m[2]}`),
      sha256: m[3]!,
      coversUntilMs: Number(m[4]),
    };
  m = /^([0-9A-F]{8})\.history\.([0-9a-f]{64})\.(\d+)\.zst\.age$/.exec(file);
  if (m) return { kind: 'history', name: m[1]!, sha256: m[2]!, coversUntilMs: Number(m[3]) };
  return null;
}
