import { BLOCK, expect, test } from './fixtures'

test('Pressing play starts a paused download even while the limit is already busy', async ({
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
  await plexo.api.pauseDownload(secondId)
  await expect.poll(async () => (await plexo.byId(secondId))?.status).toBe('paused')

  // Asked for by hand, so it starts now rather than waiting: the limit is what the queue
  // starts by itself, not a cap on what you ask for. The first one is not paused for it.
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
