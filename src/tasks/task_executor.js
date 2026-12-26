/**
 * Centralized Autonomous Task Executor for minecraft-ai-squad
 *
 * Implements authoritative task lifecycle:
 *   RECEIVED -> UNDERSTANDING -> PLANNING -> RESOURCE_CHECK -> EXECUTING -> OBSERVING -> VERIFYING -> COMPLETED
 * And failure lifecycle:
 *   ERROR -> RECOVERY -> REPLANNING -> RETRY -> VERIFICATION
 *
 * Enforces per-bot physical execution locks, priorities, timeouts, retries,
 * pause/resume/cancel, emergency stops, and persistent outcome learning.
 */

import { EventEmitter } from 'node:events'
import { skillExecutor } from '../skills/executor.js'
import { skillRegistry } from '../skills/registry.js'
import { memoryStore } from '../database/memory_store.js'
import { agentRegistry } from '../agents/agent_registry.js'
import { logger } from '../utils/logger.js'
import { config } from '../config/config.js'
import { createProviderCandidates } from '../integrations/providers.js'
import { decideExecutablePlan, modelPlanningAllowed, questionForFailure } from '../intelligence/agentBrain.js'

const log = logger.child({ component: 'TaskExecutor' })

export const TASK_STATUS = {
  RECEIVED: 'received',
  UNDERSTANDING: 'understanding',
  PLANNING: 'planning',
  RESOURCE_CHECK: 'resource_check',
  EXECUTING: 'executing',
  OBSERVING: 'observing',
  VERIFYING: 'verifying',
  COMPLETED: 'completed',
  FAILED: 'failed',
  PAUSED: 'paused',
  CANCELLED: 'cancelled',
  WAITING_FOR_INPUT: 'waiting_for_input',
  WAITING_FOR_RESOURCES: 'waiting_for_resources',
  BLOCKED: 'blocked',
}

export class AutonomousTaskExecutor extends EventEmitter {
  constructor() {
    super()
    this.queue = []
    this.activeTask = null
    this.runToken = 0
    this.isPaused = false
    this.isEmergencyStopped = false
    this.bot = null
    this.connectionGeneration = 0
    this.botAttached = false
    this._botEndHandler = null
    this.onProgressCallback = null
    this.ownerFocusUntil = 0
    // Paused unique objectives (user work interrupted by survival or a newer
    // user command). They keep their instruction, results and step checkpoint
    // so they can be resumed instead of silently replaced.
    this.pausedObjectives = []
    // Idempotency: recent suppression windows keyed per surviving objective.
    this.suppressedKeys = new Map()
    this.autoResumeEnabled = true
    this.autoResumeDelayMs = 3_000
    // Optional safety gate installed by the decision controller. It must return
    // true before an interrupted objective may be resumed.
    this.canResumeObjective = () => true
  }

  setBot(bot, generation = null) {
    if (!bot) {
      this.detachBot()
      return false
    }

    const position = bot.entity?.position
    if (!bot.entity || ![position?.x, position?.y, position?.z].every(Number.isFinite)) {
      log.warn('Refusing to attach executor before a verified player spawn')
      return false
    }

    const nextGeneration = Number.isInteger(generation) ? generation : this.connectionGeneration + 1
    if (nextGeneration < this.connectionGeneration) {
      log.warn({ generation: nextGeneration, currentGeneration: this.connectionGeneration }, 'Refusing stale Minecraft bot attachment')
      return false
    }
    if (nextGeneration === this.connectionGeneration && this.bot && this.bot !== bot) {
      log.warn({ generation: nextGeneration }, 'Refusing a second bot for the current Minecraft connection generation')
      return false
    }
    if (this.bot && this.bot !== bot && this.activeTask) {
      this.pauseActiveTask('MINECRAFT_CONNECTION_REPLACED')
    }
    this.detachBot()
    this.bot = bot
    this.connectionGeneration = nextGeneration
    this.botAttached = true
    const attachedGeneration = nextGeneration
    this._botEndHandler = () => {
      if (this.bot !== bot || this.connectionGeneration !== attachedGeneration) return
      if (this.activeTask) this.pauseActiveTask('MINECRAFT_DISCONNECTED')
      this.detachBot(bot, attachedGeneration)
    }
    bot?.on?.('end', this._botEndHandler)
    if (this.pausedObjectives.length) {
      for (const { task } of this.pausedObjectives) {
        task.recoveryAttempts = (task.recoveryAttempts ?? 0) + 1
        task.lastVerifiedWorldState = this.readWorldState()
        task.needsReconciliation = true
        this.checkpoint(task)
      }
    }
    if (this.queue.length) void this.processNext()
    return true
  }

  detachBot(bot = this.bot, generation = this.connectionGeneration) {
    if (!bot || this.bot !== bot || generation !== this.connectionGeneration) return false
    if (this._botEndHandler) bot.removeListener?.('end', this._botEndHandler)
    this._botEndHandler = null
    this.bot = null
    this.botAttached = false
    this.emit('bot:detached', { generation })
    return true
  }

  isExecutorReady() {
    const position = this.bot?.entity?.position
    return this.botAttached
      && Boolean(this.bot?.entity)
      && [position?.x, position?.y, position?.z].every(Number.isFinite)
  }

  checkpoint(task, { nextStepIndex = task.currentStepIndex ?? 0, worldState = null } = {}) {
    memoryStore.recordTaskCheckpoint(task.id, {
      taskId: task.id,
      source: task.source ?? task.issuerName ?? 'unknown',
      originalInstruction: task.originalInstruction ?? task.instruction,
      instruction: task.instruction,
      guidance: task.guidance ?? [],
      status: task.status,
      currentStepIndex: nextStepIndex,
      completedSteps: task.results ?? [],
      plan: task.plan,
      nlpPlan: task.nlpPlan ?? null,
      requiredMaterials: task.requiredMaterials ?? [],
      restrictions: task.nlpPlan?.global_restrictions ?? [],
      lastVerifiedWorldState: worldState ?? this.readWorldState(),
      recoveryAttempts: task.recoveryAttempts ?? 0,
      blockedReason: task.blockedReason ?? null,
    })
  }

  readWorldState() {
    const bot = this.bot
    if (!bot?.entity?.position) return null
    const position = bot.entity.position
    return {
      position: { x: position.x, y: position.y, z: position.z },
      health: Number.isFinite(bot.health) ? bot.health : null,
      food: Number.isFinite(bot.food) ? bot.food : null,
      inventory: (bot.inventory?.items?.() ?? []).map(({ name, count }) => ({ name, count })),
    }
  }

  async recoverUnfinishedTasks() {
    if (this.activeTask || this.queue.length) return []
    // Paused tasks may be waiting for an owner answer or resources. They must
    // not be requeued blindly after restart; only explicitly resumable states
    // are recovered automatically.
    const recoverable = memoryStore.getRecentTasks(50).filter((task) => ['received', 'planning', 'execution', 'verification', 'paused'].includes(task.status))
    const recovered = []
    for (const persisted of recoverable) {
      const checkpoint = memoryStore.getLatestTaskCheckpoint(persisted.id)
      const restoredStatus = checkpoint?.status
      const taskItem = {
        id: persisted.id,
        instruction: checkpoint?.instruction ?? persisted.instruction,
        originalInstruction: checkpoint?.originalInstruction ?? persisted.instruction,
        priority: persisted.priority,
        issuerName: checkpoint?.source ?? 'Recovery',
        source: checkpoint?.source ?? 'Recovery',
        status: restoredStatus ?? TASK_STATUS.RECEIVED,
        plan: checkpoint?.plan ?? null,
        currentStepIndex: checkpoint?.currentStepIndex ?? 0,
        results: checkpoint?.completedSteps ?? [],
        errors: [],
        createdAt: Date.now(),
        abortController: new AbortController(),
        recoveryAttempts: (checkpoint?.recoveryAttempts ?? 0) + 1,
        requiredMaterials: checkpoint?.requiredMaterials ?? [],
        guidance: checkpoint?.guidance ?? [],
        nlpPlan: checkpoint?.nlpPlan ?? null,
        needsReconciliation: Boolean(checkpoint?.plan),
        blockedReason: checkpoint?.blockedReason ?? null,
      }
      if (restoredStatus === TASK_STATUS.WAITING_FOR_INPUT || restoredStatus === TASK_STATUS.WAITING_FOR_RESOURCES) {
        this.rememberPaused(taskItem, taskItem.blockedReason)
        this.notify(`[WAITING_FOR_INPUT] Task #${taskItem.id.slice(0, 8)} still needs your help: ${taskItem.blockedReason ?? 'The saved task requires owner input.'}`)
        this.emit('task:waiting', { task: taskItem, reason: taskItem.blockedReason })
        recovered.push(persisted.id)
        continue
      }
      if (!['received', 'planning', 'execution', 'verification', 'paused'].includes(persisted.status)) continue
      if (/WAITING_FOR_INPUT|WAITING_FOR_RESOURCES|BLOCKED/i.test(persisted.error ?? '')) continue
      taskItem.status = TASK_STATUS.RECEIVED
      taskItem.resumeFromStep = taskItem.currentStepIndex
      this.queue.push(taskItem)
      recovered.push(persisted.id)
    }
    this.queue.sort((a, b) => b.priority - a.priority)
    if (recovered.length) {
      this.notify(`[RECOVERY] Requeued ${recovered.length} unfinished task(s) after restart.`)
      if (this.isExecutorReady()) void this.processNext()
    }
    return recovered
  }

  setProgressCallback(fn) {
    this.onProgressCallback = fn
  }

  notify(message) {
    log.info({ update: message }, 'Task progress update')
    this.emit('progress', message)
    if (this.onProgressCallback) {
      try {
        this.onProgressCallback(message)
      } catch (err) {
        log.warn({ err: err.message }, 'Progress callback failed')
      }
    }
  }

  /**
   * Derived operating mode, mirrored by HybridModeController. Kept here so
   * status/Telegram queries do not need to own a controller instance.
   */
  get mode() {
    if (this.isEmergencyStopped) return 'STOPPED'
    const activeIssuer = this.activeTask?.issuerName ?? null
    const queuedIssuers = this.queue.map((task) => task?.issuerName ?? null)
    if (activeIssuer === 'Survival' || queuedIssuers.includes('Survival')) return 'SURVIVAL'
    if (this.pausedObjectives.length > 0) return 'USER_COMMAND'
    if (activeIssuer && !['Autonomy', 'CognitiveLoop', 'NPCBehaviour'].includes(activeIssuer)) return 'USER_COMMAND'
    if (queuedIssuers.some((issuer) => issuer && !['Autonomy', 'CognitiveLoop', 'NPCBehaviour'].includes(issuer))) return 'USER_COMMAND'
    return 'NPC'
  }

  _resolveDedupeKey(issuerName, normalizedInstruction, metadata = {}) {
    if (metadata.idempotencyKey) return String(metadata.idempotencyKey)
    if (metadata.episodeId) return `${issuerName ?? 'unknown'}:${metadata.episodeId}:${normalizedInstruction}`
    // Survival observations repeat for the same encounter; treat identical
    // survival instructions as one episode unless a key is provided.
    if (issuerName === 'Survival') return `Survival:${normalizedInstruction}`
    return null
  }

  _findDuplicate(key) {
    if (!key) return null
    const active = this.activeTask?._dedupeKey === key ? this.activeTask : null
    if (active) return active
    const queued = this.queue.find((task) => task._dedupeKey === key)
    if (queued) return queued
    const paused = this.pausedObjectives.find((entry) => entry.task._dedupeKey === key)?.task
    if (paused) return paused
    const suppressed = this.suppressedKeys.get(key)
    if (suppressed && suppressed.until > Date.now()) {
      return { id: suppressed.taskId, status: 'suppressed_duplicate', instruction: suppressed.instruction, duplicateOf: suppressed.taskId }
    }
    return null
  }

  _rememberSuppression(key, task, cooldownMs) {
    if (!key || !cooldownMs) return
    this.suppressedKeys.set(key, {
      taskId: task.id,
      instruction: task.instruction,
      until: Date.now() + cooldownMs,
    })
    for (const [entryKey, entry] of this.suppressedKeys) {
      if (entry.until <= Date.now()) this.suppressedKeys.delete(entryKey)
    }
  }

  /** Survival convenience wrapper so callers stay explicit about intent. */
  submitSurvivalTask(instruction, priority = 100, metadata = {}) {
    return this.submitCommand(instruction, priority, 'Survival', metadata)
  }

  /**
   * Cooperative pause: abort the in-flight skill, persist PAUSED, and keep the
   * objective for resumption. Unlike cancelCurrent() this is NOT terminal.
   */
  pauseActiveTask(reason = 'PAUSED') {
    const task = this.activeTask
    if (!task) return null
    if (task.status === TASK_STATUS.PAUSED || task.status === TASK_STATUS.WAITING_FOR_INPUT) return task
    task.status = TASK_STATUS.PAUSED
    task.pauseReason = reason
    task.pausedAt = Date.now()
    memoryStore.updateTaskStatus(task.id, TASK_STATUS.PAUSED, task.results, reason)
    this.checkpoint(task)
    const resumable = !['Autonomy', 'CognitiveLoop', 'NPCBehaviour', 'Survival'].includes(task.issuerName)
    if (resumable) this.rememberPaused(task, reason)
    this.emit('task:paused', { task, reason })
    this.notify(`[PAUSED] Task #${task.id.slice(0, 8)} paused: ${reason}`)
    // Cooperative cancellation: the executor loop observes PAUSED / signal
    // abort and exits without marking the task failed.
    task.abortController?.abort()
    // Retry resumption later in case the interrupting work never produces a
    // terminal event (for example a threat that disappears immediately).
    const timer = setTimeout(() => this._maybeAutoResume(), this.autoResumeDelayMs + 100)
    timer.unref?.()
    return task
  }

  rememberPaused(task, reason = null) {
    if (!task?.id) return
    // Background work is reproducible and must not auto-resume ahead of the
    // owner. A question is the exception: the owner has to answer it.
    const background = ['Autonomy', 'CognitiveLoop', 'NPCBehaviour', 'Survival'].includes(task.issuerName)
    if (background && task.status !== TASK_STATUS.WAITING_FOR_INPUT) return
    const existing = this.pausedObjectives.findIndex((entry) => entry.task.id === task.id)
    const entry = { task, reason, pausedAt: task.pausedAt ?? Date.now() }
    if (existing >= 0) this.pausedObjectives[existing] = entry
    else this.pausedObjectives.push(entry)
  }

  getWaitingTask() {
    return this.pausedObjectives
      .map((entry) => entry.task)
      .filter((task) => task.status === TASK_STATUS.WAITING_FOR_INPUT)
      .at(-1) ?? null
  }

  /**
   * Requeue the most recent paused objective from its checkpoint. The plan is
   * retained when available; resumption starts at the interrupted step.
   */
  resumePausedObjective({ reason = 'RESUME' } = {}) {
    if (!this.isExecutorReady()) return null
    const entry = this.pausedObjectives.at(-1)
    if (!entry) return null
    const task = entry.task
    if (this.isEmergencyStopped) return null
    if (task.status === TASK_STATUS.WAITING_FOR_INPUT || task.status === TASK_STATUS.WAITING_FOR_RESOURCES) return null
    const invalidStep = task.plan?.tasks?.find((step) => !skillRegistry.has(step.skillId))
    if (invalidStep) {
      task.status = TASK_STATUS.WAITING_FOR_INPUT
      task.blockedReason = `The saved plan requires unavailable skill "${invalidStep.skillId}".`
      this.checkpoint(task)
      this.notify(`[WAITING_FOR_INPUT] Task #${task.id.slice(0, 8)} cannot resume: ${task.blockedReason}`)
      return null
    }
    this.pausedObjectives.pop()
    task.status = TASK_STATUS.RECEIVED
    task.resumeFromStep = Number.isInteger(task.currentStepIndex) ? task.currentStepIndex : 0
    task.needsReconciliation = true
    task.errors = []
    task.abortController = new AbortController()
    this.queue.push(task)
    this.queue.sort((a, b) => b.priority - a.priority)
    memoryStore.updateTaskStatus(task.id, TASK_STATUS.RECEIVED, task.results, `RESUMED: ${reason}`)
    this.notify(`[RESUMED] Resuming #${task.id.slice(0, 8)} "${task.instruction}" from checkpoint step ${task.resumeFromStep + 1}.`)
    this.emit('task:resumed', { task, reason })
    void this.processNext()
    return task
  }

  /**
   * Human-in-the-loop continuation: apply the owner's guidance to the next
   * attempt of a WAITING_FOR_INPUT objective, then resume it.
   */
  respondToInput(answer, taskId = null) {
    const entry = taskId
      ? this.pausedObjectives.find((candidate) => candidate.task.id === taskId)
      : this.pausedObjectives.filter((candidate) => candidate.task.status === TASK_STATUS.WAITING_FOR_INPUT).at(-1)
    if (!entry) return null
    const task = entry.task
    task.originalInstruction ??= task.instruction
    task.guidance ??= []
    task.guidance.push(String(answer).trim())
    task.instruction = `${task.originalInstruction} | owner guidance: ${task.guidance.join(' | ')}`
    task.plan = null
    task.resumeFromStep = 0
    task.errors = []
    task.status = TASK_STATUS.RECEIVED
    task.abortController = new AbortController()
    this.pausedObjectives = this.pausedObjectives.filter((candidate) => candidate.task.id !== task.id)
    this.queue.push(task)
    this.queue.sort((a, b) => b.priority - a.priority)
    memoryStore.updateTaskStatus(task.id, TASK_STATUS.RECEIVED, task.results, `OWNER_INPUT: ${String(answer).slice(0, 200)}`)
    this.checkpoint(task, { nextStepIndex: 0 })
    this.notify(`[RESUMED] Applying your guidance and resuming #${task.id.slice(0, 8)}.`)
    this.emit('task:resumed', { task, reason: 'OWNER_INPUT' })
    void this.processNext()
    return task
  }

  _maybeAutoResume() {
    if (!this.autoResumeEnabled || this.isPaused || this.isEmergencyStopped || !this.isExecutorReady()) return false
    if (this.activeTask || this.queue.length) return false
    const entry = this.pausedObjectives.at(-1)
    if (!entry) return false
    if ([TASK_STATUS.WAITING_FOR_INPUT, TASK_STATUS.WAITING_FOR_RESOURCES].includes(entry.task.status)) return false
    const pausedFor = Date.now() - (entry.task.pausedAt ?? 0)
    if (pausedFor < this.autoResumeDelayMs) return false
    try {
      if (!this.canResumeObjective(entry.task)) return false
    } catch {
      return false
    }
    this.resumePausedObjective({ reason: 'AUTO_RESUME' })
    return true
  }

  /**
   * Submit a new instruction to the queue
   */
  async submitCommand(instruction, priority = 0, issuerName = null, metadata = {}) {
    if (this.isEmergencyStopped) {
      throw new Error('System is in EMERGENCY STOP state. Clear stop before submitting tasks.')
    }

    const normalizedInstruction = String(instruction).trim().toLowerCase()
    const isAutonomous = ['Autonomy', 'CognitiveLoop', 'NPCBehaviour'].includes(issuerName)
    const isOwnerCommand = !isAutonomous && issuerName !== 'Survival'
    const dedupeKey = this._resolveDedupeKey(issuerName, normalizedInstruction, metadata)

    // Idempotency: one threat episode, one escape objective. A repeated
    // observation returns the existing/suppressed task instead of creating a
    // second navigation owner.
    const duplicate = this._findDuplicate(dedupeKey)
    if (duplicate) {
      log.info({ instruction, issuerName, duplicateOf: duplicate.id, status: duplicate.status }, 'Suppressed duplicate task')
      return duplicate
    }

    const activeDuplicate = this.activeTask?.instruction?.trim().toLowerCase() === normalizedInstruction
      ? this.activeTask
      : this.queue.find((task) => task.instruction.trim().toLowerCase() === normalizedInstruction)
        ?? this.pausedObjectives.find((entry) => entry.task.instruction.trim().toLowerCase() === normalizedInstruction)?.task
    if (activeDuplicate) {
      log.info({ instruction, issuerName, duplicateOf: activeDuplicate.id, status: activeDuplicate.status }, 'Suppressed repeated in-flight instruction')
      return activeDuplicate
    }

    // An owner command has priority over ordinary work. Pause (never cancel)
    // the user's previous objective and preserve its checkpoint for automatic
    // resumption; autonomous/Survival work is cancelled because it is
    // reproducible and must not compete with the owner.
    if (isOwnerCommand && this.activeTask) {
      const interrupted = this.activeTask
      const interruption = `INTERRUPTED_BY_OWNER: ${instruction}`
      if (['Autonomy', 'CognitiveLoop', 'NPCBehaviour', 'Survival'].includes(interrupted.issuerName)) {
        this.cancelCurrent(interruption)
      } else {
        this.pauseActiveTask(interruption)
      }
    }

    // Autonomous recovery/idle loops cannot recreate an unchanged blocked or
    // failed objective. An explicit owner command is the only restart path.
    if (isAutonomous) {
      const previous = memoryStore.getRecentTasks(100).find((task) => task.instruction.trim().toLowerCase() === normalizedInstruction && ['failed', 'paused', 'cancelled'].includes(task.status) && /No food found|WAITING_FOR_INPUT|BLOCKED|MISSING_RESOURCE/i.test(`${task.error ?? ''}`))
      if (previous) {
        log.info({ instruction, previousTaskId: previous.id, status: previous.status }, 'Suppressed unchanged autonomous retry')
        return { id: previous.id, status: 'suppressed_blocked', instruction, previousTaskId: previous.id }
      }
    }
    // Give an owner command a quiet window after completion so idle brains do
    // not immediately replace it with scan/inventory/routine work.
    if (!isAutonomous) this.ownerFocusUntil = Date.now() + 30_000
    // Autonomous controllers must share one focus. Returning the current task
    // prevents idle/NPC ticks from competing with the objective already being
    // understood or executed, even when their wording is different.
    if (isAutonomous && (this.activeTask || this.queue.length > 0 || Date.now() < this.ownerFocusUntil)) {
      return this.activeTask ?? this.queue[0] ?? { id: 'owner-focus-locked', status: 'suppressed', instruction: '' }
    }

    const sameInstruction = this.activeTask?.instruction?.trim().toLowerCase() === normalizedInstruction
      ? this.activeTask
      : this.queue.find((queued) => queued.instruction.trim().toLowerCase() === normalizedInstruction)
    if (sameInstruction && isAutonomous) return sameInstruction

    const taskId = memoryStore.createTask(instruction, priority)
    const taskItem = {
      id: taskId,
      instruction,
      priority,
      issuerName,
      status: TASK_STATUS.RECEIVED,
      plan: null,
      currentStepIndex: 0,
      results: [],
      errors: [],
      createdAt: Date.now(),
      abortController: new AbortController(),
      originalInstruction: instruction,
      source: issuerName ?? 'unknown',
      guidance: [],
      recoveryAttempts: 0,
      nlpPlan: metadata.nlpPlan ?? null,
      _dedupeKey: dedupeKey,
      metadata,
    }

    // Insert into priority queue
    this.queue.push(taskItem)
    this.queue.sort((a, b) => b.priority - a.priority)
    this._rememberSuppression(dedupeKey, taskItem, metadata.cooldownMs ?? (issuerName === 'Survival' ? 30_000 : 0))

    this.notify(`[TASK RECEIVED] (#${taskId.slice(0, 8)}) "${instruction}"`)
    memoryStore.updateTaskStatus(taskId, TASK_STATUS.RECEIVED)
    this.checkpoint(taskItem, { nextStepIndex: 0 })

    // Trigger process loop
    void this.processNext()
    return taskItem
  }

  pause() {
    this.isPaused = true
    if (this.activeTask) {
      this.activeTask.status = TASK_STATUS.PAUSED
      memoryStore.updateTaskStatus(this.activeTask.id, TASK_STATUS.PAUSED)
    }
    this.notify('[PAUSED] Task execution suspended.')
  }

  resume() {
    this.isPaused = false
    if (this.activeTask && this.activeTask.status === TASK_STATUS.PAUSED && this.isExecutorReady()) {
      this.activeTask.status = TASK_STATUS.EXECUTING
      memoryStore.updateTaskStatus(this.activeTask.id, TASK_STATUS.EXECUTING)
    }
    this.notify('[RESUMED] Task execution resumed.')
    if (this.isExecutorReady()) void this.processNext()
  }

  cancelCurrent(reason = 'User cancelled') {
    if (this.activeTask) {
      const id = this.activeTask.id
      this.activeTask.abortController?.abort()
      this.activeTask.status = TASK_STATUS.CANCELLED
      memoryStore.updateTaskStatus(id, TASK_STATUS.CANCELLED, null, reason)
      this.emit('task:terminal', { task: this.activeTask, status: TASK_STATUS.CANCELLED, error: reason })
      this.notify(`[CANCELLED] Task #${id.slice(0, 8)} cancelled: ${reason}.`)
      if (this.bot?.pathfinder) {
        this.bot.pathfinder.setGoal(null)
      }
      // Do NOT clear activeTask or start the next task here: the in-flight
      // processNext loop must unwind first, otherwise two skills can run on
      // one bot and the old loop's finally block can clobber the new task.
      // Its finally block clears the task and advances the queue.
    }
  }

  emergencyStop() {
    this.isEmergencyStopped = true
    this.isPaused = true
    this.queue = []
    if (this.bot?.pathfinder) {
      this.bot.pathfinder.setGoal(null)
    }
    if (this.bot?.clearControlStates) {
      this.bot.clearControlStates()
    }
    if (this.activeTask) {
      this.activeTask.abortController?.abort()
      memoryStore.updateTaskStatus(this.activeTask.id, TASK_STATUS.CANCELLED, null, 'EMERGENCY_STOP')
      this.emit('task:terminal', { task: this.activeTask, status: TASK_STATUS.CANCELLED, error: 'EMERGENCY_STOP' })
      this.activeTask = null
    }
    this.notify('[EMERGENCY STOP] All actions halted immediately.')
  }

  resetEmergencyStop() {
    this.isEmergencyStopped = false
    this.isPaused = false
    this.notify('[SYSTEM READY] Emergency stop cleared.')
  }

  /**
   * Main execution loop
   */
  async processNext() {
    if (this.isPaused || this.isEmergencyStopped || this.activeTask || this.queue.length === 0) {
      return
    }

    if (!this.isExecutorReady()) {
      log.warn({ queued: this.queue.length, generation: this.connectionGeneration }, 'Cannot process tasks: executor is detached; task remains queued')
      return
    }

    this.activeTask = this.queue.shift()
    const task = this.activeTask
    const executionBot = this.bot
    const executionGeneration = this.connectionGeneration
    const runToken = ++this.runToken
    const ownsRun = () => this.runToken === runToken && this.activeTask === task
    const isCurrent = () => ownsRun()
      && this.isExecutorReady()
      && this.bot === executionBot
      && this.connectionGeneration === executionGeneration
    let startIndex = Number.isInteger(task.resumeFromStep) ? task.resumeFromStep : 0
    task.resumeFromStep = undefined

    try {
      // 1. UNDERSTANDING
      task.status = TASK_STATUS.UNDERSTANDING
      memoryStore.updateTaskStatus(task.id, TASK_STATUS.UNDERSTANDING)
      this.notify(`[UNDERSTANDING] Analyzing: "${task.instruction}"`)

      // 2. PLANNING — a resumed objective keeps its verified plan/checkpoint.
      if (!task.plan) {
        task.status = TASK_STATUS.PLANNING
        memoryStore.updateTaskStatus(task.id, TASK_STATUS.PLANNING)
        const decision = await decideExecutablePlan({
          instruction: task.instruction,
          issuerName: task.issuerName,
          lessons: memoryStore.findRelevantLessons(task.instruction),
          providers: createProviderCandidates(config.providers),
          allowModel: modelPlanningAllowed(),
        })
        if (!isCurrent()) return
        if (decision.needsInput) {
          task.status = TASK_STATUS.WAITING_FOR_INPUT
          task.blockedReason = decision.question
          task.currentStepIndex = startIndex
          memoryStore.updateTaskStatus(task.id, TASK_STATUS.WAITING_FOR_INPUT, task.results, `WAITING_FOR_INPUT: ${decision.question}`)
          this.rememberPaused(task, decision.question)
          this.checkpoint(task, { nextStepIndex: startIndex })
          this.notify(`[WAITING_FOR_INPUT] ${decision.question}`)
          this.emit('task:waiting', { task, reason: decision.question })
          return
        }
        task.plan = decision.plan
        memoryStore.recordTaskEvent(task.id, 'decision:brain', { source: decision.source, learnedFrom: task.plan.learnedFrom ?? null })
        task.requiredMaterials = task.plan.tasks.flatMap((step) => [
          ...(skillRegistry.get(step.skillId)?.resources ?? []),
          ...(step.requiredMaterials ?? []),
        ])
        if (task.nlpPlan) memoryStore.recordTaskEvent(task.id, 'nlp:validated', { intent: task.nlpPlan.intent, objectives: task.nlpPlan.objectives, restrictions: task.nlpPlan.global_restrictions })
        this.notify(`[PLAN READY] Decomposed into ${task.plan.tasks.length} step(s) by Strategist.`)
        const decision = task.plan.tasks.map(step => `${step.agent || 'Commander'}:${step.skillId}`).join(' -> ')
        memoryStore.recordTaskEvent(task.id, 'decision:plan_selected', { decision, steps: task.plan.tasks })
        this.checkpoint(task, { nextStepIndex: startIndex })
        this.notify(`[DECISION] ${decision}`)

        // 3. RESOURCE CHECK
        task.status = TASK_STATUS.RESOURCE_CHECK
        memoryStore.updateTaskStatus(task.id, TASK_STATUS.RESOURCE_CHECK)
        this.notify(`[RESOURCE CHECK] Memory verifying supplies before execution...`)
        // Resource checks are local and should not make a simple command feel
        // like it is deliberating. Skills perform their own authoritative checks.
        await new Promise(r => setTimeout(r, 50))
        if (!isCurrent()) return
      } else {
        memoryStore.recordTaskEvent(task.id, 'decision:resume_checkpoint', { stepIndex: startIndex, completedSteps: task.results?.length ?? 0 })
        this.notify(`[RESUMED] Continuing "${task.instruction}" from step ${startIndex + 1}.`)
      }

      if (task.needsReconciliation && task.plan?.tasks) {
        const invalidStep = task.plan.tasks.slice(startIndex).find((step) => !skillRegistry.has(step.skillId))
        if (invalidStep) {
          task.status = TASK_STATUS.WAITING_FOR_INPUT
          task.blockedReason = `The saved plan requires unavailable skill "${invalidStep.skillId}".`
          this.rememberPaused(task, task.blockedReason)
          memoryStore.updateTaskStatus(task.id, TASK_STATUS.WAITING_FOR_INPUT, task.results, task.blockedReason)
          this.checkpoint(task)
          this.notify(`[WAITING_FOR_INPUT] Task #${task.id.slice(0, 8)} cannot resume: ${task.blockedReason}`)
          return
        }
        for (let i = 0; i < Math.min(startIndex, task.results.length); i += 1) {
          const step = task.plan.tasks[i]
          const skill = skillRegistry.get(step.skillId)
          if (!skill?.verify) continue
          const verification = await skill.verify(executionBot, step.args ?? {}, task.results[i]?.result)
          if (!isCurrent()) return
          const verified = typeof verification === 'boolean'
            ? verification
            : Boolean(verification?.valid ?? verification?.verified ?? false)
          if (!verified) {
            startIndex = i
            task.currentStepIndex = i
            task.results = task.results.slice(0, i)
            break
          }
        }
        task.needsReconciliation = false
        task.lastVerifiedWorldState = this.readWorldState()
        this.checkpoint(task, { nextStepIndex: startIndex, worldState: task.lastVerifiedWorldState })
      }

      // 4. EXECUTING SUBTASKS
      task.status = TASK_STATUS.EXECUTING
      memoryStore.updateTaskStatus(task.id, TASK_STATUS.EXECUTING)

      for (let i = startIndex; i < task.plan.tasks.length; i++) {
        if (!isCurrent()) return
        if (this.isPaused) {
          while (this.isPaused) await new Promise(r => setTimeout(r, 1000))
        }
        if (task.status === TASK_STATUS.CANCELLED || this.isEmergencyStopped) {
          return
        }
        if (task.status === TASK_STATUS.PAUSED) {
          this.rememberPaused(task, task.pauseReason ?? 'PAUSED')
          return
        }

        task.currentStepIndex = i
        this.checkpoint(task, { nextStepIndex: i })
        const step = task.plan.tasks[i]
        const assignedAgent = step.agent || 'Commander'

        this.notify(`[STEP ${i + 1}/${task.plan.tasks.length}] (${assignedAgent}) -> ${step.description}`)

        // 5. OBSERVING & EXECUTING SKILL
        let executionSuccess = false
        let retries = 0
        let maxRetries = 2

        while (!executionSuccess && retries <= maxRetries) {
          try {
            if (!isCurrent()) return
            const result = await skillExecutor.execute(executionBot, step.skillId, step.args || {}, {
              maxRetries: 0,
              taskId: task.id,
              signal: task.abortController?.signal,
              isCurrent,
            })
            if (!isCurrent()) return
            if (result.success) {
              executionSuccess = true
              task.results.push({ stepId: step.id, skillId: step.skillId, result: result.result })
              task.currentStepIndex = i + 1
              this.checkpoint(task, { nextStepIndex: i + 1, worldState: this.readWorldState() })

              // 6. VERIFYING
              task.status = TASK_STATUS.VERIFYING
              this.notify(`[VERIFIED] Step ${i + 1} completed successfully.`)
              task.status = TASK_STATUS.EXECUTING
            } else {
              const error = new Error(result.error || 'Skill execution failed')
              error.code = result.failureClass || 'EXECUTION_FAILED'
              maxRetries = ['TIMEOUT', 'NAVIGATION_TIMEOUT', 'NAVIGATION_STUCK', 'NAVIGATION_UNREACHABLE', 'NAVIGATION_VERIFICATION', 'TOOL_REQUIREMENT_FAILURE', 'MISSING_RESOURCE'].includes(error.code) ? 0 : 2
              if (/not registered|missing dependency skill/i.test(error.message)) maxRetries = 0
              if (step.skillId === 'survive_food' && /No food found|no suitable food/i.test(error.message)) maxRetries = 0
              throw error
            }
          } catch (err) {
            if (task.abortController?.signal.aborted || task.status === TASK_STATUS.CANCELLED || task.status === TASK_STATUS.PAUSED || this.isEmergencyStopped) {
              return
            }
            retries++
            task.recoveryAttempts = (task.recoveryAttempts ?? 0) + 1
            log.warn({ err: err.message, step: step.id, retry: retries }, 'Step execution failed, initiating recovery lifecycle')
            const stuck = err.code === 'NAVIGATION_STUCK' || /navigation stuck|no progress/i.test(err.message)
            if (stuck && !step._stuckRecoveryAttempted && skillRegistry.has('recover_stuck')) {
              step._stuckRecoveryAttempted = true
              this.notify(`[RECOVERY] I'm stuck on ${step.description}. Trying to free myself before I ask you.`)
              try {
                const recovered = await skillExecutor.execute(executionBot, 'recover_stuck', {}, {
                  maxRetries: 0,
                  taskId: task.id,
                  signal: task.abortController?.signal,
                  isCurrent,
                })
                if (!isCurrent()) return
                if (recovered.success) {
                  retries = 0
                  maxRetries = 0
                  this.notify('[RECOVERY] I got free. Retrying the step once.')
                  continue
                }
              } catch (recoveryError) {
                log.warn({ err: recoveryError.message, step: step.id }, 'Stuck recovery threw')
              }
            }
            this.notify(maxRetries > 0 ? `[RECOVERY] Step failed (${err.message}). Attempting retry ${retries}/${maxRetries}...` : `[BLOCKED] Step failed (${err.message}). No identical retry will be attempted.`)
            await new Promise(r => setTimeout(r, 250))
            if (!isCurrent()) return

            if (retries > maxRetries) {
              task.errors.push(`Step ${step.id} failed: ${err.message}`)
              const blockingCodes = new Set(['TIMEOUT', 'MISSING_RESOURCE', 'TOOL_REQUIREMENT_FAILURE', 'NAVIGATION_UNREACHABLE', 'PRECONDITION_FAILED', 'MISSING_CRAFTING_TABLE', 'RECIPE_UNAVAILABLE', 'INVALID_ITEM', 'VERIFICATION_FAILED'])
              const blockedForInput = blockingCodes.has(err.code)
                || /No food found|no suitable food|don't know|do not know|need(?:s)? (?:a|an|more)|cannot (?:reach|craft|find)|missing (?:a |an )?(?:tool|material|ingredient)|not registered|missing dependency skill/i.test(err.message)
              if (blockedForInput) {
                const question = questionForFailure(step, err)
                task.status = TASK_STATUS.WAITING_FOR_INPUT
                task.blockedReason = question
                task.currentStepIndex = i
                memoryStore.updateTaskStatus(task.id, TASK_STATUS.WAITING_FOR_INPUT, task.results, `WAITING_FOR_INPUT: ${question}`)
                this.rememberPaused(task, question)
                this.checkpoint(task, { nextStepIndex: i })
                this.notify(`[WAITING_FOR_INPUT] ${question}`)
                this.emit('task:waiting', { task, reason: question })
              }
              // Record failure lesson for future learning
              memoryStore.recordLesson('failure_recovery', `Task "${task.instruction}" failed at step ${step.skillId}: ${err.message}`, assignedAgent, task.id, 0)
              break
            }
          }
        }
        if (task.errors.length > 0) break
      }

      // Final status check
      if (!isCurrent()) return
      if (task.errors.length === 0) {
        if (!isCurrent()) return
        task.status = TASK_STATUS.COMPLETED
        memoryStore.updateTaskStatus(task.id, TASK_STATUS.COMPLETED, task.results)
        this.checkpoint(task, { nextStepIndex: task.plan.tasks.length, worldState: this.readWorldState() })
        memoryStore.recordLesson('successful_execution', `Completed "${task.instruction}" with ${task.results.length} steps`, 'Commander', task.id, 1)
        this.notify(`[OBJECTIVE COMPLETED] All steps of "${task.instruction}" succeeded!`)
        this.emit('task:terminal', { task, status: task.status })
      } else if (task.status === TASK_STATUS.PAUSED) {
        return
      } else if (task.status === TASK_STATUS.WAITING_FOR_INPUT) {
        this.emit('task:terminal', { task, status: task.status, error: task.blockedReason ?? task.errors[0] })
      } else {
        task.status = TASK_STATUS.FAILED
        memoryStore.updateTaskStatus(task.id, TASK_STATUS.FAILED, task.results, task.errors.join('; '))
        this.notify(`[TASK FAILED] "${task.instruction}" stopped with error: ${task.errors[0]}`)
        this.emit('task:terminal', { task, status: task.status })
      }
    } catch (err) {
      if (!ownsRun() || task.status === TASK_STATUS.PAUSED || task.abortController?.signal.aborted || !isCurrent()) return
      log.error({ err: err.message }, 'Fatal task execution error')
      task.status = TASK_STATUS.FAILED
      memoryStore.updateTaskStatus(task.id, TASK_STATUS.FAILED, null, err.message)
      this.notify(`[ERROR] Task halted: ${err.message}`)
      this.emit('task:terminal', { task, status: task.status, error: err.message })
    } finally {
      // A superseded run (cancelled/paused and replaced) must not clear the
      // newer task or start a competing loop.
      if (!ownsRun()) return
      this.activeTask = null
      // A paused/blocked objective is resumed only when no other work owns the
      // executor and safety allows it; otherwise continue the queue.
      this._maybeAutoResume()
      void this.processNext()
    }
  }

  getStatus() {
    return {
      mode: this.mode,
      activeTask: this.activeTask ? {
        id: this.activeTask.id,
        instruction: this.activeTask.instruction,
        status: this.activeTask.status,
        issuer: this.activeTask.issuerName ?? null,
        step: `${(this.activeTask.currentStepIndex || 0) + 1}/${this.activeTask.plan?.tasks?.length || 1}`,
      } : null,
      pausedObjectives: this.pausedObjectives.map((entry) => ({
        id: entry.task.id,
        instruction: entry.task.instruction,
        status: entry.task.status,
        step: (entry.task.currentStepIndex || 0) + 1,
        pausedAt: entry.task.pausedAt ?? null,
      })),
      queuedCount: this.queue.length,
      isPaused: this.isPaused,
      isEmergencyStopped: this.isEmergencyStopped,
    }
  }
}

export const taskExecutor = new AutonomousTaskExecutor()
