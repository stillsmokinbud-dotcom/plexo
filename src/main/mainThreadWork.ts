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
// Kept apart from the work that blocks. Waiting on a disk doesn't stop the thread doing
// something else, so counting it as work the thread was held by would explain lateness that it
// did not cause — and send the next fix at the wrong thing.
const waits = new Map<string, Tally>()

/** Work taking less than this isn't worth a line of its own in the report. */
const WORTH_REPORTING_MS = 50

function add(into: Map<string, Tally>, label: string, ms: number): void {
  const tally = into.get(label) ?? { ms: 0, calls: 0, worst: 0 }
  tally.ms += ms
  tally.calls += 1
  tally.worst = Math.max(tally.worst, ms)
  into.set(label, tally)
}

/** Notes that `label` held the thread for `ms`. */
export function record(label: string, ms: number): void {
  add(tallies, label, ms)
}

/** Notes `ms` spent waiting on something else — a disk, a socket — which the thread was free to
 * do other work during. Reported, but never counted as work that held it. */
export function recordWaiting(label: string, ms: number): void {
  add(waits, label, ms)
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
  const describe = (entries: Map<string, Tally>): string[] =>
    [...entries.entries()]
      .filter(([, tally]) => tally.ms >= WORTH_REPORTING_MS)
      .sort((a, b) => b[1].ms - a[1].ms)
      .map(
        ([label, tally]) =>
          `${label} ${(tally.ms / 1000).toFixed(1)}s in ${tally.calls}` +
          (tally.calls > 1 ? ` (worst ${Math.round(tally.worst)}ms)` : '')
      )
  const lines = [...describe(tallies), ...describe(waits)]
  tallies.clear()
  waits.clear()
  return lines.length > 0 ? lines.join(' · ') : null
}

/** Everything measured since the last report, in ms — to compare against tick lateness. */
export function accountedMs(): number {
  let total = 0
  for (const tally of tallies.values()) total += tally.ms
  return total
}
