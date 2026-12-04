import { expect, test } from '@playwright/test'

// P. A window keeps its place while the monitors around it change. Unplug one, let one sleep, or
// redraw the arrangement, and the place it kept can be on no display at all — at which point
// showing it does everything it claims and the window is nowhere to be seen. These are the sums
// that decide whether it needs moving back, lifted out of ensureOnScreen so they can be checked
// without a running Electron.

const MIN_VISIBLE_PX = 80

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** Whether enough of `bounds` falls on one of `areas` to see it and take hold of it. */
function seenOn(bounds: Rect, areas: Rect[]): boolean {
  return areas.some((area) => {
    const across =
      Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x)
    const down =
      Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y)
    return across >= MIN_VISIBLE_PX && down >= MIN_VISIBLE_PX
  })
}

/** Where a window that cannot be seen is put: whole and centred on the main display. */
function centred(bounds: Rect, primary: Rect): Rect {
  const width = Math.min(bounds.width, primary.width)
  const height = Math.min(bounds.height, primary.height)
  return {
    width,
    height,
    x: primary.x + Math.round((primary.width - width) / 2),
    y: primary.y + Math.round((primary.height - height) / 2)
  }
}

const main: Rect = { x: 0, y: 0, width: 3440, height: 1400 }
const second: Rect = { x: 3440, y: 0, width: 2560, height: 1440 }
const window = (x: number, y: number): Rect => ({ x, y, width: 760, height: 640 })

test.describe('deciding whether a window can be seen', () => {
  test('leaves a window alone while it is on a display', () => {
    expect(seenOn(window(300, 200), [main, second])).toBe(true)
    expect(seenOn(window(3600, 300), [main, second])).toBe(true)
  })

  test('moves one left behind on a monitor that is gone', () => {
    // On the second display, which is then unplugged: its place is now on nothing.
    const stranded = window(3600, 300)
    expect(seenOn(stranded, [main, second])).toBe(true)
    expect(seenOn(stranded, [main])).toBe(false)
  })

  test('moves one at coordinates no display covers', () => {
    expect(seenOn(window(-4000, 200), [main, second])).toBe(false)
    expect(seenOn(window(300, 5000), [main, second])).toBe(false)
    expect(seenOn(window(9000, 9000), [main, second])).toBe(false)
  })

  test('a sliver on screen is not enough to take hold of', () => {
    // 20px of title bar showing: visible, but not usefully.
    expect(seenOn(window(main.width - 20, 300), [main])).toBe(false)
    // 80px is the least that counts, so just over it does.
    expect(seenOn(window(main.width - 81, 300), [main])).toBe(true)
  })

  test('counts both directions, not either', () => {
    // Well within horizontally, but only 10px down from the bottom edge.
    expect(seenOn(window(300, main.height - 10), [main])).toBe(false)
  })

  test('puts a stranded window whole and centred on the main display', () => {
    expect(centred(window(9000, 9000), main)).toEqual({
      x: 1340,
      y: 380,
      width: 760,
      height: 640
    })
  })

  test('shrinks one too big for the display it is moved to', () => {
    const huge = { x: 9000, y: 9000, width: 5000, height: 3000 }
    const put = centred(huge, main)
    expect(put.width).toBe(main.width)
    expect(put.height).toBe(main.height)
    expect(put.x).toBe(0)
    expect(put.y).toBe(0)
  })

  test('respects a display that does not start at the origin', () => {
    const offset: Rect = { x: -1920, y: -200, width: 1920, height: 1080 }
    const put = centred(window(9000, 9000), offset)
    expect(put.x).toBe(-1920 + Math.round((1920 - 760) / 2))
    expect(put.y).toBe(-200 + Math.round((1080 - 640) / 2))
    expect(seenOn(put, [offset])).toBe(true)
  })

  test('what it moves is always somewhere it can be seen', () => {
    for (const stranded of [window(-9000, -9000), window(9000, 300), window(300, 9000)]) {
      expect(seenOn(centred(stranded, main), [main])).toBe(true)
    }
  })
})
