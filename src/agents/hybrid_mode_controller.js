import { logger } from '../utils/logger.js'

const log = logger.child({ component: 'HybridModeController' })

/**
 * Single source of truth for Agent001's operating mode.
 *
 * MODE A — NPC:      no user objective exists; ordinary survival/farming is allowed.
 * MODE B — USER:     a user objective is active, queued, or paused awaiting resumption.
 * SURVIVAL:          an immediate survival action owns the executor.
 * STOPPED:           emergency stop / explicit STOP owns the bot.
 *
 * NPC brains must consult canRunNpc() before submitting any autonomous work.
 * The controller never performs Minecraft actions itself; TaskExecutor remains
 * the only state-changing authority.
 */
export const HYBRID_MODES = Object.freeze({
  NPC: 'NPC',
  USER_COMMAND: 'USER_COMMAND',
  SURVIVAL: 'SURVIVAL',
  STOPPED: 'STOPPED',
})

const AUTONOMOUS_ISSUERS = new Set(['Autonomy', 'CognitiveLoop', 'NPCBehaviour'])
const SURVIVAL_ISSUERS = new Set(['Survival'])

export class HybridModeController {
  constructor({ taskExecutor = null, now = Date.now } = {}) {
    this.taskExecutor = taskExecutor
    this.now = now
    this.manualMode = null
  }

  /** Force a mode (used by STOP / diagnostics). Pass null to return to derived mode. */
  setManualMode(mode) {
    if (mode != null && !Object.values(HYBRID_MODES).includes(mode)) {
      throw new Error(`Unknown hybrid mode: ${mode}`)
    }
    this.manualMode = mode
    return this.mode
  }

  get mode() {
    if (this.manualMode) return this.manualMode
    return this.deriveMode()
  }

  deriveMode() {
    const executor = this.taskExecutor
    if (!executor) return HYBRID_MODES.NPC
    if (executor.isEmergencyStopped) return HYBRID_MODES.STOPPED

    const activeIssuer = executor.activeTask?.issuerName ?? null
    const queuedIssuers = (executor.queue ?? []).map((task) => task?.issuerName ?? null)
    if (SURVIVAL_ISSUERS.has(activeIssuer) || queuedIssuers.some((issuer) => SURVIVAL_ISSUERS.has(issuer))) {
      return HYBRID_MODES.SURVIVAL
    }

    // A paused user objective still owns the session: NPC work must not fill
    // the gap while we are about to resume it.
    if ((executor.pausedObjectives?.length ?? 0) > 0) return HYBRID_MODES.USER_COMMAND
    if (activeIssuer && !AUTONOMOUS_ISSUERS.has(activeIssuer)) return HYBRID_MODES.USER_COMMAND
    if (queuedIssuers.some((issuer) => issuer && !AUTONOMOUS_ISSUERS.has(issuer))) return HYBRID_MODES.USER_COMMAND
    return HYBRID_MODES.NPC
  }

  canRunNpc() {
    if (this.mode !== HYBRID_MODES.NPC) return false
    const executor = this.taskExecutor
    if (!executor) return false
    return !executor.isPaused && !executor.isEmergencyStopped && !executor.activeTask && !(executor.queue?.length)
  }

  canAcceptUserCommand() {
    return this.mode !== HYBRID_MODES.STOPPED
  }

  snapshot() {
    const executor = this.taskExecutor
    return {
      mode: this.mode,
      activeIssuer: executor?.activeTask?.issuerName ?? null,
      queued: executor?.queue?.length ?? 0,
      pausedObjectives: (executor?.pausedObjectives ?? []).map((entry) => ({
        id: entry.task.id,
        instruction: entry.task.instruction,
        status: entry.task.status,
        pausedAt: entry.task.pausedAt ?? null,
      })),
      canRunNpc: this.canRunNpc(),
    }
  }

  logTransition(previousMode, reason = 'state change') {
    if (previousMode === this.mode) return this.mode
    log.info({ from: previousMode, to: this.mode, reason }, 'Hybrid mode transition')
    return this.mode
  }
}
