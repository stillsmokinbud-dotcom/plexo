import { api } from './api'
import {
  MAX_SELECTION_LINKS,
  type BridgeAddLinksRequest,
  type BridgeAddRequest
} from '../../src/shared/browserBridge'
import { browserContext, confirm, reach, send, sendLinks, storeOf, wake, type Reach } from './plexo'
import { excluded, loadSettings } from './settings'

const MENU_ID = 'download-with-plexo'
const SELECTION_MENU_ID = 'download-selection-with-plexo'
// Plexo can't tell the extension it has quit, so the toolbar icon checks on a timer.
const CHECK_ALARM = 'check-plexo'

const openedAt = new Map<number, number>()

const ICON = { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' }
// A greyed-out icon rather than a badge: the browser draws badges too small to notice.
const ICON_OFF = { 16: 'icons/icon-off-16.png', 32: 'icons/icon-off-32.png' }

async function showState(reached?: Reach): Promise<void> {
  const { capture } = await loadSettings()
  reached ??= await reach()
  const title = !capture
    ? 'Plexo: capture is off'
    : reached === 'closed'
      ? 'Plexo isn’t open: downloads stay in the browser'
      : reached === 'update'
        ? 'Update Plexo to use this extension'
        : 'Plexo'
  await api.action.setIcon({ path: capture && reached === 'ok' ? ICON : ICON_OFF })
  await api.action.setTitle({ title })
}

/** True when Plexo took the download; otherwise the browser keeps it. */
async function capture(item: chrome.downloads.DownloadItem): Promise<boolean> {
  const settings = await loadSettings()
  const url = item.finalUrl || item.url
  // blob: and data: downloads exist only inside the browser.
  if (!settings.capture || !/^https?:/i.test(url)) return false
  if (excluded(settings.sites, [item.url, item.finalUrl, item.referrer])) return false

  const request: BridgeAddRequest = {
    url,
    browser: await browserContext([item.url, item.finalUrl], storeOf(item), item.referrer),
    pageUrl: item.referrer || undefined,
    minBytes: settings.skipSmall ? settings.minMegabytes * 1024 * 1024 : undefined,
    // Chrome and Firefox both give a path here.
    fileName: item.filename.split(/[\\/]/).pop() || undefined
  }
  let handoff = await send(request)
  // Closed, and the user has asked for it to be started rather than have the browser keep the
  // download. Tried once: if it still cannot be reached, the browser keeps it as before.
  if (handoff === 'closed' && settings.startPlexo && (await wake())) handoff = await send(request)
  if (typeof handoff === 'string') {
    if (handoff === 'closed') await showState('closed')
    return false
  }
  // Plexo shows the download only once the browser's copy is gone. Firefox can't hold a download
  // while Plexo checks it, so a small one may have finished meanwhile: cancelling then does
  // nothing, and the browser keeps it rather than both ending up with it.
  await api.downloads.cancel(item.id).catch(() => {})
  const [after] = await api.downloads.search({ id: item.id }).catch(() => [])
  if (after?.state === 'complete') return false
  await api.downloads.erase({ id: item.id }).catch(() => {})
  const shown = await confirm(handoff)
  await closeEmptyTab([item.url, item.finalUrl])
  await showState(shown ? 'ok' : undefined)
  return true
}

/** A link that opens a tab only to download leaves that tab empty once Plexo takes it. */
async function closeEmptyTab(urls: readonly (string | undefined)[]): Promise<void> {
  const recently = Date.now() - 30_000
  for (const tab of await api.tabs.query({})) {
    const shows = tab.pendingUrl ?? tab.url
    if (tab.id === undefined || shows === undefined || !urls.includes(shows)) continue
    if ((openedAt.get(tab.id) ?? 0) < recently) continue
    await api.tabs.remove(tab.id).catch(() => {})
  }
}

// In Chromium, answering later holds back the browser's own Save As dialog until Plexo has
// decided, so the user is never asked twice. Firefox has no such event.
const determining = api.downloads.onDeterminingFilename
if (determining) {
  determining.addListener((item, suggest) => {
    void capture(item).then((taken) => taken || suggest())
    return true
  })
} else {
  api.downloads.onCreated.addListener((item) => void capture(item))
}

/** Sent whatever the settings say, and Plexo is started if needed: the user asked for it. */
async function sendLink(
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab
): Promise<void> {
  const url = info.linkUrl
  if (!url) return
  const request: BridgeAddRequest = /^magnet:/i.test(url)
    ? { url }
    : {
        url,
        browser: await browserContext([url], tab && storeOf(tab), info.pageUrl),
        pageUrl: info.pageUrl
      }
  let sent = await send(request)
  if (sent === 'closed' && (await wake())) sent = await send(request)
  // No browser copy to cancel first.
  const shown = typeof sent !== 'string' && (await confirm(sent))
  await showState(shown ? 'ok' : undefined)
}

// Run on install and on every browser start: menus and alarms don't always survive a restart.
function setUp(): void {
  createMenu()
  void api.alarms.create(CHECK_ALARM, { periodInMinutes: 0.5 })
  void showState()
}

function createMenu(): void {
  void api.contextMenus.removeAll().then(() => {
    api.contextMenus.create({ id: MENU_ID, title: 'Download with Plexo', contexts: ['link'] })
    // Shown on any selection, because whether it holds links can only be known by looking in the
    // page, and the menu has to be built before the user right-clicks. Picked with nothing in it,
    // it says so rather than doing nothing.
    api.contextMenus.create({
      id: SELECTION_MENU_ID,
      title: 'Download all links with Plexo',
      contexts: ['selection']
    })
  })
}

/**
 * Runs in the page: every link inside what the user highlighted, in the order they appear.
 *
 * A selection is a range over the document, not a list of elements, so the links are found by
 * walking the anchors and asking the selection whether it holds each one. `containsNode` with
 * `partialContainment` catches the first and last rows of a drag, which are usually only half
 * selected — dragging down a listing almost never starts and ends exactly on a row boundary, and
 * those two are as wanted as the rest.
 *
 * `href` is read as a property rather than an attribute, so the browser has already resolved it
 * against the page: a listing's links are nearly always relative.
 */
function linksInSelection(): string[] {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return []
  const found: string[] = []
  for (const anchor of document.querySelectorAll('a[href]')) {
    const { href } = anchor as HTMLAnchorElement
    if (!/^(https?:|magnet:)/i.test(href)) continue
    let inside = false
    for (let index = 0; index < selection.rangeCount && !inside; index++) {
      try {
        inside = selection.getRangeAt(index).intersectsNode(anchor)
      } catch {
        inside = false
      }
    }
    if (inside) found.push(href)
  }
  return [...new Set(found)]
}

/**
 * A listing that puts a "see what's inside" link beside each archive, as archive.org's "View
 * Contents" does, links the archive's own address with a slash on the end. That page is no
 * download: when the file itself is in the same selection, the slashed copy is dropped, so four
 * highlighted rows are four downloads, not eight.
 */
function withoutContentsPages(urls: string[]): string[] {
  const all = new Set(urls)
  return urls.filter((url) => !(url.endsWith('/') && all.has(url.slice(0, -1))))
}

/** The links a user highlighted, sent as one list. */
async function sendSelection(
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab
): Promise<void> {
  const tabId = tab?.id
  if (tabId === undefined) return
  let urls: string[] = []
  try {
    const results = await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: linksInSelection
    })
    // allFrames because a listing is often inside an iframe; only the frame with the selection
    // returns anything, and a page may legitimately have one selection per frame.
    urls = [...new Set(results.flatMap((result) => (result.result as string[] | undefined) ?? []))]
  } catch {
    urls = []
  }
  urls = withoutContentsPages(urls)
  // The same sites the user has told the extension to leave alone.
  const { sites } = await loadSettings()
  const kept = urls
    .filter((url) => !excluded(sites, [url, info.pageUrl]))
    .slice(0, MAX_SELECTION_LINKS)
  if (kept.length === 0) return void showState('closed')

  // One link per site, not every link. Cookies belong to a site, and a page of links is nearly
  // always one site, so asking for each link's cookies in turn would be hundreds of requests
  // before anything was sent - the very wait this whole feature exists to spare.
  const perSite = new Map<string, string>()
  for (const url of kept) {
    try {
      const { origin } = new URL(url)
      if (!perSite.has(origin)) perSite.set(origin, url)
    } catch {
      // Not a URL we can read a site from; it still goes in urls below.
    }
  }

  const request: BridgeAddLinksRequest = {
    urls: kept,
    browser: await browserContext([...perSite.values()], tab && storeOf(tab), info.pageUrl),
    pageUrl: info.pageUrl
  }
  let sent = await sendLinks(request)
  if (sent === 'closed' && (await wake())) sent = await sendLinks(request)
  const shown = typeof sent !== 'string' && (await confirm(sent))
  await showState(shown ? 'ok' : undefined)
}

api.runtime.onInstalled.addListener(setUp)
api.runtime.onStartup.addListener(setUp)
api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHECK_ALARM) void showState()
})
api.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_ID) void sendLink(info, tab)
  if (info.menuItemId === SELECTION_MENU_ID) void sendSelection(info, tab)
})
api.tabs.onCreated.addListener((tab) => {
  if (tab.id !== undefined) openedAt.set(tab.id, Date.now())
})
api.storage.onChanged.addListener(() => void showState())

api.runtime.onMessage.addListener((message) => {
  const { wakePlexo, checkPlexo } = message as { wakePlexo?: boolean; checkPlexo?: boolean }
  if (checkPlexo) void showState()
  if (wakePlexo) void wake().then((woke) => showState(woke ? 'ok' : 'closed'))
})
