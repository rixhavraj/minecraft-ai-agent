import test from 'node:test'
import assert from 'node:assert/strict'
import { DecisionController, THREAT_LEVELS } from '../src/intelligence/parallel/decisionController.js'
import { IntelligenceEventBus } from '../src/intelligence/parallel/eventBus.js'

function harness(overrides = {}) {
  let clock = 1_000
  const calls = []
  const executor = {
    activeTask: null,
    pausedObjectives: [],
    pauseActiveTask: (reason) => { calls.push(['pause', reason]); executor.activeTask = null },
    submitSurvivalTask: (instruction, priority, metadata) => {
      calls.push(['escape', instruction, priority, metadata.idempotencyKey])
      return { id: 'escape-task' }
    },
    _maybeAutoResume: () => calls.push(['resume']),
    ...overrides,
  }
  const controller = new DecisionController({
    taskExecutor: executor,
    eventBus: new IntelligenceEventBus(),
    now: () => clock,
  })
  return { controller, executor, calls, advance: (ms) => { clock += ms }, clock: () => clock }
}

test('does not interrupt work for a hostile that is merely nearby', () => {
  const { controller, calls } = harness()
  const result = controller.observe({ health: 20, hunger: 20, nearbyHostiles: [{ name: 'zombie', distance: 12 }] })
  assert.equal(result.level, THREAT_LEVELS.LOW)
  assert.equal(calls.length, 0)
})

test('high threat dispatches once per episode even after the cooldown', () => {
  const { controller, calls, advance } = harness()
  const executor = controller.taskExecutor
  executor.activeTask = { id: 'user-task', issuerName: 'Owner' }

  const result = controller.observe({ health: 20, hunger: 20, nearbyHostiles: [{ name: 'phantom', distance: 5 }] })
  assert.equal(result.level, THREAT_LEVELS.HIGH)
  assert.deepEqual(calls[0], ['pause', 'SURVIVAL_HIGH'])
  assert.equal(calls[1][0], 'escape')
  assert.match(calls[1][3], /^survival:escape:threat:phantom$/)

  advance(20_000)
  controller.observe({ health: 20, hunger: 20, nearbyHostiles: [{ name: 'phantom', distance: 4 }] })
  assert.equal(calls.filter(([kind]) => kind === 'escape').length, 1)

  advance(6_000)
  controller.observe({ health: 20, hunger: 20, nearbyHostiles: [] })
  advance(1_000)
  controller.observe({ health: 20, hunger: 20, nearbyHostiles: [{ name: 'phantom', distance: 5 }] })
  assert.equal(calls.filter(([kind]) => kind === 'escape').length, 2)
})

test('hysteresis keeps HIGH until the threat stays far for three observations', () => {
  let clock = 0
  const controller = new DecisionController({ taskExecutor: null, now: () => clock })
  const at = (distance) => controller.observe({ health: 20, nearbyHostiles: [{ name: 'zombie', distance }] }).level

  assert.equal(at(5), THREAT_LEVELS.HIGH)
  clock += 1_000
  assert.equal(at(9), THREAT_LEVELS.HIGH)
  clock += 1_000
  assert.equal(at(9), THREAT_LEVELS.HIGH)
  clock += 1_000
  assert.equal(at(9), THREAT_LEVELS.MODERATE)
})

test('critical health outranks a distant threat', () => {
  const { controller } = harness()
  const result = controller.observe({ health: 5, nearbyHostiles: [{ name: 'zombie', distance: 30 }] })
  assert.equal(result.level, THREAT_LEVELS.CRITICAL)
  assert.equal(controller.safeToResume(), false)
})

test('paused objective resumes only after the threat band clears and settles', () => {
  let clock = 0
  const calls = []
  const executor = {
    activeTask: null,
    pausedObjectives: [{ task: { id: 'paused', issuerName: 'Owner' } }],
    pauseActiveTask: () => {},
    submitSurvivalTask: () => ({ id: 'escape' }),
    _maybeAutoResume: () => calls.push('resume'),
  }
  const controller = new DecisionController({ taskExecutor: executor, now: () => clock, resumeObservationMs: 2_000 })

  controller.observe({ health: 20, nearbyHostiles: [{ name: 'zombie', distance: 5 }] })
  assert.equal(calls.includes('resume'), false)

  for (let i = 0; i < 3; i += 1) { clock += 1_000; controller.observe({ health: 20, nearbyHostiles: [{ name: 'zombie', distance: 20 }] }) }
  assert.equal(controller.level, THREAT_LEVELS.LOW)
  assert.equal(calls.includes('resume'), false)

  clock += 2_100
  controller.observe({ health: 20, nearbyHostiles: [] })
  assert.equal(calls.includes('resume'), true)
})

test('event bus rejects stale versions and coalesces duplicate observations', () => {
  const bus = new IntelligenceEventBus({ dedupeWindowMs: 0 })
  const fresh = bus.publish('THREAT_DETECTED', { worldStateVersion: 2, payload: { name: 'zombie' } })
  const stale = bus.publish('THREAT_DETECTED', { worldStateVersion: 1, payload: { name: 'zombie' } })
  assert.ok(fresh)
  assert.equal(stale, null)
  assert.equal(bus.staleEvents, 1)

  const deduped = new IntelligenceEventBus()
  const first = deduped.publish('HUNGER_LOW', { payload: { food: 6 } })
  const second = deduped.publish('HUNGER_LOW', { payload: { food: 6 } })
  assert.equal(first.eventId, second.eventId)
  assert.equal(deduped.coalescedEvents, 1)
})
