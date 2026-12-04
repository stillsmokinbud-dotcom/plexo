// Files that come along with what someone asked for but are not it. Pure, and shared by the main
// process (which decides which pieces to fetch) and the window (which decides what starts ticked,
// and which of a pasted batch of links to start at all).

/**
 * BEP47 padding: filler inserted so each real file starts on a piece boundary. It holds nothing
 * anyone asked for, and it is the only file in no piece of its own — every piece it touches it
 * shares with a real neighbour, so leaving it out costs nothing.
 */
const PADDING_PATH = /(^|[/\\])\.(pad|_+padding_file)([/\\]|$)/i

export const isPaddingFile = (path: string): boolean => PADDING_PATH.test(path)

/**
 * archive.org's own housekeeping, which it adds to every item: the metadata dumps, the file
 * manifest, the reviews, the item torrent, and the thumbnails it derives from whatever was
 * uploaded.
 *
 * These are worth leaving out for a reason beyond being useless. archive.org rewrites them
 * whenever anything in the item changes — a file renamed, a new upload, a new derived format, a
 * review posted — so on a long download what the server holds stops matching what the torrent or
 * the listing described. The piece they sit in can then never be built, and a download that is
 * otherwise finished sits at 99% fetching the same few kilobytes for ever. Every client hits
 * this; it is not particular to us.
 *
 * Only what archive.org generates is matched. A file the uploader put there themselves — cover
 * art named after the item, say — is left alone: it is never rewritten, so it never causes this,
 * and nothing in its name separates it from a picture somebody wanted.
 */
const ARCHIVE_SIDECAR = new RegExp(
  '(^|[/\\\\])(' +
    '__ia_thumb\\.jpg' +
    '|[^/\\\\]*_(' +
    'meta\\.(sqlite|xml)' + // the metadata dumps
    '|files\\.xml' + // the file manifest, rewritten on every change
    '|reviews\\.xml' + // rewritten whenever anyone reviews the item
    '|archive\\.torrent' + // the item's own torrent, regenerated with the item
    '|itemimage\\.jpg' + // derived item image
    '|thumb\\.jpg' + // derived thumbnail, e.g. xbox360_thumb.jpg
    '))$',
  'i'
)

export const isArchiveSidecar = (path: string): boolean => ARCHIVE_SIDECAR.test(path)

/** What starts unticked: filler, and the host's own generated housekeeping. */
export const isJunkFile = (path: string): boolean => isPaddingFile(path) || isArchiveSidecar(path)

/** The indexes of a torrent's files that start unticked. */
export function junkFiles(files: readonly { path: string }[]): number[] {
  return files.flatMap((file, index) => (isJunkFile(file.path) ? [index] : []))
}

/**
 * The same judgement for a pasted link, which carries its file name in the URL's last segment.
 * A batch paste has no file list to untick — each link simply becomes a download — so the links
 * worth leaving out have to be dropped before they start. Anything that doesn't parse as a URL
 * is kept: better to try it and let it fail loudly than to drop it in silence.
 */
export function isJunkLink(link: string): boolean {
  try {
    const name = decodeURIComponent(new URL(link).pathname.split('/').pop() ?? '')
    return name !== '' && isJunkFile(name)
  } catch {
    return false
  }
}
