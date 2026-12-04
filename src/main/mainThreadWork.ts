// Everything the download does and everything the window draws run on the one thread. When that
// thread is busy for more than about five seconds Windows paints "Not Responding" over the
// window, whether or not anything is wrong. Knowing that it was busy is not enough to fix it:
// what is needed is which work it was busy with, and for how long.
//
// `timed` wraps work that blocks, and the totals are reported alongside the tick lateness that
// the same stretch of time produced. Lateness the labels don't account for is the useful part —
// it says the time went somewhere not measured here (reading the file off the disk, or inside
// the torrent engine) rather than anywhere this module can see.

interface Tally {
  ms: number
  calls: number
  worst: number
}

const tallies = new Map<string, Tally>()

/** Work taking less than this isn't worth a line of its own in the report. */
const WORTH_REPORTING_MS = 50

/** Notes that `label` held the thread for `ms`. */
export function record(label: string, ms: number): void {
  const tally = tallies.get(label) ?? { ms: 0, calls: 0, worst: 0 }
  tally.ms += ms
  tally.calls += 1
  tally.worst = Math.max(tally.worst, ms)
  tallies.set(label, tally)
}

/** Runs `work`, noting how long the thread spent in it. For work that blocks: an async function
 * would measure how long it took to finish, which is not the same as how long nothing else could
 * run, and it is the second that puts the box on the window. */
export function timed<T>(label: string, work: () => T): T {
  const started = performance.now()
  try {
    return work()
  } finally {
    record(label, performance.now() - started)
  }
}

/** What has been measured since the last time this was called, worst first, and clears it.
 * Returns null when nothing measured reached WORTH_REPORTING_MS. */
export function takeReport(): string | null {
  const lines = [...tallies.entries()]
    .filter(([, tally]) => tally.ms >= WORTH_REPORTING_MS)
    .sort((a, b) => b[1].ms - a[1].ms)
    .map(
      ([label, tally]) =>
        `${label} ${(tally.ms / 1000).toFixed(1)}s in ${tally.calls}` +
        (tally.calls > 1 ? ` (worst ${Math.round(tally.worst)}ms)` : '')
    )
  tallies.clear()
  return lines.length > 0 ? lines.join(' · ') : null
}

/** Everything measured since the last report, in ms — to compare against tick lateness. */
export function accountedMs(): number {
  let total = 0
  for (const tally of tallies.values()) total += tally.ms
  return total
}
