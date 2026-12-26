import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'

export const INTELLIGENCE_EVENTS = Object.freeze({
  WORLD_STATE_UPDATED: 'WORLD_STATE_UPDATED',
  THREAT_DETECTED: 'THREAT_DETECTED',
  THREAT_APPROACHING: 'THREAT_APPROACHING',
  THREAT_DISAPPEARED: 'THREAT_DISAPPEARED',
  HEALTH_WARNING: 'HEALTH_WARNING',
  HEALTH_CRITICAL: 'HEALTH_CRITICAL',
  HUNGER_LOW: 'HUNGER_LOW',
  TASK_STUCK: 'TASK_STUCK',
  NAVIGATION_FAILED: 'NAVIGATION_FAILED',
  TASK_PROGRESS_UPDATED: 'TASK_PROGRESS_UPDATED',
  TASK_PAUSED: 'TASK_PAUSED',
  TASK_RESUMABLE: 'TASK_RESUMABLE',
  TASK_COMPLETED: 'TASK_COMPLETED',
  TASK_FAILED: 'TASK_FAILED',
  STRATEGY_RECOMMENDATION: 'STRATEGY_RECOMMENDATION',
  NIGHT_APPROACHING: 'NIGHT_APPROACHING',
  SURVIVAL_RECOVERED: 'SURVIVAL_RECOVERED',
})

/**
 * Central observation bus.
 *
 * Guarantees:
 *  - unique event id + timestamp + priority on every event;
 *  - stale events (older world-state version than already seen) are rejected;
 *  - identical observations inside the dedupe window are coalesced, so a
 *    single encounter cannot fan out into duplicate escape tasks;
 *  - publishers are read-only observers; they never issue Minecraft actions.
 */
export class IntelligenceEventBus extends EventEmitter {
  constructor({ dedupeWindowMs = 1_500, maxHistory = 300 } = {}) {
    super()
    this.dedupeWindowMs = dedupeWindowMs
    this.maxHistory = maxHistory
    this.lastWorldStateVersion = null
    this.history = []
    this._recent = new Map()
    this.staleEvents = 0
    this.coalescedEvents = 0
  }

  publish(type, { priority = 3, worldStateVersion = null, taskId = null, episodeId = null, payload = {} } = {}) {
    if (worldStateVersion != null && this.lastWorldStateVersion != null && worldStateVersion < this.lastWorldStateVersion) {
      this.staleEvents += 1
      this.emit('event:stale', { type, worldStateVersion, lastWorldStateVersion: this.lastWorldStateVersion })
      return null
    }
    if (worldStateVersion != null) this.lastWorldStateVersion = worldStateVersion

    const fingerprint = `${type}|${episodeId ?? ''}|${taskId ?? ''}|${stableStringify(payload)}`
    const previous = this._recent.get(fingerprint)
    if (previous && Date.now() - previous.at < this.dedupeWindowMs) {
      this.coalescedEvents += 1
      return previous.event
    }

    const event = {
      eventId: randomUUID(),
      type,
      priority,
      timestamp: new Date().toISOString(),
      worldStateVersion,
      taskId,
      episodeId,
      payload,
    }
    this._recent.set(fingerprint, { at: Date.now(), event })
    if (this._recent.size > this.maxHistory) {
      const oldest = this._recent.keys().next().value
      this._recent.delete(oldest)
    }
    this.history.push(event)
    if (this.history.length > this.maxHistory) this.history.shift()
    this.emit(type, event)
    this.emit('*', event)
    return event
  }

  isStale(event) {
    return Boolean(event && event.worldStateVersion != null
      && this.lastWorldStateVersion != null
      && event.worldStateVersion < this.lastWorldStateVersion)
  }

  subscribe(type, listener) {
    this.on(type, listener)
    return () => this.off(type, listener)
  }
}

function stableStringify(value) {
  try {
    return JSON.stringify(value, (_key, inner) => {
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        return Object.keys(inner).sort().reduce((sorted, key) => {
          sorted[key] = inner[key]
          return sorted
        }, {})
      }
      return inner
    })
  } catch {
    return String(value)
  }
}
