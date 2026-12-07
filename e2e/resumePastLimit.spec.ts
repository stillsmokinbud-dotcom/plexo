import { BLOCK, expect, test } from './fixtures'

test('Pressing play starts a queued download without pausing it first', async ({
  plexo,
  serve
}) => {
  await plexo.api.updateSettings({ downloadsAtOnce: 1 })
  const [first, second] = await Promise.all([0, 1].map(() => serve({ size: 24 * BLOCK })))

  const firstRunning = first.hold(4 * BLOCK)
  const firstId = await plexo.start(first.url(), first.sha256, { fileName: 'first.bin' })
  await firstRunning

  // Added while the one place is taken, so it waits its turn.
  const secondId = await plexo.start(second.url(), second.sha256, { fileName: 'second.bin' })
  expect((await plexo.byId(secondId))?.status).toBe('queued')

  // Straight from queued: no pausing it first to make play appear. The limit is what the queue
  // starts by itself, not a cap on what you ask for, and the first one is not paused for it.
  const secondRunning = second.hold(4 * BLOCK)
  await plexo.api.resumeDownload(secondId)
  await secondRunning
  expect((await plexo.byId(secondId))?.status).toBe('downloading')
  expect((await plexo.byId(firstId))?.status).toBe('downloading')

  first.release()
  second.release()
  for (const id of [firstId, secondId])
    await expect.poll(async () => (await plexo.byId(id))?.status).toBe('completed')
})

test('Pressing play starts a paused download even while the limit is already busy', async ({
  plexo,
  serve
}) => {
  await plexo.api.updateSettings({ downloadsAtOnce: 1 })
  const [first, second] = await Promise.all([0, 1].map(() => serve({ size: 24 * BLOCK })))

  const firstRunning = first.hold(4 * BLOCK)
  const firstId = await plexo.start(first.url(), first.sha256, { fileName: 'first.bin' })
  await firstRunning

  const secondId = await plexo.start(second.url(), second.sha256, { fileName: 'second.bin' })
  expect((await plexo.byId(secondId))?.status).toBe('queued')
  await plexo.api.pauseDownload(secondId)
  await expect.poll(async () => (await plexo.byId(secondId))?.status).toBe('paused')

  const secondRunning = second.hold(4 * BLOCK)
  await plexo.api.resumeDownload(secondId)
  await secondRunning
  expect((await plexo.byId(secondId))?.status).toBe('downloading')
  expect((await plexo.byId(firstId))?.status).toBe('downloading')

  first.release()
  second.release()
  for (const id of [firstId, secondId])
    await expect.poll(async () => (await plexo.byId(id))?.status).toBe('completed')
})

test('The queue still feeds itself one at a time when nobody presses play', async ({
  plexo,
  serve
}) => {
  await plexo.api.updateSettings({ downloadsAtOnce: 1 })
  const [first, second] = await Promise.all([0, 1].map(() => serve({ size: 8 * BLOCK })))

  const firstRunning = first.hold(2 * BLOCK)
  const firstId = await plexo.start(first.url(), first.sha256, { fileName: 'first.bin' })
  await firstRunning
  const secondId = await plexo.start(second.url(), second.sha256, { fileName: 'second.bin' })
  expect((await plexo.byId(secondId))?.status).toBe('queued')

  // Left alone, the second one waits for the first to finish and then starts on its own. Held
  // part-way so that starting is something the test can see, rather than a race with finishing.
  const secondRunning = second.hold(2 * BLOCK)
  first.release()
  await expect.poll(async () => (await plexo.byId(firstId))?.status).toBe('completed')
  await secondRunning
  expect((await plexo.byId(secondId))?.status).toBe('downloading')

  second.release()
  await expect.poll(async () => (await plexo.byId(secondId))?.status).toBe('completed')
})
