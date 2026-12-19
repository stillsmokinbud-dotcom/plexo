import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { app, type BrowserWindow, screen } from 'electron'
import { IpcChannels } from '../shared/ipc-channels'
import type { BrowserContext, PendingLink } from '../shared/types'

// Links the OS hands Plexo (a magnet link clicked in a browser, a .torrent or .nzb opened from the
// file manager) or the browser extension does. They're never started on their own: the user still sees
// what the link is and presses Start.

/** The browser's sign-in stays in main: the window never sees it. */
export interface Offer extends Omit<PendingLink, 'id'> {
  browser?: BrowserContext
}

// Every link is kept here until it's started or let go, not handed over once: the browser has
// already dropped its copy, and the window's own list is lost when the window closes or reloads.
const links = new Map<string, Offer>()

/** A magnet link, or the path of a .torrent or .nzb file that exists; anything else isn't
 * taken. */
export function acceptedLink(candidate: string): string | null {
  if (/^magnet:\?/i.test(candidate)) return candidate
  if (!isAbsolute(candidate) || !/\.(torrent|nzb)$/i.test(candidate)) return null
  try {
    return statSync(candidate).isFile() ? candidate : null
  } catch {
    return null
  }
}

/** The link in a command line (Windows and Linux hand one over as an argument). */
export function linkFromArgs(argv: readonly string[]): string | null {
  for (const argument of argv.slice(1)) {
    const link = acceptedLink(argument)
    if (link) return link
  }
  return null
}

/** Windows and macOS keep a background app from taking focus: Windows only flashes the taskbar
 * button unless the window is briefly on top, and macOS needs `steal`. */
/** Enough of the window in both directions to see it and take hold of its title bar. */
const MIN_VISIBLE_PX = 80

/** Puts the window somewhere it can actually be seen, if it isn't already.
 *
 * A window keeps its place while the monitors around it change: one is unplugged, or asleep when
 * the machine wakes, or the arrangement is redrawn, and the place it kept is no longer on any
 * display. Showing it then does everything it says — restores it, shows it, gives it focus — and
 * the window is nowhere on screen. Nothing looks wrong from the app's side, which is what makes
 * it so hard to tell from a hang.
 */
export function ensureOnScreen(window: BrowserWindow): void {
  if (window.isDestroyed() || window.isFullScreen()) return
  const bounds = window.getBounds()
  const seen = screen.getAllDisplays().some(({ workArea }) => {
    const across =
      Math.min(bounds.x + bounds.width, workArea.x + workArea.width) -
      Math.max(bounds.x, workArea.x)
    const down =
      Math.min(bounds.y + bounds.height, workArea.y + workArea.height) -
      Math.max(bounds.y, workArea.y)
    return across >= MIN_VISIBLE_PX && down >= MIN_VISIBLE_PX
  })
  if (seen) return
  // Onto the main display, whole and centred: the window has no place of its own to go back to,
  // and the main display is where its owner is looking.
  const { workArea } = screen.getPrimaryDisplay()
  const width = Math.min(bounds.width, workArea.width)
  const height = Math.min(bounds.height, workArea.height)
  window.setBounds({
    width,
    height,
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2)
  })
}

export function bringForward(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore()
  // Before showing it, not after: a window shown off-screen is focused and invisible, and the
  // next click goes to whatever is underneath it.
  ensureOnScreen(window)
  if (process.platform === 'win32') {
    window.setAlwaysOnTop(true)
    window.show()
    window.focus()
    window.setAlwaysOnTop(false)
    return
  }
  if (process.platform === 'darwin') app.focus({ steal: true })
  window.show()
  window.focus()
}

export function offerLink(offer: Offer, window: BrowserWindow | null): void {
  links.set(randomUUID(), offer)
  if (!window || window.isDestroyed()) return
  bringForward(window)
  window.webContents.send(IpcChannels.linkReceived)
}

/** Oldest first. */
export function pendingLinks(): PendingLink[] {
  return [...links].map(([id, offer]) => {
    const { browser, ...link } = offer
    void browser
    return { id, ...link }
  })
}

export function pendingLink(id: string): Offer | undefined {
  return links.get(id)
}

/** The browser's sign-in for a link the browser handed over unchecked, so checking it again
 * goes the way the browser would have. */
export function browserFor(url: string): BrowserContext | undefined {
  for (const offer of links.values()) {
    if (!offer.browser) continue
    // A selection's links all come with the one sign-in the browser sent for them, not only
    // the first, which is the one the offer is named by.
    if (offer.url === url || offer.batch?.includes(url)) return offer.browser
  }
  return undefined
}

export function releaseLink(id: string): void {
  links.delete(id)
}
