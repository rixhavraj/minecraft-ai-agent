import test from 'node:test'
import assert from 'node:assert/strict'
import { createTransitionNotifier } from '../src/integrations/transition_notifier.js'

test('deduplicates the same lifecycle transition inside the window', async () => {
  const delivered = []
  let clock = 1_000
  const notifier = createTransitionNotifier({ notify: async (text) => { delivered.push(text); return true }, now: () => clock, windowMs: 5_000 })
  assert.equal(await notifier.send('disconnect:1', 'offline'), true)
  clock += 1_000
  assert.equal(await notifier.send('disconnect:1', 'offline'), false)
  assert.deepEqual(delivered, ['offline'])
})

test('sends the same transition again after the window elapses', async () => {
  const delivered = []
  let clock = 0
  const notifier = createTransitionNotifier({ notify: async (text) => { delivered.push(text); return true }, now: () => clock, windowMs: 5_000 })
  await notifier.send('reconnect:1', 'reconnected')
  clock = 6_000
  assert.equal(await notifier.send('reconnect:1', 'reconnected'), true)
  assert.equal(delivered.length, 2)
})

test('different transition keys are independent', async () => {
  const delivered = []
  const notifier = createTransitionNotifier({ notify: async (text) => { delivered.push(text); return true } })
  await notifier.send('disconnect:1', 'offline')
  await notifier.send('reconnect:1', 'online')
  await notifier.send('disconnect:1', 'offline')
  assert.deepEqual(delivered, ['offline', 'online'])
})

test('window zero always sends (used for permanent failure notices)', async () => {
  const delivered = []
  const notifier = createTransitionNotifier({ notify: async (text) => { delivered.push(text); return true } })
  await notifier.send('exhausted', 'give up', 0)
  await notifier.send('exhausted', 'give up', 0)
  assert.equal(delivered.length, 2)
})

test('concurrent calls for one transition send once', async () => {
  let calls = 0
  const notifier = createTransitionNotifier({ notify: async () => { calls += 1; return true } })
  const results = await Promise.all([notifier.send('startup', 'started'), notifier.send('startup', 'started')])
  assert.equal(calls, 1)
  assert.deepEqual(results, [true, false])
})
