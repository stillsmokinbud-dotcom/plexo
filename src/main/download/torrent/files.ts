// Choosing which of a torrent's files to download. Pure.

/**
 * The files to download, from what the window asked for: null for all of them. Indexes that don't
 * name a file, or none at all, are refused.
 */
export function chosenFiles(
  requested: readonly number[] | undefined,
  count: number
): Set<number> | null {
  if (requested === undefined) return null
  const chosen = new Set(requested)
  if ([...chosen].some((index) => !Number.isInteger(index) || index < 0 || index >= count)) {
    throw new Error('A file chosen for this torrent isn’t in it')
  }
  if (chosen.size === 0) throw new Error('Choose at least one file to download')
  return chosen.size === count ? null : chosen
}

/**
 * BEP47 padding: filler inserted so each real file starts on a piece boundary. It holds nothing
 * anyone asked for, and it is the only file in no piece of its own — every piece it touches it
 * shares with a real neighbour.
 */
const PADDING_PATH = /(^|[/\\])\.(pad|_+padding_file)([/\\]|$)/i
export const isPaddingFile = (path: string): boolean => PADDING_PATH.test(path)

/** The first and last piece each file has bytes in; null for an empty file, which has none. */
function fileSpans(
  files: readonly { length: number }[],
  pieceLength: number
): ([number, number] | null)[] {
  let offset = 0
  return files.map((file) => {
    const span: [number, number] | null =
      file.length > 0
        ? [Math.floor(offset / pieceLength), Math.floor((offset + file.length - 1) / pieceLength)]
        : null
    offset += file.length
    return span
  })
}

/**
 * Which pieces the chosen files need: a piece is needed when any byte of it belongs to one. The
 * pieces at a chosen file's edges hold bytes of its neighbours too; those are fetched with them
 * (a piece is only ever verified whole), then removed when the download is published.
 *
 * Padding never makes a piece wanted on its own. It shares every piece it touches with a real
 * neighbour, so dropping it costs nothing when that neighbour is in — the padding bytes arrive
 * with the piece either way. When the neighbour is out, it costs everything: the padding would
 * keep that file's edge piece wanted, and that piece can only be built from the bytes of the
 * file that was left out. A file dropped because the server no longer serves what the torrent
 * describes would be refetched through its padding for the life of the download.
 */
export function wantedPieces(
  files: readonly { length: number; path?: string }[],
  pieceLength: number,
  chosen: ReadonlySet<number>
): boolean[] {
  const total = files.reduce((sum, file) => sum + file.length, 0)
  const wanted = new Array<boolean>(Math.ceil(total / pieceLength)).fill(false)
  fileSpans(files, pieceLength).forEach((span, index) => {
    if (!span || !chosen.has(index)) return
    const path = files[index].path
    if (path !== undefined && isPaddingFile(path)) return
    for (let piece = span[0]; piece <= span[1]; piece++) wanted[piece] = true
  })
  return wanted
}

/** The files every piece of which is in: downloaded, whatever is chosen. An empty file is. */
export function finishedFiles(
  files: readonly { length: number }[],
  pieceLength: number,
  completed: readonly boolean[]
): Set<number> {
  const finished = new Set<number>()
  fileSpans(files, pieceLength).forEach((span, index) => {
    if (!span || completed.slice(span[0], span[1] + 1).every(Boolean)) finished.add(index)
  })
  return finished
}
