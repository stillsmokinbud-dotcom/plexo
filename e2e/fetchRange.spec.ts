import { createServer, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import { fetchRange, HttpStatusError } from '../src/main/download/chunkDownloader'
import { StreamConnection } from '../src/main/network/routes'
import type { NetworkInterfaceInfo } from '../src/shared/types'

// P. What fetchRange accepts from a server, and what it refuses. A web seed runs dozens of these
// at once, so what each one holds in memory is the download's memory: the range's bytes land in
// one buffer of the size asked for, and a body that doesn't fit it is a rejection, not a resize.

const loopback: NetworkInterfaceInfo = {
  id: 'lo',
  device: 'lo',
  displayName: 'loopback',
  addresses: [{ address: '127.0.0.1', family: 4, netmask: '255.0.0.0' }],
  kind: 'ethernet'
}

/** A server that answers every range with `body(start, end)`, or a bare status. */
function serving(
  reply: (start: number, end: number) => { status?: number; body?: Buffer; total?: number }
): Promise<{ url: string; close: () => Promise<void> }> {
  const app: Server = createServer((req, res) => {
    const [start, end] = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range))!.slice(1).map(Number)
    const { status = 206, body, total = 1_000_000 } = reply(start, end)
    if (!body) {
      res.writeHead(status).end()
      return
    }
    res.writeHead(status, {
      'content-range': `bytes ${start}-${end}/${total}`,
      'content-length': String(body.length)
    })
    res.end(body)
  })
  return new Promise((resolve) => {
    app.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${(app.address() as AddressInfo).port}/f.bin`,
        close: () => new Promise((done) => app.close(() => done()))
      })
    })
  })
}

const connect = (): StreamConnection => new StreamConnection(() => loopback, { timeoutMs: 5_000 })

test.describe('fetchRange', () => {
  test('returns exactly the bytes asked for', async () => {
    const { url, close } = await serving((s, e) => ({ body: Buffer.alloc(e - s + 1, 9) }))
    const connection = connect()
    const { body } = await fetchRange(url, 100, 1123, connection)
    expect(body.length).toBe(1024)
    expect(body.every((byte) => byte === 9)).toBe(true)
    connection.close()
    await close()
  })

  test('refuses a body longer than the range, rather than growing to fit it', async () => {
    // The buffer is the size of the range and nothing resizes it: an overlong body is the
    // server misbehaving, and quietly keeping it would put the extra bytes in the next piece.
    const { url, close } = await serving((s, e) => ({ body: Buffer.alloc(e - s + 1 + 500, 1) }))
    const connection = connect()
    await expect(fetchRange(url, 0, 1023, connection)).rejects.toThrow(/more than the 1024 bytes/)
    connection.close()
    await close()
  })

  test('refuses a body shorter than the range', async () => {
    const { url, close } = await serving((s, e) => ({ body: Buffer.alloc(e - s + 1 - 10, 1) }))
    const connection = connect()
    await expect(fetchRange(url, 0, 1023, connection)).rejects.toThrow(/1014 bytes for a 1024/)
    connection.close()
    await close()
  })

  test('reports the status, so a caller can tell a busy server from a missing file', async () => {
    for (const [status, transient] of [
      [503, true],
      [429, true],
      [404, false],
      [403, false]
    ] as const) {
      const { url, close } = await serving(() => ({ status }))
      const connection = connect()
      const error = await fetchRange(url, 0, 1023, connection).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(HttpStatusError)
      expect((error as HttpStatusError).status).toBe(status)
      expect((error as HttpStatusError).transient).toBe(transient)
      connection.close()
      await close()
    }
  })
})
