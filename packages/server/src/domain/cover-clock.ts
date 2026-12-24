/**
 * Knows which source time a WAL position covers. Samples are pairs of (time, flushed LSN) taken on the source:
 * a stored position covers the latest sample whose LSN it includes.
 *
 * Asking is free of side effects. An upload that is retried must get the same answer as the first time: a later
 * answer would claim commits that are in the following segments, and a recovery would stop too early.
 */
export class CoverClock {
  #samples: { at: string; lsn: bigint }[] = [];
  #base: { at: string; lsn: bigint } | null = null;

  add(at: string, lsn: bigint) {
    this.#samples.push({ at, lsn });
    // Under a long storage outage old samples are thinned out. This can only make answers more careful.
    if (this.#samples.length > 20_000) this.#samples = this.#samples.filter((_, i) => i % 2 === 0);
  }
  at(lsn: bigint): string | null {
    let found = this.#base && this.#base.lsn <= lsn ? this.#base.at : null;
    for (const s of this.#samples) {
      if (s.lsn > lsn) break;
      found = s.at;
    }
    return found;
  }
  /** Forgets samples that are no longer needed because everything up to `lsn` was recorded in the catalog. */
  recorded(lsn: bigint) {
    while (this.#samples.length && this.#samples[0]!.lsn <= lsn) this.#base = this.#samples.shift()!;
  }
}
