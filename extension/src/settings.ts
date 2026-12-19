import { api } from './api'
export interface Settings {
  capture: boolean
  sites: string[]
  skipSmall: boolean
  minMegabytes: number
  /** Start Plexo when a download is caught and it isn't running. Off by default: a browser that
   * opens an app every time anything downloads is a surprise, and the right-click menu already
   * starts Plexo, because picking it says plainly that is where the download should go. */
  startPlexo: boolean
}

const DEFAULTS: Settings = {
  capture: true,
  sites: [],
  skipSmall: false,
  minMegabytes: 1,
  startPlexo: false
}

export async function loadSettings(): Promise<Settings> {
  return { ...DEFAULTS, ...(await api.storage.local.get(DEFAULTS)) } as Settings
}

export function saveSettings(patch: Partial<Settings>): Promise<void> {
  return api.storage.local.set(patch)
}

/** The site rule typed or pasted ("https://Drive.Google.com/x", "*.example.com"), or null. */
export function siteOf(input: string): string | null {
  const text = input.trim().toLowerCase().replace(/^\*\./, '')
  try {
    const host = new URL(/^[a-z]+:\/\//.test(text) ? text : `https://${text}`).hostname
    return host.includes('.') || host === 'localhost' ? host : null
  } catch {
    return null
  }
}

export function excluded(sites: readonly string[], urls: readonly (string | undefined)[]): boolean {
  return urls.some((url) => {
    if (!url) return false
    let host: string
    try {
      host = new URL(url).hostname
    } catch {
      return false
    }
    return sites.some((site) => host === site || host.endsWith(`.${site}`))
  })
}
