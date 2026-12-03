import type { Torrent, Wire } from 'webtorrent'
import type { NetworkInterfaceInfo } from '../../../shared/types'
import { StreamConnection } from '../../network/routes'
import { fetchRange, HttpStatusError } from '../chunkDownloader'
import { logWebSeed } from './webSeedLog'

// Web seeds (BEP 19): HTTP servers that hold a torrent's files, like the Internet Archive's, whose
// torrents often have no peers at all and only these. webtorrent's own web seed fetches over
// whatever route the OS picks (which is why engine.ts turns it off). This one fetches through
// Plexo's own pinned connection instead, one per network, so a web seed is downloaded from over
// every network at once, as a plain HTTP download is.

/** How long a web seed request may take to answer before the network's connection is replaced. */
const REQUEST_TIMEOUT_MS = 60_000
/** Failures in a row after which the slot is closed and opened again on a new connection. */
const FAILURES_BEFORE_RECYCLE = 4
/** The server has answered, and the answer is that what this torrent asks for is not there.
 * Asking again — on this connection or any other — gets the same answer, so the file is dropped
 * for the run. A torrent can outlive the files it names: 404 and 410 are the file renamed or
 * removed, and 416 is the file still there but shorter than the torrent says, so the bytes at
 * the end of it were never written. Either way the file the torrent describes is gone. */
const ABSENT_STATUSES = [404, 410, 416]
const KEY_MARK = '#plexo-webseed:'

/** One file's share of a block, and where to get it. `url` is null for BEP 47 padding, which is
 * zeros and never on the server. */
export interface WebSeedPart {
  url: string | null
  start: number
  end: number
  /** Index of the file in the torrent. */
  file: number
}

/** A file this seed has already been told it does not have. Thrown without going near the
 * network, so the wire's one request slot is free again at once for a piece it can actually get. */
class AbsentFromSeedError extends Error {
  constructor(readonly fileUrl: string) {
    super('The web seed does not have this file')
  }
}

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
  /** Set when the seed closed itself because the server was limiting requests or briefly busy,
   * rather than because the connection dropped. torrentTransfer waits longer before reopening
   * the slot (see WEB_SEED_BUSY_RETRY_MS). */
  transientError?: boolean
  /** How long the server asked to be left alone (Retry-After), when it said. */
  retryAfterMs?: number | null
  /** Turns one block request into the HTTP range requests that make it up. */
  httpRequest(
    pieceIndex: number,
    offset: number,
    length: number,
    callback: (error: Error | null, data?: Uint8Array) => void
  ): void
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
): WebSeedPart[] {
  const rangeEnd = rangeStart + length - 1
  if (torrent.files.length <= 1) {
    return [{ url: seedUrl, start: rangeStart, end: rangeEnd, file: 0 }]
  }
  const parts: WebSeedPart[] = []
  torrent.files.forEach((file, index) => {
    if (file.offset > rangeEnd || file.offset + file.length <= rangeStart) return
    parts.push({
      url: isPadding(file) ? null : fileUrl(seedUrl, file.path),
      start: Math.max(rangeStart - file.offset, 0),
      end: Math.min(file.offset + file.length - 1, rangeEnd) - file.offset,
      // Which file this part came from, so a seed that answers 404 can say which one is gone
      // and not merely that something in this block was.
      file: index
    })
  })
  return parts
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
  slot = 0,
  /** Counts the bytes against the network's limits and says how long to stop reading for. A web
   * seed is a download like any other: without this its bytes escape both the speed limit and
   * the data allowance. */
  throttle?: (bytes: number) => number,
  /** File URLs the servers have said they don't have, shared by every slot on every network for
   * this run: one 404 is enough for all of them to stop asking. */
  absent?: Set<string>,
  /** Called the first time this seed answers "not here" for a file, with its index in the
   * torrent. Once every seed has said it of the same file, nothing can fetch it and the download
   * stops wanting it (see TorrentTransfer.noteAbsentFile). */
  onAbsentFile?: (fileIndex: number) => void
): Promise<WebConnLike> {
  const WebConn = await loadWebConn()
  const key = webSeedKey(url, networkId, slot)

  class RoutedWebConn extends WebConn {
    private readonly connection = new StreamConnection(network, { timeoutMs: REQUEST_TIMEOUT_MS })
    override transientError = false
    override retryAfterMs: number | null = null
    /** Requests that have failed since the last one that worked. */
    private failures = 0
    /** Pieces that need a file this seed hasn't got. webtorrent answers a failed request by
     * having the seed disown the piece and offer it again ten seconds later; for these the offer
     * never comes back (see `have`), so the piece picker stops handing them to this wire instead
     * of handing them over and over. */
    private readonly absentPieces = new Set<number>()

    /** webtorrent re-offers a piece some time after a request for it failed. A piece whose file
     * the server hasn't got is not re-offered: there is nothing to come back to, and offering it
     * again only costs another pass of the picker. */
    override have(index: number): void {
      if (this.absentPieces.has(index)) return
      super.have(index)
    }

    constructor() {
      // The key, not the URL, names it: webtorrent derives the seed's peer id from this, and each
      // network's copy of a seed needs its own.
      super(key, torrent)
      this.url = url
      this.connId = key
      // webtorrent's handler for a block request calls httpRequest; it's replaced below.
    }

    /** One file's share of a block. A file the server has already disowned is refused here,
     * before the network, so a torrent that names files the server no longer has costs a
     * rejected promise rather than a request and a wait. */
    private async fetchPart(part: WebSeedPart): Promise<Buffer> {
      // BEP 47 padding: zeros, never on the server.
      if (part.url === null) return Buffer.alloc(part.end - part.start + 1)
      if (absent?.has(part.url)) throw new AbsentFromSeedError(part.url)
      try {
        const { body } = await fetchRange(
          part.url,
          part.start,
          part.end,
          this.connection,
          undefined,
          throttle
        )
        return body
      } catch (error) {
        if (error instanceof HttpStatusError && ABSENT_STATUSES.includes(error.status)) {
          if (!absent || !absent.has(part.url)) {
            absent?.add(part.url)
            logWebSeed(
              `HTTP ${error.status}: the server does not have this file, and will not be asked ` +
                `for it again — ${decodeURIComponent(part.url)}`
            )
            onAbsentFile?.(part.file)
          }
        }
        throw error
      }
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
      Promise.all(parts.map((part) => this.fetchPart(part))).then(
        (chunks) => {
          this.failures = 0
          callback(null, Buffer.concat(chunks))
        },
        // webtorrent's request handler, which called this, then says the seed lacks the piece for
        // a while (lt_donthave, then have again after ten seconds), so peers or other networks
        // take it meanwhile.
        (error: unknown) => {
          // A file the server hasn't got is not this connection failing, and nothing about it
          // will be different next time: the slot keeps its record and its place, and the piece
          // is struck off this seed so the picker stops offering it.
          const gone =
            error instanceof AbsentFromSeedError ||
            (error instanceof HttpStatusError && ABSENT_STATUSES.includes(error.status))
          if (gone) {
            this.absentPieces.add(pieceIndex)
            return callback(error as Error)
          }
          const status = error instanceof HttpStatusError ? error.status : null
          this.failures += 1
          logWebSeed(
            `${networkId} slot ${slot} piece ${pieceIndex} failed (${this.failures} in a row): ` +
              `${status === null ? '' : `HTTP ${status} — `}${
                error instanceof Error ? error.message : String(error)
              }`
          )
          // A server that is limiting requests or briefly busy (429, 503) means this slot is one
          // connection too many: it closes, and torrentTransfer waits longer than usual before
          // opening it again, so the seed is asked by fewer connections rather than the same
          // number over and over.
          if (error instanceof HttpStatusError && error.transient) {
            this.transientError = true
            this.retryAfterMs = error.retryAfterMs
            this.close('the server asked for fewer requests')
          } else if (this.failures >= FAILURES_BEFORE_RECYCLE) {
            // Whatever is wrong with this one, it has stopped being a way to the file. Each
            // failure also takes its piece out of what this seed advertises, so one that keeps
            // failing is asked for less and less until it is idle but still counted. Closing it
            // hands the slot back to torrentTransfer, which opens it again on a fresh connection
            // with the whole file advertised.
            this.close(`${this.failures} requests in a row failed`)
          }
          callback(error instanceof Error ? error : new Error(String(error)))
        }
      )
    }

    /** Ends this slot, saying why, so torrentTransfer opens it again after a wait. */
    private close(why: string): void {
      if (this.destroyed) return
      logWebSeed(`${networkId} slot ${slot} closing: ${why}`)
      this.destroy()
    }

    destroy(): void {
      this.connection.close()
      super.destroy()
    }
  }

  return new RoutedWebConn()
}
