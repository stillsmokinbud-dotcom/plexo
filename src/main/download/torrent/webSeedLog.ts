import { appendFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'

// Why a web seed stopped delivering is otherwise invisible: a packaged app has no console to
// read, and the one thing the window can show — a network sitting at no speed — says nothing
// about whether the server refused, the connection dropped or nothing was asked of it. These
// lines are what makes that answerable without a debug build.

const FILE = 'web-seeds.log'
/** Past this the log starts over, so it can be left on without filling the disk. */
const MAX_BYTES = 1024 * 1024
/** Lines are gathered and written together: a failing seed can fail many times a second, and a
 * write per failure would put disk latency in the download's way. */
const FLUSH_MS = 2_000

let pending: string[] = []
let timer: NodeJS.Timeout | null = null
let writing: Promise<void> = Promise.resolve()

const path = (): string => join(app.getPath('userData'), FILE)

async function flush(): Promise<void> {
  const lines = pending
  pending = []
  if (lines.length === 0) return
  try {
    const file = path()
    const size = await stat(file).then(
      (info) => info.size,
      () => 0
    )
    const body = lines.join('\n') + '\n'
    if (size > MAX_BYTES) await writeFile(file, body, 'utf-8')
    else await appendFile(file, body, 'utf-8')
  } catch {
    // Diagnostics must never be the reason a download stops.
  }
}

/** Records one line about a web seed, with the time it happened. */
export function logWebSeed(message: string): void {
  pending.push(`${new Date().toISOString()} ${message}`)
  // A burst that outruns the timer is written at once rather than held.
  if (pending.length >= 200) {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    writing = writing.then(flush)
    return
  }
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    writing = writing.then(flush)
  }, FLUSH_MS)
  timer.unref?.()
}

/** Writes out what is held. Called on quit so the last failures before a crash aren't lost. */
export function flushWebSeedLog(): Promise<void> {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  writing = writing.then(flush)
  return writing
}
