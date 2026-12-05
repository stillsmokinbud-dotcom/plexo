import { isIP, Socket } from 'node:net'
import { basename, dirname } from 'node:path'
import type WebTorrent from 'webtorrent'
import type { Store, Torrent, Wire } from 'webtorrent'
import { normalizeTrackerUrl } from '../../../shared/torrentTrackers'
import {
  WEB_SEED_CONNECTIONS_PER_NETWORK,
  type TorrentDownloadNetwork,
  type TorrentPeerState
} from '../../../shared/types'
import { connectRoute } from '../../network/deviceBinding'
import { routesFor, type NetworkRoute } from '../../network/routes'
import {
  recomputeAggregates,
  type Transfer,
  type TransferHost,
  type TorrentTransferTarget
} from '../transfer'
import { createClient, isTorrentPrivate, loadClientNamer, storeNamed } from './engine'
import { bitfieldOf, creditPiece, pickNetwork } from './peers'
import { createWebSeed, isWebSeedKey, webSeedKey } from './webSeeds'
import { logWebSeed } from './webSeedLog'
import { accountedMs, takeReport, timed } from '../../mainThreadWork'
import { DiskWatch, DISK_PATIENCE_MS, DISK_RECOVER_MS } from '../concurrency'

const WEB_SEED_CONNECTIONS_PER_NETWORK_DEFAULT = WEB_SEED_CONNECTIONS_PER_NETWORK.default

/** Peers each network in use may have at once (webtorrent's maxConns is this times the networks). */
const PEERS_PER_NETWORK = 30
/** After a web seed connection fails, wait this long before retrying that slot. Doubles each
 * consecutive failure, up to WEB_SEED_RETRY_MAX_MS. */
const WEB_SEED_RETRY_BASE_MS = 5_000
const WEB_SEED_RETRY_MAX_MS = 120_000
/** A seed that answered 429 or 503 is being asked by one connection too many, not broken: the
 * slot waits this long rather than the few seconds a dropped connection waits, so the seed is
 * left with fewer connections instead of the same number reopening at once. Kept well under the
 * dropped-connection ceiling — the slot has to come back for the network to carry its share. */
const WEB_SEED_BUSY_RETRY_MS = 45_000
/** A Retry-After longer than this is treated as the server being unhelpful rather than precise. */
const WEB_SEED_BUSY_RETRY_MAX_MS = 5 * 60_000

/** Spreads retries either side of `delay` so slots that failed together don't all return at the
 * same moment and trip the same limit again. */
const jittered = (delay: number): number => Math.round(delay * (0.75 + Math.random() * 0.5))

/** How often the run writes down where each network stands (see logHeartbeat). */
const HEARTBEAT_MS = 30_000
/** How long discoveries of files no seed has are gathered before they are left out together.
 * Long enough that a torrent naming dozens of renamed files costs a handful of rebuilds rather
 * than one each; short enough that the picker stops searching for them while it still matters. */
const ABSENT_SWEEP_MS = 10_000
/** Distinct pieces of one file that must arrive and fail their hash before the file is taken to
 * be a different file from the one the torrent describes. One or two can fail for ordinary
 * reasons; several in the same file, never. */
const BAD_PIECES_BEFORE_SKIP = 4
/** Times one piece may arrive and fail its hash before the file it belongs to is taken to be a
 * different file too. A file replaced on the server can have exactly one piece that never
 * matches — its last, shared with padding — and one piece can never reach the count above, so
 * without this the same piece is fetched, hashed and thrown away for the life of the download. */
const RETRIES_BEFORE_BAD_PIECE = 20
/** Connections a network keeps while the disk is behind. One per web seed address is enough to
 * keep the download moving at whatever the drive can actually absorb. */
const SLOTS_WHEN_DISK_BEHIND = 1
/** The tick's own period, so lateness can be measured against it (see logHeartbeat). */
const TICK_PERIOD_MS = 500
// A network that has dialled this many peers with none answering, for this long, while another
// network has peers, can't reach the swarm. It keeps one dial going, to see when it can again.
const UNREACHABLE_AFTER_ATTEMPTS = 5
const UNREACHABLE_AFTER_MS = 60_000
// A twin that failed (refused, dropped) is tried again on its network after this long.
const TWIN_RETRY_MS = 30_000
const TWIN_MARK = '#twin:'

/** A twin's key in the swarm: the peer's address and the network it is dialled over. */
const twinKey = (address: string, networkId: string): string => `${address}${TWIN_MARK}${networkId}`
const twinNetwork = (key: string): string | null => {
  const at = key.indexOf(TWIN_MARK)
  return at < 0 ? null : key.slice(at + TWIN_MARK.length)
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** webtorrent's name for a peer: what it hands the hook as host and port, and the 'wire' event as
 * an address. */
const addressOf = (host: string, port: number): string =>
  isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`

interface Peer {
  state: TorrentPeerState
}

/**
 * Fetches a torrent with webtorrent, every peer pinned to one network. webtorrent finds the peers
 * and runs the protocol; each time it dials one, its `connect` hook (see engine.ts and
 * patches/webtorrent+3.0.21.patch) asks this transfer which network to use, and the socket comes
 * from connectRoute, as HTTP's do. Peers expose connection telemetry only; a piece is credited to
 * the networks that delivered it once webtorrent has verified it and written it to disk.
 *
 * One webtorrent client per run: a pause destroys it, files kept, and a resume starts a new one
 * from the pieces already done.
 */
export class TorrentTransfer implements Transfer {
  private client: WebTorrent | null = null
  /** Destroys this run's client; safe to repeat. */
  private closeClient: (() => void) | null = null
  /** Settles once this run's client is gone. Null between runs. */
  private ended: Promise<void> | null = null
  private peers = new Map<Wire, Peer>()
  private nextPeerId = 0
  /** webtorrent's file store, writing under the download's name, each file where it's saved;
   * loaded with the first run. */
  private store: Store | null = null
  /** The run's torrent, once ready for its files to be chosen. */
  private torrent: Torrent | null = null
  /** Names a peer's client from its peer id; loaded with the first run. */
  private nameClient: ((peerId: string) => string | null) | null = null
  /** The network each peer is on, by webtorrent's address for it: dialled through, or dialled in
   * on. */
  private chosen = new Map<string, string>()
  /** Dials in flight, by network. */
  private dialling = new Map<string, number>()
  /** By network: dials since a peer last answered, and when one last did. */
  private reach = new Map<string, { dials: number; answeredAt: number }>()
  /** Bytes of each piece not verified yet, by network. */
  private unverified = new Map<number, Record<string, number>>()
  /** This run's torrent from the moment it is added, for dialling twins before 'ready'. */
  private engineTorrent: Torrent | null = null
  /** Addresses this run dialled out to: only these listen there, so only these get twins. */
  private dialledOut = new Set<string>()
  /** The peer id each network's twins shake hands with, so a peer sees one client per network. */
  private twinIds = new Map<string, string>()
  /** By twin key: when it may be dialled again. */
  private twinRetryAt = new Map<string, number>()
  private isPrivate: boolean | null = null
  /** This run's web seeds, by webSeedKey (url+network+slot): set while one is being made, so it's
   * made once per slot. */
  private webSeeds = new Map<string, Wire | null>()
  /** Whether the drive is taking what the download hands it, and how much it has not taken. A
   * torrent had no such reading before: the brake existed but was wired only to plain downloads,
   * so a torrent on a slow drive opened every connection it was allowed and kept them open while
   * unwritten pieces piled up in memory until the process was killed. */
  private readonly disk = new DiskWatch()
  /** Writes handed to the disk that have not landed. Each holds a piece in memory. */
  private writesOutstanding = 0
  /** Connections a network may have now: the setting, or fewer while the disk is behind. */
  private slotCap: number | null = null
  /** Consecutive failure count per webSeedKey slot, for exponential backoff. */
  private webSeedFailures = new Map<string, number>()
  /** Earliest time (ms) a failed slot may be retried, by webSeedKey. */
  private webSeedRetryAt = new Map<string, number>()
  /** File URLs a web seed has answered 404 or 410 for. Shared by every slot on every network, so
   * one answer is enough for all of them to stop asking — a .torrent can name files the server
   * has since renamed, and those would otherwise be requested for the life of the download. */
  private absentFromSeeds = new Set<string>()
  /** Which seeds have answered "not here" for each file, by index in the torrent. */
  private absentFileSeeds = new Map<number, Set<string>>()
  /** Files already reported to the host as unfetchable, so each is reported once. */
  private skippedAbsent = new Set<number>()
  /** Pending sweep that leaves the files found so far out of the download, all together. */
  private absentSweep: NodeJS.Timeout | null = null
  /** Pieces that arrived whole and failed their hash, by the file they belong to. */
  private badPieces = new Map<number, Set<number>>()
  /** How many times each piece has arrived whole and failed its hash. */
  private pieceFailures = new Map<number, number>()
  /** When the run last wrote down where each network stands (see logHeartbeat). */
  private loggedAt = 0
  /** When the last tick ran, and the worst lateness seen since the last heartbeat. */
  private tickedAt = 0
  private worstLagMs = 0

  constructor(
    private readonly runtime: TorrentTransferTarget,
    private readonly host: TransferHost,
    private readonly torrentFile: Uint8Array,
    /** The download, in place: the torrent's folder or file (TorrentDestination.path). */
    private readonly destination: string,
    /** Where each of the torrent's files is saved, in its order (safeTorrentPaths). */
    private readonly paths: readonly string[]
  ) {}

  reconcile(): void {
    const usable = this.usable()
    if (!this.ended) this.ended = this.run()
    if (this.client) this.client.maxConns = PEERS_PER_NETWORK * usable.length
    // A network switched off, or gone, takes its peers with it.
    for (const [wire, peer] of this.peers) {
      if (!usable.some((network) => network.id === peer.state.interfaceId)) wire.destroy()
    }
    this.syncWebSeeds()
  }

  tick(now: number): void {
    const withPeers = new Set([...this.peers.values()].map((peer) => peer.state.interfaceId))
    for (const network of this.usable()) {
      const reach = this.reachOf(network.id, now)
      if (
        network.status === 'on' &&
        reach.dials >= UNREACHABLE_AFTER_ATTEMPTS &&
        now - reach.answeredAt >= UNREACHABLE_AFTER_MS &&
        !withPeers.has(network.id) &&
        withPeers.size > 0
      ) {
        network.status = 'unreachable'
        this.host.scheduleUpdate()
      }
    }
    this.dialTwins(now)
    for (const peer of this.peers.values()) {
      const status = peer.state.speedBytesPerSec > 0 ? 'receiving' : 'connected'
      if (peer.state.status !== status) {
        peer.state.status = status
        this.host.scheduleUpdate()
      }
    }
    this.noteDisk(now)
    this.logHeartbeat(now)
    this.host.reconcile()
  }

  /**
   * Reads whether the drive is what holds the download back, and if it is, keeps fewer
   * connections open until it catches up.
   *
   * Judged the same way a plain download judges it: of the connections feeding the disk, how many
   * are holding bytes it has not taken. Fewer connections is the only lever that helps — the bytes
   * already handed over still have to land, and more connections only deepen the pile.
   */
  private noteDisk(now: number): void {
    const open = [...this.webSeeds.values()].filter((conn) => conn !== null).length
    this.disk.sample(now, open, Math.min(this.writesOutstanding, open))
    const setting = this.slotsWanted()
    if (this.disk.lasted('behind', now) >= DISK_PATIENCE_MS) {
      if (this.slotCap !== SLOTS_WHEN_DISK_BEHIND) {
        this.slotCap = SLOTS_WHEN_DISK_BEHIND
        logWebSeed(
          `the drive is behind (${this.writesOutstanding} writes it hasn't taken); ` +
            `holding each network to ${SLOTS_WHEN_DISK_BEHIND} connection per seed`
        )
        this.closeSurplusSeeds()
      }
    } else if (this.slotCap !== null && this.disk.lasted('keeping-up', now) >= DISK_RECOVER_MS) {
      this.slotCap = null
      logWebSeed(`the drive has caught up; letting each network back up to ${setting}`)
    }
  }

  /** Connections a network may have per seed: the setting, less whatever the disk is asking for. */
  private slotsWanted(): number {
    return Math.max(
      1,
      this.host.webSeedConnectionsPerNetwork?.() ?? WEB_SEED_CONNECTIONS_PER_NETWORK_DEFAULT
    )
  }

  /** Closes connections above the current cap, highest slot first, so the drive is given less to
   * do without disturbing the slots that are working. */
  private closeSurplusSeeds(): void {
    const cap = this.slotCap
    if (cap === null) return
    for (const [key, conn] of [...this.webSeeds.entries()]) {
      if (!conn || !isWebSeedKey(key)) continue
      const slot = Number(key.slice(key.lastIndexOf(':') + 1))
      if (Number.isFinite(slot) && slot >= cap) this.dropWebSeed(key)
    }
  }

  /** Every so often, a line per network saying what it has and what it is doing. A download that
   * has gone quiet looks the same from the window whatever the reason; this says which networks
   * have seeds open, how many are waiting out a backoff, and what is actually arriving. */
  private logHeartbeat(now: number): void {
    // How late this tick is tells us whether the main thread is keeping up: everything the
    // download does runs on it, so a tick that should come every half second and comes seconds
    // late means sockets aren't being read either. Worth knowing before blaming the network.
    if (this.tickedAt > 0) {
      this.worstLagMs = Math.max(this.worstLagMs, now - this.tickedAt - TICK_PERIOD_MS)
    }
    this.tickedAt = now
    if (now - this.loggedAt < HEARTBEAT_MS) return
    this.loggedAt = now
    const lag = this.worstLagMs
    this.worstLagMs = 0
    // What the labels add up to against what the clock lost. A large gap is the answer to a
    // different question than a large total: it says the time went somewhere nothing measures
    // — reading off the disk, or inside the torrent engine — not into any work named here.
    const accounted = accountedMs()
    const held = takeReport()
    if (lag > TICK_PERIOD_MS) {
      logWebSeed(
        `main thread was busy: a tick ran ${(lag / 1000).toFixed(1)}s late; ` +
          `${(accounted / 1000).toFixed(1)}s of work is accounted for` +
          (held === null ? '' : ` — ${held}`)
      )
    } else if (held !== null) {
      // Not "held by": the tick was on time, so nothing blocked the thread. These are the waits,
      // and a long one means a slow disk or server, not a stuck app. Saying "held" cost an hour
      // of looking for a freeze that was never there.
      logWebSeed(`waiting on: ${held}`)
    }
    const open = new Map<string, number>()
    const waiting = new Map<string, number>()
    for (const [key, conn] of this.webSeeds) {
      const id = this.chosen.get(key)
      if (id && conn) open.set(id, (open.get(id) ?? 0) + 1)
    }
    for (const [key, at] of this.webSeedRetryAt) {
      const id = this.chosen.get(key)
      if (id && at > now) waiting.set(id, (waiting.get(id) ?? 0) + 1)
    }
    const peersOn = (id: string): number =>
      [...this.peers.values()].filter((peer) => peer.state.interfaceId === id).length
    for (const network of this.runtime.state.networks) {
      const id = network.id
      logWebSeed(
        `${id} [${network.status}] seeds ${open.get(id) ?? 0} open, ${waiting.get(id) ?? 0} waiting · ` +
          `${peersOn(id)} wires · ${Math.round(network.speedBytesPerSec / 1024)} KB/s · ` +
          `${(network.bytesDownloaded / 1024 ** 3).toFixed(2)} GB`
      )
    }
  }

  running(): Iterable<Promise<void>> {
    return this.ended ? [this.ended] : []
  }

  abort(): void {
    this.closeClient?.()
  }

  reset(): void {
    this.webSeeds.clear()
    this.webSeedFailures.clear()
    this.webSeedRetryAt.clear()
    this.absentFromSeeds.clear()
    this.absentFileSeeds.clear()
    this.skippedAbsent.clear()
    this.badPieces.clear()
    this.pieceFailures.clear()
    if (this.absentSweep) clearTimeout(this.absentSweep)
    this.absentSweep = null
    this.dialledOut.clear()
    this.twinRetryAt.clear()
    this.chosen.clear()
    this.dialling.clear()
    this.reach.clear()
    // webtorrent drops what it had of unfinished pieces with its client.
    this.unverified.clear()
    for (const piece of this.runtime.pieces) {
      piece.provisionalBytes = 0
      if (piece.status === 'downloading') piece.status = 'pending'
    }
  }

  wake(_pick: (networkId: string) => boolean, reconnect: (networkId: string) => boolean): void {
    // Peers on a network whose address changed are on dead sockets; webtorrent dials new ones.
    for (const [wire, peer] of this.peers) if (reconnect(peer.state.interfaceId)) wire.destroy()
  }

  systemResumed(now: number): void {
    // Time asleep says nothing about whether a network can reach the swarm.
    for (const reach of this.reach.values()) reach.answeredAt = now
  }

  /** One run: a client added to the torrent, until the run stops (pause, cancel, error, done).
   * Settles once the client is destroyed and its files closed. */
  private async run(): Promise<void> {
    const stop = this.runtime.stop.signal
    try {
      this.nameClient ??= await loadClientNamer()
      this.isPrivate ??= await isTorrentPrivate(this.torrentFile)
      this.store ??= await storeNamed(
        basename(this.destination),
        this.paths,
        (path) => this.runtime.file.written.add(path),
        {
          began: () => {
            this.writesOutstanding += 1
          },
          landed: () => {
            this.writesOutstanding = Math.max(0, this.writesOutstanding - 1)
            this.disk.landed(Date.now())
          }
        }
      )
      const client = await createClient({
        connect: (options) => this.connect(options),
        maxConns: PEERS_PER_NETWORK * Math.max(1, this.usable().length)
      })
      await new Promise<void>((resolve) => {
        let closing = false
        const close = (): void => {
          if (closing) return
          closing = true
          this.client = null
          this.closeClient = null
          // After a fatal error webtorrent has already torn itself down.
          if (client.destroyed) resolve()
          else client.destroy(() => resolve())
        }
        if (stop.aborted) return close()
        this.client = client
        this.closeClient = close
        stop.addEventListener('abort', close, { once: true })
        client.on('error', (error: unknown) => {
          this.host.failDownload(message(error), false, error)
          close()
        })
        client._connPool?.tcpServer.on('connection', (socket: Socket) => this.onIncoming(socket))
        this.add(client)
      })
    } catch (error) {
      this.host.failDownload(message(error), false, error)
    } finally {
      for (const peer of this.peers.values()) this.removePeer(peer)
      this.peers.clear()
      this.torrent = null
      this.engineTorrent = null
      this.webSeeds.clear()
      this.webSeedFailures.clear()
      this.webSeedRetryAt.clear()
      this.absentFromSeeds.clear()
      this.absentFileSeeds.clear()
      this.skippedAbsent.clear()
      this.badPieces.clear()
      this.pieceFailures.clear()
      if (this.absentSweep) clearTimeout(this.absentSweep)
      this.absentSweep = null
      this.ended = null
    }
  }

  /** The choice of files changed (requestPayload.selectedFiles): the engine fetches for the new
   * one now. Not running, the next run starts with it. */
  filesChosen(): void {
    if (this.torrent) this.selectFiles(this.torrent)
  }

  /** The trackers changed (runtime.customTrackers). If running, the client is restarted
   * so WebTorrent announces to the new trackers. */
  trackersChanged(): void {
    if (this.client) {
      const restart = async (): Promise<void> => {
        this.closeClient?.()
        await this.ended
        this.reset()
        if (!this.runtime.stop.signal.aborted) {
          this.reconcile()
        }
      }
      void restart()
    }
  }

  /** Asks the engine for the chosen files' pieces only, all of them with no choice made. What it
   * fetched before stays: a deselected piece just isn't asked for. */
  private selectFiles(torrent: Torrent): void {
    timed('engine select', () => {
      const chosen = this.runtime.requestPayload.selectedFiles
      if (torrent.pieces.length > 0) torrent.deselect(0, torrent.pieces.length - 1)
      torrent.files.forEach((file, index) => {
        if (!chosen || chosen.includes(index)) file.select()
      })
    })
  }

  /** A peer took `bytes` of a piece from this download, over `network`. */
  private onUpload(network: TorrentDownloadNetwork, peer: Peer, bytes: number): void {
    const { state } = this.runtime
    network.bytesUploaded += bytes
    state.bytesUploaded += bytes
    peer.state.bytesUploaded += bytes
    // Read as speeds on the download's clock (see updateSpeeds).
    this.runtime.uploadMeters.add(peer.state.id, network.id, bytes)
    this.host.scheduleUpdate()
  }

  private add(client: WebTorrent): void {
    const custom =
      this.isPrivate === false && this.runtime.customTrackers
        ? this.runtime.customTrackers
            .map((url) => normalizeTrackerUrl(url))
            .filter((url): url is string => Boolean(url))
        : undefined

    const torrent = client.add(this.torrentFile, {
      path: dirname(this.destination),
      store: this.store!,
      // Trusted as done, bar a hash check of a piece or two per file (more if one fails).
      bitfield: bitfieldOf(this.runtime.pieces.map((block) => block.status === 'completed')),
      // Nothing until webtorrent is ready to be told which files (below), as on a change.
      deselect: true,
      announce: custom && custom.length > 0 ? custom : undefined
    })
    this.engineTorrent = torrent
    torrent.on('wire', (wire: Wire, address: string, key?: string) =>
      this.onWire(wire, address, key)
    )
    torrent.on('verified', (index: number) => this.onVerified(index))
    torrent.once('ready', () => {
      this.torrent = torrent
      this.selectFiles(torrent)
      this.followEngine(torrent)
      this.syncWebSeeds()
    })
    torrent.on('error', (error: unknown) => this.host.failDownload(message(error), false, error))
    torrent.on('warning', (warning: unknown) => this.onWarning(torrent, warning))
  }

  /**
   * Gives every web seed the .torrent names (archive.org's, say) N connections on every network in
   * use (N = webSeedConnectionsPerNetwork, default 4), so archive.org's per-connection throttling
   * is overcome. A network that's switched off loses its copies with its peers (reconcile), and one
   * that comes back gets them again here. Failed slots are retried with exponential backoff.
   */
  private syncWebSeeds(): void {
    const torrent = this.torrent
    if (!torrent || torrent.destroyed) return
    const urls = (torrent.urlList ?? []).filter((url) => /^https?:\/\/.+/i.test(url))
    const slots = Math.min(this.slotsWanted(), this.slotCap ?? Number.POSITIVE_INFINITY)
    const now = Date.now()
    for (const network of this.usable()) {
      if (network.status !== 'on') continue
      for (const url of urls) {
        for (let slot = 0; slot < slots; slot++) {
          const key = webSeedKey(url, network.id, slot)
          if (this.webSeeds.has(key)) continue
          // Skip if still in backoff from a previous failure.
          const retryAt = this.webSeedRetryAt.get(key) ?? 0
          if (retryAt > now) continue
          this.webSeeds.set(key, null)
          this.chosen.set(key, network.id)
          void createWebSeed(
            url,
            network.id,
            torrent,
            () => this.host.networks.find(network.id),
            slot,
            (bytes) => this.host.limits.take(network.id, bytes),
            this.absentFromSeeds,
            (fileIndex) => this.noteAbsentFile(fileIndex, url, urls.length)
          )
            .then((conn) => {
              const stillWanted =
                this.torrent === torrent &&
                !torrent.destroyed &&
                this.webSeeds.get(key) === null &&
                this.usable().some((entry) => entry.id === network.id)
              if (!stillWanted) {
                conn.destroy()
                if (this.webSeeds.get(key) === null) this.webSeeds.delete(key)
                return
              }
              // Connected — reset failure count.
              this.webSeedFailures.delete(key)
              this.webSeedRetryAt.delete(key)
              this.webSeeds.set(key, conn)
              conn.once('close', () => {
                if (this.webSeeds.get(key) === conn) {
                  this.webSeeds.delete(key)
                  // Schedule a retry with backoff so syncWebSeeds picks it up.
                  const failures = (this.webSeedFailures.get(key) ?? 0) + 1
                  this.webSeedFailures.set(key, failures)
                  this.retryWebSeed(key, this.webSeedDelay(conn, failures))
                }
              })
              torrent.addWebSeed(conn)
            })
            .catch(() => {
              // Creation failed — apply backoff and let the next reconcile retry.
              this.webSeeds.delete(key)
              const failures = (this.webSeedFailures.get(key) ?? 0) + 1
              this.webSeedFailures.set(key, failures)
              this.retryWebSeed(
                key,
                Math.min(WEB_SEED_RETRY_BASE_MS * 2 ** (failures - 1), WEB_SEED_RETRY_MAX_MS)
              )
            })
        }
      }
    }
  }

  /** A piece that arrived whole and then failed its hash means the bytes behind that name are
   * not the bytes this torrent describes: a file replaced on the server since the torrent was
   * made serves a perfectly good 200 for content that can never verify. Nothing says so — the
   * speed reads full while not a byte is kept — so the pieces are counted per file, and a file
   * that keeps failing is left out like one no seed has.
   *
   * A piece can also fail for an ordinary reason: a peer sending rubbish, a flipped bit. One or
   * two are not evidence, which is why it takes several distinct pieces of the same file — or
   * one piece that has failed so many times over that no sender explains it. A file can own a
   * single piece that never matches, and counting only distinct pieces would refetch it for
   * ever. */
  private onWarning(torrent: Torrent, warning: unknown): void {
    const failed = /^Piece (\d+) failed verification$/.exec(message(warning))
    if (!failed) return
    const index = Number(failed[1])
    const attempts = (this.pieceFailures.get(index) ?? 0) + 1
    this.pieceFailures.set(index, attempts)
    const start = index * torrent.pieceLength
    const end = start + torrent.pieceLength - 1
    for (const [fileIndex, file] of torrent.files.entries()) {
      if (file.offset > end || file.offset + file.length <= start) continue
      if (this.skippedAbsent.has(fileIndex)) continue
      const failures = this.badPieces.get(fileIndex) ?? new Set<number>()
      failures.add(index)
      this.badPieces.set(fileIndex, failures)
      if (failures.size === 1 && attempts === 1) {
        logWebSeed(`piece ${index} of "${file.path}" arrived but did not match the torrent`)
      }
      const spread = failures.size >= BAD_PIECES_BEFORE_SKIP
      const stuck = attempts >= RETRIES_BEFORE_BAD_PIECE
      if (!spread && !stuck) continue
      logWebSeed(
        spread
          ? `${failures.size} pieces of "${file.path}" arrived and none matched — what the ` +
              `server holds under that name is not what this torrent describes; leaving it out`
          : `piece ${index} of "${file.path}" has arrived and failed its hash ${attempts} ` +
              `times — it cannot be built from what the server serves; leaving the file out`
      )
      this.skippedAbsent.add(fileIndex)
      this.sweepAbsent()
    }
  }

  /** One seed has answered "not here" for a file. When every seed has said it of the same file,
   * there is nowhere left to fetch it from: the download is told to stop wanting it.
   *
   * A torrent names files at the paths they had when it was made, and a server is free to rename
   * them afterwards — archive.org does. Left in, those files' pieces stay wanted for the life of
   * the download, and once the pieces that can be fetched run out they are all the piece picker
   * has to look through: every wire asking what to fetch next walks the whole torrent, finds
   * nothing it can have, and asks again. That search is what locks the main thread up.
   */
  private noteAbsentFile(fileIndex: number, seedUrl: string, seeds: number): void {
    const said = this.absentFileSeeds.get(fileIndex) ?? new Set<string>()
    said.add(seedUrl)
    this.absentFileSeeds.set(fileIndex, said)
    if (said.size < seeds || this.skippedAbsent.has(fileIndex)) return
    this.skippedAbsent.add(fileIndex)
    const name = this.torrent?.files[fileIndex]?.path ?? `file ${fileIndex}`
    logWebSeed(`no seed has "${name}" — it is being left out of this download`)
    this.sweepAbsent()
  }

  /** Leaves out every file found unfetchable so far, together and a little later. Leaving one out
   * rebuilds the whole choice — every piece of the torrent walked several times over, and the
   * engine's wanted list built again — so doing it per file turns a torrent with dozens of them
   * into dozens of those, which is the stall this is meant to end. */
  private sweepAbsent(): void {
    if (this.absentSweep) return
    this.absentSweep = setTimeout(() => {
      this.absentSweep = null
      this.host.skipAbsentFiles?.([...this.skippedAbsent])
    }, ABSENT_SWEEP_MS)
    this.absentSweep.unref?.()
  }

  /** How long a closed web seed slot waits before it is opened again. A seed that said it was
   * busy or limiting requests is waited out for longer than one whose connection simply dropped,
   * and for as long as it asked when it named a time. */
  private webSeedDelay(conn: Wire, failures: number): number {
    const seed = conn as Wire & { transientError?: boolean; retryAfterMs?: number | null }
    if (!seed.transientError) {
      return Math.min(WEB_SEED_RETRY_BASE_MS * 2 ** (failures - 1), WEB_SEED_RETRY_MAX_MS)
    }
    const asked = seed.retryAfterMs
    if (asked !== null && asked !== undefined && asked > 0) {
      return Math.min(asked, WEB_SEED_BUSY_RETRY_MAX_MS)
    }
    return WEB_SEED_BUSY_RETRY_MS
  }

  /** Closes a web seed because fewer are wanted, not because it failed. The entry goes first so
   * the close handler doesn't count it against the slot or sit it out in a backoff: there is
   * nothing wrong with this seed, and it should come straight back when the drive catches up. */
  private dropWebSeed(key: string): void {
    const conn = this.webSeeds.get(key)
    if (!conn) return
    this.webSeeds.delete(key)
    conn.destroy()
  }

  /** Holds a slot shut for `delay`, then has it reconsidered. */
  private retryWebSeed(key: string, delay: number): void {
    const wait = jittered(delay)
    this.webSeedRetryAt.set(key, Date.now() + wait)
    setTimeout(() => this.host.reconcile(), wait)
  }

  /** The networks peers may use now. One that can't reach the swarm stays, for its one dial. */
  private usable(): TorrentDownloadNetwork[] {
    return this.runtime.state.networks.filter(
      (network) => network.status === 'on' || network.status === 'unreachable'
    )
  }

  private reachOf(networkId: string, now = Date.now()): { dials: number; answeredAt: number } {
    let reach = this.reach.get(networkId)
    if (!reach) this.reach.set(networkId, (reach = { dials: 0, answeredAt: now }))
    return reach
  }

  /** webtorrent's `connect` hook: every outgoing peer comes through here. */
  private connect({
    host: address,
    port,
    key
  }: {
    host: string
    port: number
    key?: string
  }): Socket {
    // A twin goes over the network its key names, or nowhere.
    const twinOn = key ? twinNetwork(key) : null
    if (twinOn) return this.connectTwin(address, port, key!, twinOn)
    // A peer named by hostname (a magnet's x.pe can be) has no family: no network takes it.
    const family = isIP(address) as 0 | 4 | 6
    const peersOn = (id: string): number =>
      (this.dialling.get(id) ?? 0) +
      [...this.peers.values()].filter((peer) => peer.state.interfaceId === id).length
    const routes = new Map<string, NetworkRoute>()
    for (const network of this.usable()) {
      const iface = this.host.networks.find(network.id)
      const route = family ? iface && routesFor(iface, [{ address, family }])[0] : undefined
      if (!route) continue
      // An unreachable network gets one dial at a time, to find out when it's back.
      if (network.status === 'unreachable' && peersOn(network.id) > 0) continue
      routes.set(network.id, route)
    }
    const networkId = pickNetwork([...routes.keys()].map((id) => ({ id, peers: peersOn(id) })))
    if (!networkId) {
      const socket = new Socket()
      process.nextTick(() => socket.destroy(new Error('No network in use can reach this peer')))
      return socket
    }

    this.chosen.set(addressOf(address, port), networkId)
    this.dialledOut.add(addressOf(address, port))
    return this.dial(routes.get(networkId)!, port, networkId)
  }

  /** A twin's dial: over `networkId` only, if it is on and has a route to the peer. */
  private connectTwin(address: string, port: number, key: string, networkId: string): Socket {
    const family = isIP(address) as 0 | 4 | 6
    const network = this.usable().find((entry) => entry.id === networkId)
    const iface = network && this.host.networks.find(network.id)
    const route = family && iface ? routesFor(iface, [{ address, family }])[0] : undefined
    if (!route || network?.status !== 'on') {
      const socket = new Socket()
      process.nextTick(() => socket.destroy(new Error('Twin network cannot reach this peer')))
      return socket
    }
    this.chosen.set(key, networkId)
    return this.dial(route, port, networkId)
  }

  /**
   * Dials a peer again over every other network that is on, each as a client of its own (see
   * addTwinPeer in patches/webtorrent+3.0.21.patch): a swarm of one fast peer then fills more
   * than one network. Only peers this run dialled out to, whose address is where they listen.
   */
  private dialTwins(now: number): void {
    const torrent = this.engineTorrent
    if (!torrent) return
    const on = this.usable().filter((network) => network.status === 'on')
    if (on.length < 2) return
    const originals = new Map<string, string>()
    for (const [wire, peer] of this.peers) {
      const address = wire as Wire & { remoteAddress?: string; remotePort?: number }
      if (!address.remoteAddress || !address.remotePort) continue
      const key = addressOf(address.remoteAddress, address.remotePort)
      if (this.dialledOut.has(key) && this.chosen.get(key) === peer.state.interfaceId) {
        originals.set(key, peer.state.interfaceId)
      }
    }
    for (const [address, networkId] of originals) {
      for (const network of on) {
        if (network.id === networkId) continue
        const key = twinKey(address, network.id)
        if ((this.twinRetryAt.get(key) ?? 0) > now) continue
        this.twinRetryAt.set(key, now + TWIN_RETRY_MS)
        torrent.addTwinPeer(address, key, this.twinIdFor(network.id))
      }
    }
  }

  /** A peer id for `networkId`'s twins: the client's prefix (its name and version), the rest its
   * own. */
  private twinIdFor(networkId: string): string {
    let id = this.twinIds.get(networkId)
    if (!id) {
      const prefix = (this.client as WebTorrent & { peerId?: string })?.peerId?.slice(0, 16) ?? ''
      const rest = Array.from({ length: (40 - prefix.length) / 2 }, () =>
        Math.floor(Math.random() * 256)
          .toString(16)
          .padStart(2, '0')
      ).join('')
      id = prefix + rest
      this.twinIds.set(networkId, id)
    }
    return id
  }

  /** Opens a socket to a peer over a network, counted as a dial on it until it settles. */
  private dial(route: NetworkRoute, port: number, networkId: string): Socket {
    this.dialling.set(networkId, (this.dialling.get(networkId) ?? 0) + 1)
    this.reachOf(networkId).dials += 1
    const socket = connectRoute(route, port)
    let settled = false
    const settle = (): void => {
      if (settled) return
      settled = true
      this.dialling.set(networkId, (this.dialling.get(networkId) ?? 1) - 1)
    }
    socket.once('connect', settle)
    socket.once('close', settle)
    this.limit(socket, networkId)
    return socket
  }

  /** Puts what a peer sends through the speed and data limits (see Limits). push() is where
   * the socket's bytes come in, whoever is reading them: a 'data' listener here would set it
   * flowing before webtorrent is ready to read. */
  private limit(socket: Socket, networkId: string): void {
    const push = socket.push.bind(socket)
    socket.push = (chunk: Buffer | null, encoding?: BufferEncoding): boolean => {
      const wait = chunk ? this.host.limits.take(networkId, chunk.length) : 0
      if (wait > 0) {
        // ponytail: webtorrent's pipe resumes the socket when its wire drains, which can cut a
        // wait short; the debt it leaves only lengthens the next one, so the rate still holds.
        socket.pause()
        setTimeout(() => socket.resume(), wait)
      }
      return push(chunk, encoding)
    }
  }

  /** A peer dialling in: it's on the network whose address it reached. One that reached no
   * network in use isn't put on any, and onWire drops it. */
  private onIncoming(socket: Socket): void {
    // A dual-stack server sees IPv4 as IPv4-mapped IPv6.
    const local = socket.localAddress?.replace(/^::ffff:/, '')
    const network = this.usable().find((entry) =>
      this.host.networks.find(entry.id)?.addresses.some((address) => address.address === local)
    )
    // As webtorrent names an incoming peer: the address as the socket gives it, no brackets.
    if (!network) return
    this.chosen.set(`${socket.remoteAddress}:${socket.remotePort}`, network.id)
    this.limit(socket, network.id)
  }

  private onWire(wire: Wire, address: string, key = address): void {
    // A twin is filed under its own key; every other peer under its address.
    // A web seed too: it has no address, only its key.
    const networkId = this.chosen.get(twinNetwork(key) || isWebSeedKey(key) ? key : address)
    const network = this.runtime.state.networks.find((entry) => entry.id === networkId)
    if (!network) {
      wire.destroy()
      return
    }
    // Every network uploads, whatever its kind: each has an address of its own, and webtorrent's
    // tit-for-tat gives a network's peers back what they send it.

    const reach = this.reachOf(network.id)
    reach.dials = 0
    reach.answeredAt = Date.now()
    if (network.status === 'unreachable') network.status = 'on'

    const peerState: TorrentPeerState = {
      id: this.nextPeerId++,
      interfaceId: network.id,
      status: 'connected',
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      bytesUploaded: 0,
      uploadSpeedBytesPerSec: 0,
      client: wire.peerId ? (this.nameClient?.(wire.peerId) ?? null) : null
    }
    const peer: Peer = { state: peerState }
    this.peers.set(wire, peer)
    const { state } = this.runtime
    state.peers.push(peerState)
    state.peakPeers = Math.max(state.peakPeers, state.peers.length)

    wire.on('piece', (index: number, _offset: number, buffer: Uint8Array) => {
      peerState.bytesDownloaded += buffer.length
      peerState.status = 'receiving'
      const pending = this.unverified.get(index) ?? {}
      pending[network.id] = (pending[network.id] ?? 0) + buffer.length
      this.unverified.set(index, pending)
      const piece = this.runtime.pieces[index]
      if (piece) {
        // In flight now; it counts once verified (onVerified).
        if (piece.status === 'pending') {
          piece.status = 'downloading'
          piece.interfaceId = network.id
        }
        const provisional = Object.values(pending).reduce((sum, bytes) => sum + bytes, 0)
        const length = piece.rangeEnd === null ? 0 : piece.rangeEnd - piece.rangeStart + 1
        piece.provisionalBytes = Math.min(length, provisional)
      }
      this.runtime.meters.add(peerState.id, network.id, buffer.length)
      this.host.scheduleUpdate()
    })
    wire.on('upload', (bytes: number) => this.onUpload(network, peer, bytes))
    wire.once('close', () => {
      if (this.peers.delete(wire)) this.removePeer(peer)
    })
    this.host.scheduleUpdate()
  }

  private removePeer(peer: Peer): void {
    const { peers } = this.runtime.state
    const index = peers.indexOf(peer.state)
    if (index >= 0) peers.splice(index, 1)
    this.runtime.meters.connections.delete(peer.state.id)
    this.runtime.uploadMeters.connections.delete(peer.state.id)
    this.host.scheduleUpdate()
  }

  /** A piece verified and written: it counts now, credited to the networks that delivered it. */
  private onVerified(index: number): void {
    const piece = this.runtime.pieces[index]
    const received = this.unverified.get(index) ?? {}
    this.unverified.delete(index)
    // A skipped piece fetched anyway isn't this download's: nothing chosen needs it.
    if (!piece || piece.status === 'completed' || piece.status === 'skipped') return
    if (piece.rangeEnd === null) return
    const { state } = this.runtime
    const length = piece.rangeEnd - piece.rangeStart + 1
    // Found on disk rather than received: whoever held it last, else the first network in use.
    const fallback = piece.interfaceId ?? this.usable()[0]?.id ?? state.networks[0].id
    const shares = creditPiece(received, length, fallback)
    state.bytesDownloaded += length - piece.bytesDownloaded
    for (const [id, bytes] of Object.entries(piece.bytesByInterface)) {
      const network = state.networks.find((entry) => entry.id === id)
      if (network) network.bytesDownloaded -= bytes
    }
    for (const [id, bytes] of Object.entries(shares)) {
      const network = state.networks.find((entry) => entry.id === id)
      if (network) network.bytesDownloaded += bytes
    }
    piece.bytesByInterface = shares
    piece.bytesDownloaded = length
    piece.provisionalBytes = 0
    piece.interfaceId = Object.entries(shares).sort((a, b) => b[1] - a[1])[0][0]
    piece.status = 'completed'
    this.host.scheduleUpdate()
  }

  /**
   * Once webtorrent has checked what is on disk: a piece it found wanting, though this download
   * had it as done, is fetched again — and isn't done here either, or the download would be
   * published without it.
   */
  private followEngine(torrent: Torrent): void {
    let changed = false
    for (const piece of this.runtime.pieces) {
      if (piece.status === 'completed' && !torrent.bitfield.get(piece.index)) {
        piece.status = 'pending'
        piece.bytesDownloaded = 0
        piece.provisionalBytes = 0
        piece.bytesByInterface = {}
        changed = true
      }
    }
    if (changed) {
      recomputeAggregates(this.runtime.state, this.runtime.pieces)
      this.host.scheduleUpdate()
    }
  }
}
