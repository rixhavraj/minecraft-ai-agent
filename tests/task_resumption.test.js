import test from 'node:test'
import assert from 'node:assert/strict'
import { AutonomousTaskExecutor, TASK_STATUS } from '../src/tasks/task_executor.js'
import { SurvivalController } from '../src/agents/survival.js'
import { memoryStore } from '../src/database/memory_store.js'
import { EventEmitter } from 'node:events'

function fakeTask(overrides = {}) {
  const instruction = overrides.instruction ?? 'collect 32 oak logs'
  const priority = overrides.priority ?? 1
  return {
    id: memoryStore.createTask(instruction, priority),
    instruction,
    priority,
    issuerName: 'Owner',
    status: TASK_STATUS.EXECUTING,
    plan: null,
    currentStepIndex: 2,
    results: [],
    errors: [],
    abortController: new AbortController(),
    ...overrides,
  }
}

function attachSpawnedBot(executor) {
  const bot = new EventEmitter()
  bot.entity = { position: { x: 0, y: 64, z: 0 } }
  bot.inventory = { items: () => [] }
  executor.processNext = () => {}
  executor.setBot(bot, 1)
  return bot
}

test('survival episodes cannot create duplicate escape tasks', async () => {
  const executor = new AutonomousTaskExecutor()
  const first = await executor.submitSurvivalTask('escape danger', 100, { idempotencyKey: 'survival:escape:ep1', cooldownMs: 30_000 })
  const second = await executor.submitSurvivalTask('escape danger', 100, { idempotencyKey: 'survival:escape:ep1', cooldownMs: 30_000 })
  assert.equal(second.id, first.id)
  assert.equal(executor.queue.length, 1)
  assert.equal(executor.mode, 'SURVIVAL')
  executor.emergencyStop()
})

test('a new threat episode may dispatch a new escape objective', async () => {
  const executor = new AutonomousTaskExecutor()
  const first = await executor.submitSurvivalTask('escape danger', 100, { idempotencyKey: 'survival:escape:ep1' })
  executor.queue = []
  const second = await executor.submitSurvivalTask('escape danger', 100, { idempotencyKey: 'survival:escape:ep2' })
  assert.notEqual(second.id, first.id)
  executor.emergencyStop()
})

test('pausing keeps the objective and its checkpoint instead of cancelling', () => {
  const executor = new AutonomousTaskExecutor()
  const task = fakeTask()
  executor.activeTask = task

  executor.pauseActiveTask('INTERRUPTED_BY_OWNER: build a house')
  assert.equal(task.status, TASK_STATUS.PAUSED)
  assert.equal(executor.pausedObjectives.length, 1)
  assert.equal(executor.pausedObjectives[0].task.id, task.id)
  assert.equal(task.currentStepIndex, 2)
  assert.equal(executor.mode, 'USER_COMMAND')
  executor.activeTask = null
})

test('resuming restores the objective at its checkpoint step', () => {
  const executor = new AutonomousTaskExecutor()
  attachSpawnedBot(executor)
  const task = fakeTask()
  executor.activeTask = task
  executor.pauseActiveTask('SURVIVAL_INTERRUPT')
  executor.activeTask = null

  const resumed = executor.resumePausedObjective({ reason: 'TEST' })
  assert.equal(resumed.id, task.id)
  assert.equal(resumed.status, TASK_STATUS.RECEIVED)
  assert.equal(resumed.resumeFromStep, 2)
  assert.equal(executor.pausedObjectives.length, 0)
  assert.equal(executor.queue.length, 1)
  executor.emergencyStop()
})

test('an owner command pauses (does not cancel) the previous owner objective', async () => {
  const executor = new AutonomousTaskExecutor()
  const previous = fakeTask({ instruction: 'mine 16 iron' })
  executor.activeTask = previous

  const next = await executor.submitCommand('build a small house', 1, 'Owner')
  assert.notEqual(next.id, previous.id)
  assert.equal(previous.status, TASK_STATUS.PAUSED)
  assert.equal(executor.pausedObjectives[0].task.id, previous.id)
  executor.emergencyStop()
})

test('WAITING_FOR_INPUT accepts owner guidance and resumes the task', () => {
  const executor = new AutonomousTaskExecutor()
  const task = fakeTask({
    status: TASK_STATUS.WAITING_FOR_INPUT,
    instruction: 'mine 16 iron',
    currentStepIndex: 1,
    pausedAt: Date.now(),
  })
  executor.rememberPaused(task, 'WAITING_FOR_INPUT: need a stone pickaxe')
  assert.equal(executor.getWaitingTask().id, task.id)

  const resumed = executor.respondToInput('use the wooden pickaxe in the chest', task.id)
  assert.equal(resumed.id, task.id)
  assert.match(resumed.instruction, /owner guidance: use the wooden pickaxe/)
  assert.equal(resumed.resumeFromStep, 0)
  assert.equal(executor.queue.length, 1)
  executor.emergencyStop()
})

test('auto-resume is gated by the safety callback', () => {
  const executor = new AutonomousTaskExecutor()
  attachSpawnedBot(executor)
  const task = fakeTask({ pausedAt: Date.now() - 10_000 })
  executor.rememberPaused(task, 'SURVIVAL_INTERRUPT')

  executor.canResumeObjective = () => false
  assert.equal(executor._maybeAutoResume(), false)
  assert.equal(executor.pausedObjectives.length, 1)

  executor.canResumeObjective = () => true
  assert.equal(executor._maybeAutoResume(), true)
  assert.equal(executor.pausedObjectives.length, 0)
  assert.equal(executor.queue.length, 1)
  executor.emergencyStop()
})

test('survival interrupts pause work when the executor supports it', async () => {
  const calls = []
  const bot = {
    username: 'TestBot',
    health: 4,
    food: 20,
    entity: { position: { x: 0, y: 64, z: 0 } },
    entities: {},
    time: { timeOfDay: 1000 },
    inventory: { items: () => [] },
    pathfinder: { goals: [], setGoal(goal) { this.goals.push(goal) } },
  }
  const controller = new SurvivalController(bot, {
    taskExecutor: {
      pauseActiveTask: (reason) => calls.push(['pause', reason]),
      cancelCurrent: () => calls.push(['cancel']),
      submitSurvivalTask: async () => ({ id: 'escape' }),
    },
    now: () => 20_000,
  })
  await controller.tick()
  assert.deepEqual(calls.map(([kind]) => kind), ['pause'])
})
