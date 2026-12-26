import { logger } from '../../utils/logger.js'

const log = logger.child({ component: 'DecisionController' })

export const THREAT_LEVELS = Object.freeze({
  NONE: 'NONE',
  LOW: 'LOW',
  MODERATE: 'MODERATE',
  HIGH: 'HIGH',
  CRITICAL: 'CRITICAL',
})

const LEVEL_RANK = { NONE: 0, LOW: 1, MODERATE: 2, HIGH: 3, CRITICAL: 4 }

/**
 * One authoritative decision maker.
 *
 * Monitors publish observations. This controller alone decides whether the
 * current objective must be paused, whether an escape objective is dispatched,
 * and when the paused objective may resume. It issues actions only through the
 * TaskExecutor (the single state-changing authority).
 *
 * Priority order: life-threatening emergency > death/respawn recovery >
 * critical vitals > STOP > user objective > background NPC work.
 */
export class DecisionController {
  constructor({
    taskExecutor = null,
    eventBus = null,
    now = Date.now,
    criticalHealth = 6,
    warnHealth = 10,
    highDistance = 6,
    moderateDistance = 10,
    lowDistance = 14,
    escapeCooldownMs = 15_000,
    resumeObservationMs = 2_000,
    relaxObservations = 3,
  } = {}) {
    this.taskExecutor = taskExecutor
    this.eventBus = eventBus
    this.now = now
    this.criticalHealth = criticalHealth
    this.warnHealth = warnHealth
    this.highDistance = highDistance
    this.moderateDistance = moderateDistance
    this.lowDistance = lowDistance
    this.escapeCooldownMs = escapeCooldownMs
    this.resumeObservationMs = resumeObservationMs
    this.relaxObservations = relaxObservations

    this.level = THREAT_LEVELS.NONE
    this.lastHealth = null
    this.lastDistance = null
    this.lastEscapeAt = null
    this.lastEscapeEpisodeId = null
    this.lastSeenAt = 0
    this.relaxCount = 0
    this.safeSince = null
    this.episodeId = null
    this.lastAssessment = null
    this.decisions = []
  }

  setTaskExecutor(taskExecutor) {
    this.taskExecutor = taskExecutor
    return this
  }

  safeToResume() {
    return LEVEL_RANK[this.level] <= LEVEL_RANK[THREAT_LEVELS.LOW]
  }

  evaluate(state = {}) {
    const now = this.now()
    const health = Number.isFinite(state.health) ? state.health : null
    const hostiles = Array.isArray(state.nearbyHostiles) ? state.nearbyHostiles : []
    const nearest = hostiles.slice().sort((a, b) => a.distance - b.distance)[0] ?? null
    const distance = nearest ? nearest.distance : Infinity
    const damaged = health != null && this.lastHealth != null && health < this.lastHealth
    const approaching = nearest && this.lastDistance != null && distance < this.lastDistance

    if (nearest) {
      this.lastSeenAt = now
      this.episodeId = `threat:${nearest.name}`
    } else if (this.episodeId && now - this.lastSeenAt > 5_000) {
      this.episodeId = null
    }

    const level = this.nextLevel({ health, distance, damaged })
    const previous = this.level
    this.level = level
    this.lastHealth = health ?? this.lastHealth
    this.lastDistance = nearest ? distance : null

    const assessment = {
      at: now,
      level,
      previousLevel: previous,
      health,
      hunger: Number.isFinite(state.hunger) ? state.hunger : null,
      nearest: nearest ? { name: nearest.name, distance } : null,
      distance,
      damaged,
      approaching: Boolean(approaching),
      episodeId: this.episodeId,
    }
    this.lastAssessment = assessment
    this.publishObservations(assessment)
    return assessment
  }

  nextLevel({ health, distance, damaged }) {
    if (health != null && health <= this.criticalHealth) {
      this.relaxCount = 0
      return THREAT_LEVELS.CRITICAL
    }

    const current = this.level
    const immediate = distance <= this.highDistance
    if (damaged && distance <= this.moderateDistance) {
      this.relaxCount = 0
      return immediate ? THREAT_LEVELS.HIGH : THREAT_LEVELS.MODERATE
    }
    if (immediate) {
      this.relaxCount = 0
      return THREAT_LEVELS.HIGH
    }

    // Hysteresis: leave HIGH/CRITICAL only after the threat has stayed beyond
    // the escape band for several consecutive observations.
    if (LEVEL_RANK[current] >= LEVEL_RANK[THREAT_LEVELS.HIGH]) {
      if (distance >= this.highDistance + 2) {
        this.relaxCount += 1
        if (this.relaxCount >= this.relaxObservations) {
          this.relaxCount = 0
          return distance <= this.moderateDistance ? THREAT_LEVELS.MODERATE : THREAT_LEVELS.LOW
        }
      } else {
        this.relaxCount = 0
      }
      return THREAT_LEVELS.HIGH
    }

    this.relaxCount = 0
    if (distance <= this.moderateDistance) return THREAT_LEVELS.MODERATE
    if (distance <= this.lowDistance) return THREAT_LEVELS.LOW
    return THREAT_LEVELS.NONE
  }

  observe(state = {}) {
    return this.act(this.evaluate(state))
  }

  act(assessment) {
    const now = assessment.at ?? this.now()
    const emergency = LEVEL_RANK[assessment.level] >= LEVEL_RANK[THREAT_LEVELS.HIGH]

    if (emergency) {
      this.safeSince = null
      this.actEmergency(assessment, now)
      return assessment
    }

    // Fully safe only after a short settling period, so a single lucky
    // observation cannot release the objective while the mob is still nearby.
    if (LEVEL_RANK[assessment.level] <= LEVEL_RANK[THREAT_LEVELS.LOW]) {
      this.safeSince ??= now
      if (!assessment.episodeId) this.lastEscapeEpisodeId = null
      if (now - this.safeSince >= this.resumeObservationMs && (this.taskExecutor?.pausedObjectives?.length ?? 0) > 0) {
        this.record({ at: now, action: 'RESUME_OBJECTIVE', reason: `threat level ${assessment.level}` })
        this.taskExecutor._maybeAutoResume?.()
      }
    } else {
      this.safeSince = null
    }
    return assessment
  }

  actEmergency(assessment, now) {
    const episodeId = assessment.episodeId
      ?? (assessment.level === THREAT_LEVELS.CRITICAL ? 'critical-health' : 'active-threat')
    if (this.lastEscapeEpisodeId === episodeId) return
    if (this.lastEscapeAt != null && now - this.lastEscapeAt < this.escapeCooldownMs) return
    this.lastEscapeAt = now
    this.lastEscapeEpisodeId = episodeId
    const active = this.taskExecutor?.activeTask
    if (active && active.issuerName !== 'Survival') {
      this.taskExecutor.pauseActiveTask?.(`SURVIVAL_${assessment.level}`)
      this.record({ at: now, action: 'PAUSE_OBJECTIVE', reason: `threat level ${assessment.level}`, taskId: active.id })
    }
    const metadata = {
      idempotencyKey: `survival:escape:${episodeId}`,
      episodeId: assessment.episodeId,
      cooldownMs: 30_000,
    }
    const submit = typeof this.taskExecutor?.submitSurvivalTask === 'function'
      ? this.taskExecutor.submitSurvivalTask('escape danger', 100, metadata)
      : this.taskExecutor?.submitCommand?.('escape danger', 100, 'Survival')
    Promise.resolve(submit).catch((error) => log.warn({ err: error.message }, 'Escape dispatch failed'))
    this.record({
      at: now,
      action: 'ESCAPE',
      reason: `${assessment.nearest?.name ?? 'threat'} at ${assessment.distance} blocks (${assessment.level})`,
      episodeId: assessment.episodeId,
    })
  }

  record(decision) {
    this.decisions.push(decision)
    if (this.decisions.length > 100) this.decisions.shift()
    this.eventBus?.publish?.('DECISION', { priority: 2, episodeId: decision.episodeId ?? null, payload: decision })
    log.info(decision, 'Decision recorded')
  }

  publishObservations(assessment) {
    if (!this.eventBus) return
    if (assessment.level === THREAT_LEVELS.CRITICAL) {
      this.eventBus.publish('HEALTH_CRITICAL', { priority: 0, episodeId: assessment.episodeId, payload: { health: assessment.health, nearest: assessment.nearest } })
    } else if (assessment.health != null && assessment.health <= this.warnHealth) {
      this.eventBus.publish('HEALTH_WARNING', { priority: 1, episodeId: assessment.episodeId, payload: { health: assessment.health } })
    }
    if (assessment.level === THREAT_LEVELS.HIGH || assessment.level === THREAT_LEVELS.CRITICAL) {
      if (assessment.previousLevel !== assessment.level) {
        this.eventBus.publish('THREAT_DETECTED', { priority: 1, episodeId: assessment.episodeId, payload: assessment.nearest })
      } else if (assessment.approaching) {
        this.eventBus.publish('THREAT_APPROACHING', { priority: 1, episodeId: assessment.episodeId, payload: assessment.nearest })
      }
    } else if (assessment.previousLevel === THREAT_LEVELS.HIGH || assessment.previousLevel === THREAT_LEVELS.CRITICAL) {
      this.eventBus.publish('THREAT_DISAPPEARED', { priority: 3, episodeId: assessment.episodeId, payload: { level: assessment.level } })
    }
  }

  getAssessment() {
    return {
      level: this.level,
      safeToResume: this.safeToResume(),
      lastAssessment: this.lastAssessment,
      recentDecisions: this.decisions.slice(-10),
    }
  }
}
