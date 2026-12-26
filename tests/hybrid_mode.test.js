import test from 'node:test'
import assert from 'node:assert/strict'
import { HybridModeController, HYBRID_MODES } from '../src/agents/hybrid_mode_controller.js'
import { NPCBehaviourController } from '../src/agents/npc_behaviour_controller.js'

function executor(overrides = {}) {
  return {
    activeTask: null,
    queue: [],
    pausedObjectives: [],
    isPaused: false,
    isEmergencyStopped: false,
    ...overrides,
  }
}

test('mode is NPC when no objective owns the executor', () => {
  const controller = new HybridModeController({ taskExecutor: executor() })
  assert.equal(controller.mode, HYBRID_MODES.NPC)
  assert.equal(controller.canRunNpc(), true)
})

test('mode is USER_COMMAND while a user objective is active, queued, or paused', () => {
  const active = new HybridModeController({
    taskExecutor: executor({ activeTask: { id: 't1', issuerName: 'Owner' } }),
  })
  assert.equal(active.mode, HYBRID_MODES.USER_COMMAND)
  assert.equal(active.canRunNpc(), false)

  const queued = new HybridModeController({
    taskExecutor: executor({ queue: [{ id: 't2', issuerName: 'Owner' }] }),
  })
  assert.equal(queued.mode, HYBRID_MODES.USER_COMMAND)

  const paused = new HybridModeController({
    taskExecutor: executor({ pausedObjectives: [{ task: { id: 't3', issuerName: 'Owner' } }] }),
  })
  assert.equal(paused.mode, HYBRID_MODES.USER_COMMAND)
  assert.equal(paused.canRunNpc(), false)
})

test('survival objectives and emergency stop outrank user work', () => {
  const survival = new HybridModeController({
    taskExecutor: executor({ activeTask: { id: 's1', issuerName: 'Survival' } }),
  })
  assert.equal(survival.mode, HYBRID_MODES.SURVIVAL)

  const stopped = new HybridModeController({
    taskExecutor: executor({ isEmergencyStopped: true }),
  })
  assert.equal(stopped.mode, HYBRID_MODES.STOPPED)
  assert.equal(stopped.canAcceptUserCommand(), false)
})

test('NPC brain does not submit work while the mode is USER_COMMAND', async () => {
  const submissions = []
  const fakeExecutor = {
    activeTask: null,
    queue: [],
    pausedObjectives: [{ task: { id: 'paused', issuerName: 'Owner' } }],
    isPaused: false,
    isEmergencyStopped: false,
    submitCommand: async (...args) => {
      submissions.push(args)
      return { id: 'x' }
    },
  }
  const controller = new NPCBehaviourController(
    { health: 20, food: 20, time: { timeOfDay: 1000 }, entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [] } },
    fakeExecutor,
    { profession: 'farmer' },
  )
  controller.setModeController(new HybridModeController({ taskExecutor: fakeExecutor }))
  await controller.tick()
  assert.equal(submissions.length, 0)
})

test('NPC brain remains active in NPC mode', async () => {
  const submissions = []
  const fakeExecutor = {
    activeTask: null,
    queue: [],
    pausedObjectives: [],
    isPaused: false,
    isEmergencyStopped: false,
    submitCommand: async (...args) => {
      submissions.push(args)
      return { id: 'y' }
    },
  }
  const controller = new NPCBehaviourController(
    { health: 20, food: 20, time: { timeOfDay: 1000 }, entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [{ name: 'oak_log', count: 4 }] } },
    fakeExecutor,
    { profession: 'farmer' },
  )
  controller.setModeController(new HybridModeController({ taskExecutor: fakeExecutor }))
  await controller.tick()
  assert.equal(submissions.length, 1)
})
