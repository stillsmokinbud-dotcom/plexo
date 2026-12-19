import type { BrowserContext } from './types'

// The extension imports this file too, so Plexo and the extension can't drift apart.

/** Plexo listens on the first that's free and the extension tries them all, so a port another app
 * holds needs no setting. */
export const BRIDGE_PORTS = [19288, 19289, 19290] as const
/** Raised when an older extension or Plexo couldn't follow a change to /ping or /add.
 * 2 added /add-links. The extension checks for it before offering to send a whole selection. */
export const BRIDGE_API = 2

/** The most links one selection may send. Past this the page was almost certainly selected
 * whole by accident, and New download would be listing a four-figure batch nobody meant. */
export const MAX_SELECTION_LINKS = 500
/** The extension waits a little longer than this, and Plexo adds nothing once it has given up,
 * so a download never ends up in both. */
export const BRIDGE_DEADLINE_MS = 8000

export interface BridgePing {
  app: 'plexo'
  version: string
  api: number
}

/** 200 with a BridgeHandoff: Plexo will take it. 422: the browser keeps it. Never held past the
 * deadline: Chrome stops an extension's service worker when a fetch takes over 30 s. */
export interface BridgeAddRequest {
  url: string
  browser?: BrowserContext
  pageUrl?: string
  minBytes?: number
  /** The name the browser picked: only it saw a link's download attribute. */
  fileName?: string
}

/** The links inside a selection on a page, sent together by POST /add-links. Unlike /add, none
 * of them is checked first: a request per link before anything has started would take minutes
 * on a long listing, and New download already takes a list this way when one is pasted. So this
 * always answers 200 with a BridgeHandoff, and the browser has nothing of its own to cancel. */
export interface BridgeAddLinksRequest {
  urls: string[]
  browser?: BrowserContext
  pageUrl?: string
}

/** Plexo shows the download only once POST /confirm brings this back: the extension confirms
 * after the browser's copy is really gone, since it can finish before it's cancelled. Unconfirmed,
 * it expires and Plexo shows nothing, so a download never ends up in both. */
export interface BridgeHandoff {
  token: string
}
