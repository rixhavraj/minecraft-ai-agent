import test from 'node:test'
import assert from 'node:assert/strict'
import { ShutdownCoordinator } from '../src/infrastructure/shutdown_manager.js'

test('runs cleanup handlers once, in order, and isolates failures', async () => {
  const calls = []
  const coordinator = new ShutdownCoordinator({ timeoutMs: 200 })
  coordinator
    .register('stop-tasks', async () => { calls.push('stop-tasks') })
    .register('disconnect', async () => { calls.push('disconnect'); throw new Error('socket already gone') })
    .register('release-lock', async () => { calls.push('release-lock') })

  const [first, second] = await Promise.all([
    coordinator.shutdown('SIGINT', 0),
    coordinator.shutdown('SIGINT', 0),
  ])

  assert.equal(first, second)
  assert.deepEqual(calls, ['stop-tasks', 'disconnect', 'release-lock'])
  assert.equal(first.outcomes.find((outcome) => outcome.name === 'disconnect').ok, false)
  assert.equal(first.outcomes.find((outcome) => outcome.name === 'release-lock').ok, true)
  assert.equal(coordinator.isShuttingDown, true)
})

test('reports a handler timeout without skipping later cleanup', async () => {
  const calls = []
  const coordinator = new ShutdownCoordinator({ timeoutMs: 20 })
  coordinator
    .register('hangs', () => new Promise(() => {}))
    .register('finishes', async () => { calls.push('finishes') })

  const result = await coordinator.shutdown('test', 1)
  assert.equal(result.exitCode, 1)
  assert.equal(calls.includes('finishes'), true)
  assert.equal(result.outcomes[0].ok, false)
  assert.match(result.outcomes[0].error, /timed out/)
})
