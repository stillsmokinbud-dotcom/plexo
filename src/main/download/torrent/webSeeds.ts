import type { Torrent, Wire } from 'webtorrent'
import type { NetworkInterfaceInfo } from '../../../shared/types'
import { StreamConnection } from '../../network/routes'
import { fetchRange, HttpStatusError } from '../chunkDownloader'

// Web seeds (BEP 19): HTTP servers that hold a torrent's files, like the Internet Archive's, whose
// torrents often have no peers at all and only these. webtorrent's own web seed fetches over
// whatever route the OS picks (which is why engine.ts turns it off). This one fetches through
// Plexo's own pinned connection instead, one per network, so a web seed is downloaded from over
// every network at once, as a plain HTTP download is.

/** How long a web seed request may take to answer before the network's connection is replaced. */
const REQUEST_TIMEOUT_MS = 60_000
const KEY_MARK = '#plexo-webseed:'

/** Attached to a WebConn when it is destroyed due to a transient server error (e.g. 503), so the
 * close handler in torrentTransfer can apply a longer backoff than for a plain connection drop. */
export const TRANSIENT_ERROR_PROP = '__plexoTransientError'

/** A web seed's key in the swarm: its URL, the network it is fetched over, and a slot index so
 * multiple connections to the same server on the same network each get their own identity. */
export const webSeedKey = (url: string, networkId: string, slot = 0): string =>
  `${url}${KEY_MARK}${networkId}:${slot}`

export const isWebSeedKey = (key: string): boolean => key.includes(KEY_MARK)

/** BEP 47 padding files are in the piece layout but never on the server: they're all zeros. */
const isPadding = (file: WebSeedFile): boolean =>
  file.padding === true || /(^|[\\/])\.____padding_file[\\/]/.test(file.path)

interface WebSeedFile {
  path: string
  offset: number
  length: number
  padding?: boolean
}

interface WebSeedTorrent {
  pieceLength: number
  files: WebSeedFile[]
}

/** webtorrent's WebConn: a wire that turns block requests into HTTP range requests. */
interface WebConnLike extends Wire {
  url: string
  connId: string
  _torrent: WebSeedTorrent | null
  destroyed: boolean
}

type WebConnClass = new (url: string, torrent: Torrent) => WebConnLike

let webConnClass: Promise<WebConnClass> | null = null

function loadWebConn(): Promise<WebConnClass> {
  // ESM-only, like the rest of webtorrent; loaded the way engine.ts loads it.
  webConnClass ??= import('webtorrent/lib/webconn.js').then(
    (module) => module.default as unknown as WebConnClass
  )
  return webConnClass
}

/** The URL of one of a multi-file torrent's files on a web seed: the seed's URL, then the file's
 * path in the torrent (its folder first), each part escaped. */
export function fileUrl(seedUrl: string, filePath: string): string {
  const base = seedUrl.endsWith('/') ? seedUrl : `${seedUrl}/`
  return base + filePath.split(/[\\/]/).map(encodeURIComponent).join('/')
}

/** The HTTP ranges that make up `length` bytes at `rangeStart` in the torrent, file by file. A
 * padding file's part is null: zeros, not fetched. */
export function rangesFor(
  seedUrl: string,
  torrent: WebSeedTorrent,
  rangeStart: number,
  length: number
): { url: string | null; start: number; end: number }[] {
  const rangeEnd = rangeStart + length - 1
  if (torrent.files.length <= 1) return [{ url: seedUrl, start: rangeStart, end: rangeEnd }]
  return torrent.files
    .filter((file) => file.offset <= rangeEnd && file.offset + file.length > rangeStart)
    .map((file) => ({
      url: isPadding(file) ? null : fileUrl(seedUrl, file.path),
      start: Math.max(rangeStart - file.offset, 0),
      end: Math.min(file.offset + file.length - 1, rangeEnd) - file.offset
    }))
}

/**
 * A web seed fetched over one network. Keyed by URL and network (webSeedKey), so the same server
 * can be in the swarm once per network.
 */
export async function createWebSeed(
  url: string,
  networkId: string,
  torrent: Torrent,
  network: () => NetworkInterfaceInfo | undefined,
  slot = 0
): Promise<WebConnLike> {
  const WebConn = await loadWebConn()
  const key = webSeedKey(url, networkId, slot)

  class RoutedWebConn extends WebConn {
    private readonly connection = new StreamConnection(network, { timeoutMs: REQUEST_TIMEOUT_MS })

    constructor() {
      // The key, not the URL, names it: webtorrent derives the seed's peer id from this, and each
      // network's copy of a seed needs its own.
      super(key, torrent)
      this.url = url
      this.connId = key
      // webtorrent's handler for a block request calls httpRequest; it's replaced below.
    }

    httpRequest(
      pieceIndex: number,
      offset: number,
      length: number,
      callback: (error: Error | null, data?: Uint8Array) => void
    ): void {
      const seeded = this._torrent
      if (!seeded) return callback(new Error('The web seed was closed'))
      const start = pieceIndex * seeded.pieceLength + offset
      const parts = rangesFor(this.url, seeded, start, length)
      if (parts.length === 0) {
        return callback(new Error('Could not find the file for a web seed request'))
      }
      Promise.all(
        parts.map(async (part) =>
          part.url === null
            ? Buffer.alloc(part.end - part.start + 1)
            : (await fetchRange(part.url, part.start, part.end, this.connection)).body
        )
      ).then(
        (chunks) => callback(null, Buffer.concat(chunks)),
        // webtorrent's request handler, which called this, then says the seed lacks the piece for
        // a while, so peers or other networks take it, and offers it again after.
        (error: unknown) => {
          // For transient server errors (503, 429, etc.) destroy this connection so the close
          // handler in torrentTransfer applies a longer backoff, rather than spinning on requests
          // that will keep failing (e.g. carrier IP being rate-limited by archive.org).
          if (error instanceof HttpStatusError && error.isTransient()) {
            ;(this as unknown as Record<string, unknown>)[TRANSIENT_ERROR_PROP] = true
            this.destroy()
          }
          callback(error instanceof Error ? error : new Error(String(error)))
        }
      )
    }

    destroy(): void {
      this.connection.close()
      super.destroy()
    }
  }

  return new RoutedWebConn()
}
