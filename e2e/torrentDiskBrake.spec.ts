import { expect, test } from '@playwright/test'
import { DISK_PATIENCE_MS, DISK_RECOVER_MS, DiskWatch } from '../src/main/download/concurrency'

// The reading a torrent now takes of its drive. Before this, a torrent took none at all: the
// brake existed but was wired only to plain downloads, so a torrent on a slow drive kept every
// connection it was allowed while unwritten pieces piled up in memory until the process died.
test.describe('a torrent reads whether its drive is keeping up', () => {
  test('most connections holding bytes the disk has not taken reads as behind', () => {
    const disk = new DiskWatch()
    disk.landed(1000)
    disk.sample(1000, 16, 14)
    expect(disk.reading).toBe('behind')
    expect(disk.lasted('behind', 1000 + DISK_PATIENCE_MS)).toBeGreaterThanOrEqual(DISK_PATIENCE_MS)
  })

  test('a drive taking what it is given reads as keeping up', () => {
    const disk = new DiskWatch()
    disk.landed(1000)
    disk.sample(1000, 16, 2)
    expect(disk.reading).toBe('keeping-up')
  })

  test('nothing writing blames nothing on the drive', () => {
    const disk = new DiskWatch()
    disk.sample(1000, 0, 0)
    expect(disk.reading).toBe('unknown')
  })

  test('a drive that has stopped altogether is waited out, not cut', () => {
    // Fewer connections cannot help a disk that has taken nothing for a long time.
    const disk = new DiskWatch()
    disk.landed(1000)
    disk.sample(60_000, 16, 16)
    expect(disk.reading).toBe('unknown')
  })

  test('catching up has to hold before the connections come back', () => {
    const disk = new DiskWatch()
    disk.landed(1000)
    disk.sample(1000, 16, 2)
    expect(disk.lasted('keeping-up', 1000 + DISK_RECOVER_MS - 1)).toBeLessThan(DISK_RECOVER_MS)
    expect(disk.lasted('keeping-up', 1000 + DISK_RECOVER_MS)).toBeGreaterThanOrEqual(
      DISK_RECOVER_MS
    )
  })
})
