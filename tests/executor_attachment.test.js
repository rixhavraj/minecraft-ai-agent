import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { AutonomousTaskExecutor } from '../src/tasks/task_executor.js'
import { skillExecutor } from '../src/skills/executor.js'
import { taskPlanner } from '../src/tasks/task_planner.js'

function spawnedBot() {
  const bot = new EventEmitter()
  bot.entity = { position: { x: 4, y: 64, z: -2 } }
  bot.inventory = { items: () => [] }
  bot.health = 20
  bot.food = 20
  return bot
}

test('queued tasks wait for verified spawn and execute only on the attached generation', async () => {
  const executor = new AutonomousTaskExecutor()
  const originalPlan = taskPlanner.plan
  const originalExecute = skillExecutor.execute
  const calls = []
  taskPlanner.plan = () => ({ tasks: [{ id: 'step-1', skillId: 'test_skill', args: {} }] })
  skillExecutor.execute = async (bot, skillId, args, options) => {
    calls.push({ bot, skillId, args, current: options.isCurrent() })
    return { success: true, result: { verified: true } }
  }

  try {
    const finished = new Promise((resolve) => executor.once('task:terminal', resolve))
    const task = await executor.submitCommand('run attachment test', 1, 'Owner')
    assert.equal(executor.activeTask, null)
    assert.equal(executor.queue[0].id, task.id)

    const bot = spawnedBot()
    assert.equal(executor.setBot(bot, 7), true)
    const result = await finished

    assert.equal(result.status, 'completed')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].bot, bot)
    assert.equal(calls[0].current, true)
    assert.equal(executor.connectionGeneration, 7)
  } finally {
    taskPlanner.plan = originalPlan
    skillExecutor.execute = originalExecute
    executor.detachBot()
  }
})

test('executor rejects pre-spawn and stale-generation bot references', () => {
  const executor = new AutonomousTaskExecutor()
  const unspawned = new EventEmitter()
  assert.equal(executor.setBot(unspawned, 2), false)
  assert.equal(executor.isExecutorReady(), false)

  const current = spawnedBot()
  assert.equal(executor.setBot(current, 4), true)
  assert.equal(executor.setBot(spawnedBot(), 4), false)
  assert.equal(executor.setBot(spawnedBot(), 3), false)
  assert.equal(executor.bot, current)
  assert.equal(executor.isExecutorReady(), true)
  executor.detachBot(current, 4)
  assert.equal(executor.bot, null)
})

test('a timed-out action is not replayed blindly and waits for owner input', async () => {
  const executor = new AutonomousTaskExecutor()
  const originalPlan = taskPlanner.plan
  const originalExecute = skillExecutor.execute
  let attempts = 0
  taskPlanner.plan = () => ({ tasks: [{ id: 'step-1', skillId: 'test_skill', args: {} }] })
  skillExecutor.execute = async (_bot, _skillId, _args, options) => {
    attempts += 1
    assert.equal(options.maxRetries, 0)
    return { success: false, error: 'Skill timed out', failureClass: 'TIMEOUT' }
  }

  try {
    const finished = new Promise((resolve) => executor.once('task:waiting', resolve))
    executor.setBot(spawnedBot(), 2)
    const task = await executor.submitCommand('long-running recovery test', 1, 'Owner')
    const result = await finished
    assert.equal(result.task.id, task.id)
    assert.equal(task.status, 'waiting_for_input')
    assert.equal(attempts, 1)
  } finally {
    taskPlanner.plan = originalPlan
    skillExecutor.execute = originalExecute
    executor.detachBot()
  }
})
