import { expect, test } from '@playwright/test'
import { wantedPieces } from '../src/main/download/torrent/files'
import {
  isArchiveSidecar,
  isJunkFile,
  isJunkLink,
  isPaddingFile,
  junkFiles
} from '../src/shared/torrentJunk'

const PIECE = 1024

/** A torrent laid out the way archive.org's are: each real file padded up to a piece boundary. */
const torrent = [
  { path: 'game-a.zip', length: PIECE + 100 },
  { path: '.____padding_file/0', length: PIECE - 100 },
  { path: 'game-b.zip', length: PIECE + 300 },
  { path: '.____padding_file/1', length: PIECE - 300 },
  { path: 'notes_meta.sqlite', length: 200 }
]

test.describe('isPaddingFile', () => {
  test('knows the conventional padding names', () => {
    expect(isPaddingFile('.____padding_file/135')).toBe(true)
    expect(isPaddingFile('.pad/512')).toBe(true)
    expect(isPaddingFile('folder/.____padding_file/7')).toBe(true)
    expect(isPaddingFile('folder\\.____padding_file\\7')).toBe(true)
  })

  test('leaves real files alone', () => {
    expect(isPaddingFile('game-a.zip')).toBe(false)
    expect(isPaddingFile('my .pad notes.txt')).toBe(false)
    expect(isPaddingFile('padding_file/1')).toBe(false)
  })
})

test.describe('wantedPieces', () => {
  test('fetches a chosen file whole, padding and all', () => {
    const wanted = wantedPieces(torrent, PIECE, new Set([0, 1]))
    // game-a.zip spans pieces 0-1; its padding shares piece 1 and rides along.
    expect(wanted.slice(0, 2)).toEqual([true, true])
  })

  test('does not keep a dropped file’s edge piece wanted through its padding', () => {
    // game-b.zip is left out — it is not what the server serves any more — but its padding is
    // still chosen, exactly as a torrent client leaves it. Before this fix the padding kept
    // game-b's last piece wanted, and that piece can only be built from game-b's own bytes, so
    // it was refetched and failed its hash for ever.
    const chosen = new Set([0, 1, 3, 4])
    const wanted = wantedPieces(torrent, PIECE, chosen)
    const paddingOnly = Math.floor(
      (torrent[0].length + torrent[1].length + torrent[2].length) / PIECE
    )
    expect(wanted[paddingOnly]).toBe(false)
  })

  test('still wants a piece a padding block shares with a chosen real file', () => {
    const wanted = wantedPieces(torrent, PIECE, new Set([2, 3]))
    expect(wanted.some(Boolean)).toBe(true)
  })

  test('wants nothing when every chosen file is padding', () => {
    expect(wantedPieces(torrent, PIECE, new Set([1, 3])).some(Boolean)).toBe(false)
  })
})

test.describe('junk files a torrent starts with unticked', () => {
  test('archive.org housekeeping is junk', () => {
    for (const name of [
      'legend-of-heroes-trails_meta.sqlite',
      'legend-of-heroes-trails_meta.xml',
      'legend-of-heroes-trails_files.xml',
      'legend-of-heroes-trails_reviews.xml',
      'legend-of-heroes-trails_archive.torrent',
      '__ia_thumb.jpg',
      'folder/some-item_meta.sqlite'
    ]) {
      expect(isArchiveSidecar(name), name).toBe(true)
    }
  })

  test('real files are not junk', () => {
    for (const name of [
      'Moero Crystal H (Japan) [T-En by Moero Fan Localization v2.0.1803] [n].zip',
      'my_meta.sqlite.zip',
      'notes.xml',
      'game.torrent.zip'
    ]) {
      expect(isJunkFile(name), name).toBe(false)
    }
  })

  test('picks out the filler and the housekeeping, and nothing else', () => {
    expect(
      junkFiles([
        { path: 'game-a.zip' },
        { path: '.____padding_file/0' },
        { path: 'game-b.zip' },
        { path: 'item_meta.sqlite' },
        { path: '__ia_thumb.jpg' }
      ])
    ).toEqual([1, 3, 4])
  })
})

test.describe('archive.org housekeeping in a pasted batch', () => {
  const links = [
    'https://archive.org/download/XBOX_360_2/XBOX_360_2_files.xml',
    'https://archive.org/download/XBOX_360_2/XBOX_360_2_meta.sqlite',
    'https://archive.org/download/XBOX_360_2/XBOX_360_2_meta.xml',
    'https://archive.org/download/XBOX_360_2/XBOX_360_2_reviews.xml',
    'https://archive.org/download/XBOX_360_2/__ia_thumb.jpg',
    'https://archive.org/download/XBOX_360_2/xbox360_thumb.jpg'
  ]

  test('every one of them is left out of a batch', () => {
    for (const link of links) expect(isJunkLink(link), link).toBe(true)
  })

  test('the games in the same listing are kept', () => {
    for (const link of [
      'https://archive.org/download/XBOX_360_2/Halo%203%20%28USA%29.zip',
      'https://archive.org/download/XBOX_360_2/xbox360.jpg',
      'https://archive.org/download/XBOX_360_2/some_meta.sqlite.zip',
      'magnet:?xt=urn:btih:abc'
    ]) {
      expect(isJunkLink(link), link).toBe(false)
    }
  })

  test('a link with an escaped name is judged by the real name', () => {
    expect(isJunkLink('https://archive.org/download/X/My%20Item_meta.xml')).toBe(true)
  })

  test('something that is not a URL is kept, to fail loudly rather than vanish', () => {
    expect(isJunkLink('not a url at all')).toBe(false)
  })
})
