import { createServer, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import { createWebSeed, fileUrl, rangesFor } from '../src/main/download/torrent/webSeeds'
import type { NetworkInterfaceInfo } from '../src/shared/types'

type Seed = Awaited<ReturnType<typeof createWebSeed>>

// P. A .torrent outlives the files it names: archive.org renames a file and every request for the
// old path answers 404 for good. A web seed only has one request in flight at a time, so a few
// such files are enough to idle every connection unless the seed stops asking for them.

const PIECE = 64 * 1024
const PRESENT = 'present.bin'
const RENAMED = 'renamed.bin'

/** Two files: one the server has, one it has not. Counts what was asked of it. */
function server(): Promise<{
  base: string
  hits: Record<string, number>
  close: () => Promise<void>
}> {
  const hits: Record<string, number> = { [PRESENT]: 0, [RENAMED]: 0 }
  const app: Server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '').replace(/^\//, ''))
    hits[name] = (hits[name] ?? 0) + 1
    if (name !== PRESENT) {
      res.writeHead(404).end()
      return
    }
    const [start, end] = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range))!.slice(1).map(Number)
    res.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${PIECE * 2}`,
      'content-length': String(end - start + 1)
    })
    res.end(Buffer.alloc(end - start + 1, 7))
  })
  return new Promise((resolve) => {
    app.listen(0, '127.0.0.1', () => {
      const { port } = app.address() as AddressInfo
      resolve({
        base: `http://127.0.0.1:${port}/`,
        hits,
        close: () => new Promise((done) => app.close(() => done()))
      })
    })
  })
}

const loopback: NetworkInterfaceInfo = {
  id: 'lo',
  device: 'lo',
  displayName: 'loopback',
  addresses: [{ address: '127.0.0.1', family: 4, netmask: '255.0.0.0' }],
  kind: 'ethernet'
}

/** A torrent of two files, one piece each. */
const torrent = {
  pieceLength: PIECE,
  files: [
    { path: PRESENT, offset: 0, length: PIECE },
    { path: RENAMED, offset: PIECE, length: PIECE }
  ]
}

const ask = (seed: Seed, piece: number): Promise<Error | null> =>
  new Promise((resolve) => seed.httpRequest(piece, 0, PIECE, (error) => resolve(error)))

test.describe('a web seed that is missing a file', () => {
  test('asks the server once, then refuses without going near the network', async () => {
    const { base, hits, close } = await server()
    const absent = new Set<string>()
    const seed = await createWebSeed(
      base,
      'lo',
      torrent as never,
      () => loopback,
      0,
      undefined,
      absent
    )
    ;(seed as unknown as { _torrent: unknown })._torrent = torrent

    // Piece 1 is the file the server no longer has. Ask for it repeatedly.
    for (let i = 0; i < 5; i++) expect(await ask(seed, 1)).toBeInstanceOf(Error)

    // One request reached the server; the rest were refused from what it had already said.
    expect(hits[RENAMED]).toBe(1)
    expect([...absent]).toEqual([fileUrl(base, RENAMED)])

    // The file it does have is unaffected — a dead file must not poison the live ones.
    expect(await ask(seed, 0)).toBeNull()
    expect(hits[PRESENT]).toBe(1)

    seed.destroy()
    await close()
  })

  test('a piece it cannot get is never offered again, so the picker stops handing it over', async () => {
    const { base, close } = await server()
    const seed = await createWebSeed(
      base,
      'lo',
      torrent as never,
      () => loopback,
      0,
      undefined,
      new Set<string>()
    )
    ;(seed as unknown as { _torrent: unknown })._torrent = torrent

    // Everything the seed says goes out as bytes on its own stream, so counting them says
    // whether an offer was really made rather than merely attempted.
    let sent = 0
    seed.on('data', (chunk: Buffer) => {
      sent += chunk.length
    })
    const saidSomething = async (fn: () => void): Promise<boolean> => {
      const before = sent
      fn()
      await new Promise((done) => setImmediate(done))
      return sent > before
    }

    // webtorrent re-offers a piece ten seconds after a request for it failed. Left alone, that
    // offer comes back and the wire is handed the same dead piece for the life of the download:
    // the loop that locked the window up.
    expect(await ask(seed, 1)).toBeInstanceOf(Error)
    expect(await saidSomething(() => seed.have(1))).toBe(false)

    // A piece it can get is still offered normally.
    expect(await ask(seed, 0)).toBeNull()
    expect(await saidSomething(() => seed.have(0))).toBe(true)

    seed.destroy()
    await close()
  })

  test('one slot’s 404 stops every other slot asking too', async () => {
    const { base, hits, close } = await server()
    const absent = new Set<string>()
    const make = (slot: number): Promise<Seed> =>
      createWebSeed(base, 'lo', torrent as never, () => loopback, slot, undefined, absent).then(
        (seed) => {
          ;(seed as unknown as { _torrent: unknown })._torrent = torrent
          return seed
        }
      )

    const slots = await Promise.all([make(0), make(1), make(2), make(3)])
    // The first slot learns it; the other three never ask.
    expect(await ask(slots[0], 1)).toBeInstanceOf(Error)
    for (const slot of slots.slice(1)) expect(await ask(slot, 1)).toBeInstanceOf(Error)
    expect(hits[RENAMED]).toBe(1)

    for (const slot of slots) slot.destroy()
    await close()
  })

  test('rangesFor leaves padding files unfetched and splits a piece across files', () => {
    const parts = rangesFor(
      'https://host/item/',
      {
        pieceLength: 100,
        files: [
          { path: 'a.bin', offset: 0, length: 60 },
          { path: '.____padding_file/1', offset: 60, length: 10 },
          { path: 'b.bin', offset: 70, length: 60 }
        ]
      },
      50,
      50
    )
    expect(parts).toEqual([
      { url: 'https://host/item/a.bin', start: 50, end: 59, file: 0 },
      { url: null, start: 0, end: 9, file: 1 },
      { url: 'https://host/item/b.bin', start: 0, end: 29, file: 2 }
    ])
  })

  test('names the file a 404 was for, once, and not padding', async () => {
    const { base, close } = await server()
    const absent = new Set<string>()
    const named: number[] = []
    const seed = await createWebSeed(
      base,
      'lo',
      torrent as never,
      () => loopback,
      0,
      undefined,
      absent,
      (index) => named.push(index)
    )
    ;(seed as unknown as { _torrent: unknown })._torrent = torrent

    // RENAMED is the torrent's second file. Asking repeatedly names it once: a caller counting
    // how many seeds have disowned a file must not be told the same thing twice by one of them.
    for (let i = 0; i < 4; i++) await ask(seed, 1)
    expect(named).toEqual([1])

    // The file that is there never gets named.
    expect(await ask(seed, 0)).toBeNull()
    expect(named).toEqual([1])

    seed.destroy()
    await close()
  })
})
