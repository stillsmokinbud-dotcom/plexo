// Files a torrent carries that nobody asked for. Pure, and shared by the main process (which
// decides which pieces to fetch) and the window (which decides what starts ticked).

/**
 * BEP47 padding: filler inserted so each real file starts on a piece boundary. It holds nothing
 * anyone asked for, and it is the only file in no piece of its own — every piece it touches it
 * shares with a real neighbour, so leaving it out costs nothing.
 */
const PADDING_PATH = /(^|[/\\])\.(pad|_+padding_file)([/\\]|$)/i

export const isPaddingFile = (path: string): boolean => PADDING_PATH.test(path)

/**
 * archive.org's housekeeping, which it adds to every item and keeps changing afterwards: the
 * search index, the metadata dumps, the file manifest, the thumbnail, the torrent itself.
 *
 * These are worth leaving out by default for a reason beyond being useless. archive.org rewrites
 * them whenever anything in the item changes — a file renamed, a new upload, a derived format —
 * so by the time a long download reaches them, what the server holds is no longer what the
 * torrent describes. The piece they sit in can then never be built, and a torrent that is
 * otherwise finished sits at 99% refetching it. Every other client hits this too.
 */
const ARCHIVE_SIDECAR =
  /(^|[/\\])(__ia_thumb\.jpg|[^/\\]*_(meta\.(sqlite|xml)|files\.xml|reviews\.xml|archive\.torrent|itemimage\.jpg))$/i

export const isArchiveSidecar = (path: string): boolean => ARCHIVE_SIDECAR.test(path)

/** What a torrent starts with unticked: filler, and the uploader's own housekeeping. */
export const isJunkFile = (path: string): boolean => isPaddingFile(path) || isArchiveSidecar(path)

/** The indexes of a torrent's files that start unticked. */
export function junkFiles(files: readonly { path: string }[]): number[] {
  return files.flatMap((file, index) => (isJunkFile(file.path) ? [index] : []))
}
