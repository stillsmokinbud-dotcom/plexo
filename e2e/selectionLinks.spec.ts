import type { Locator } from '@playwright/test'
import { BRIDGE_PORTS } from '../src/shared/browserBridge'
import { expect, test, type PlexoApp } from './fixtures'

// The links inside a selection on a page, handed over together by the extension. They open New
// download as one list, the way a pasted list does, and one press starts the lot. What happens
// after that press is nothing new — they are ordinary downloads from there, and Downloads at
// once governs them as it governs any other, which concurrency.spec and resumePastLimit cover.

/** Hands the links to one port, the way the extension does: add, then confirm, since Plexo shows
 * nothing until the browser says its own copy is gone. */
async function offerTo(port: number, urls: string[]): Promise<boolean> {
  try {
    const added = await fetch(`http://127.0.0.1:${port}/add-links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls, pageUrl: 'https://example.invalid/listing' }),
      signal: AbortSignal.timeout(3000)
    })
    if (!added.ok) return false
    const { token } = (await added.json()) as { token: string }
    const confirmed = await fetch(`http://127.0.0.1:${port}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(3000)
    })
    return confirmed.ok
  } catch {
    return false
  }
}

/**
 * The run before this one may still be shutting down and still holding the lower port, so the
 * port that answers is not always the app this test drives. Each is tried until the window shows
 * the links; a port belonging to a dying app accepts them and nothing appears.
 */
async function handOver(plexo: PlexoApp, urls: string[], expected: number): Promise<void> {
  const shown = new RegExp(`${expected} links from your selection`)
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    for (const port of BRIDGE_PORTS) {
      if (!(await offerTo(port, urls))) continue
      try {
        await plexo.page.getByText(shown).waitFor({ timeout: 2000 })
        return
      } catch {
        // Another app's port: a run that is shutting down keeps answering for a moment, and the
        // app under test may have had to take a different one.
      }
    }
    await plexo.page.waitForTimeout(500)
  }
  throw new Error(`no bridge port showed ${expected} links in the window under test`)
}

const linkField = (plexo: PlexoApp): Locator => plexo.page.getByRole('textbox', { name: 'Link' })

test.describe('links handed over from a selection', () => {
  // New download left open outlives the test: the fixture's quit waits for it to close, times
  // out, and that app keeps its bridge port while the next test's app takes another one.
  test.afterEach(async ({ plexo }) => {
    const dialog = plexo.page.getByRole('dialog')
    if (!(await dialog.isVisible().catch(() => false))) return
    const cancel = dialog.getByRole('button', { name: 'Cancel' })
    if (await cancel.isVisible().catch(() => false)) await cancel.click().catch(() => {})
    else await plexo.page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  })

  test('arrive as one list with a single button to start them all', async ({ plexo, serve }) => {
    const origin = await serve({ size: 2048 })
    const urls = ['one', 'two', 'three'].map((name) => origin.url(`/files/${name}.bin`))

    await handOver(plexo, urls, 3)

    // One press, not three: the whole point of the thing.
    await expect(plexo.page.getByRole('button', { name: 'Download 3 files' })).toBeVisible()
    // A list is not checked ahead of time, so the single-link field stays out of it.
    await expect(linkField(plexo)).toHaveValue('')
  })

  test('the site’s own housekeeping is left out and said so', async ({ plexo, serve }) => {
    const origin = await serve({ size: 2048 })
    const base = origin.url().replace(/\/[^/]*$/, '')
    await handOver(
      plexo,
      [
        `${base}/A%20Game%20(USA).iso`,
        `${base}/Another%20Game%20(USA).iso`,
        `${base}/collection_meta.xml`
      ],
      2
    )

    await expect(plexo.page.getByText(/1 skipped/)).toBeVisible()
  })

  test('a long listing goes over in one piece', async ({ plexo, serve }) => {
    const origin = await serve({ size: 2048 })
    const base = origin.url().replace(/\/[^/]*$/, '')
    // As long as a real listing's, which is the point: the limit this ran into is on the size of
    // the request, not the number of links. Sent one at a time they were fine; sent together they
    // ran past what the bridge would accept and were refused, so Plexo opened with nothing in it.
    const many = Array.from(
      { length: 500 },
      (_, index) =>
        `${base}/view_archive.php?archive=/18/items/Some%20Collection%20%28DLC%29%282019%29/` +
        `Some%20Collection%20(DLC)(2019)/Some%20Game%20With%20A%20Long%20Name%20` +
        `(USA,%20Europe)%20(En,Fr,De,Es,It)%20[${index}].zip`
    )
    expect(JSON.stringify({ urls: many }).length).toBeGreaterThan(64 * 1024)

    await handOver(plexo, many, 500)
    await expect(plexo.page.getByRole('button', { name: 'Download 500 files' })).toBeVisible()
  })
})
