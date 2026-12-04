import { expect, test } from '@playwright/test'
import { accountedMs, record, recordWaiting, takeReport, timed } from '../src/main/mainThreadWork'

// P. Measuring what holds the one thread the download and the window share. The report has to
// name the worst work first and clear itself, so each heartbeat describes its own stretch of
// time rather than everything since the app started.

test.describe('what held the main thread', () => {
  test.beforeEach(() => {
    takeReport()
  })

  test('says nothing when nothing worth saying happened', () => {
    record('trivial', 5)
    expect(takeReport()).toBeNull()
  })

  test('names the worst work first', () => {
    record('ui diff', 120)
    record('checkpoint', 900)
    record('choose pieces', 300)
    const report = takeReport()
    expect(report).not.toBeNull()
    expect(report!.indexOf('checkpoint')).toBeLessThan(report!.indexOf('choose pieces'))
    expect(report!.indexOf('choose pieces')).toBeLessThan(report!.indexOf('ui diff'))
  })

  test('adds up repeats and keeps the worst single one', () => {
    for (const ms of [40, 40, 400]) record('ui diff', ms)
    expect(takeReport()).toContain('ui diff 0.5s in 3 (worst 400ms)')
  })

  test('clears itself, so a heartbeat covers only its own stretch', () => {
    record('checkpoint', 800)
    expect(takeReport()).toContain('checkpoint')
    expect(takeReport()).toBeNull()
  })

  test('accountedMs is what the labels add up to, before the report clears them', () => {
    record('a', 300)
    record('b', 700)
    expect(accountedMs()).toBe(1000)
    takeReport()
    expect(accountedMs()).toBe(0)
  })

  test('timed measures the work and hands its result back', () => {
    const answer = timed('counting', () => {
      let total = 0
      for (let i = 0; i < 2_000_000; i++) total += i
      return total
    })
    expect(answer).toBe(1999999000000)
    expect(accountedMs()).toBeGreaterThan(0)
  })

  test('waiting is reported but never counted as work that held the thread', () => {
    record('ui diff', 200)
    recordWaiting('disk read', 9000)
    // Nine seconds at a disk explains none of the thread's lateness: it was free throughout.
    expect(accountedMs()).toBe(200)
    const report = takeReport()
    expect(report).toContain('disk read 9.0s')
    expect(report).toContain('ui diff 0.2s')
    // Work that blocks comes first, whatever the waiting adds up to.
    expect(report!.indexOf('ui diff')).toBeLessThan(report!.indexOf('disk read'))
  })

  test('waiting clears with the rest, so each heartbeat stands alone', () => {
    recordWaiting('disk read', 500)
    expect(takeReport()).toContain('disk read')
    expect(takeReport()).toBeNull()
  })

  test('work that throws is still measured, so a failure cannot hide its cost', () => {
    expect(() =>
      timed('breaking', () => {
        throw new Error('no')
      })
    ).toThrow('no')
    record('breaking', 100)
    expect(takeReport()).toContain('breaking')
  })
})
