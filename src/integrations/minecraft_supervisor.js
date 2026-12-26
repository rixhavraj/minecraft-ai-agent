import { EventEmitter } from 'node:events'
import { createMinecraftBot } from './minecraft.js'
import { logger } from '../utils/logger.js'

export const CONNECTION_STATES = Object.freeze({
  STOPPED: 'STOPPED',
  STARTING: 'STARTING',
  CONNECTING: 'CONNECTING',
  AUTHENTICATING: 'AUTHENTICATING',
  LOGGED_IN: 'LOGGED_IN',
  SPAWNING: 'SPAWNING',
  ONLINE: 'ONLINE',
  DISCONNECTED: 'DISCONNECTED',
  RECONNECTING: 'RECONNECTING',
  RECOVERING: 'RECOVERING',
  SHUTTING_DOWN: 'SHUTTING_DOWN',
  FAILED: 'FAILED',
})

const READY_STATES = new Set(['CONNECTING', 'AUTHENTICATING', 'LOGGED_IN', 'SPAWNING', 'ONLINE'])
const LABELS = {
  ONLINE: 'ONLINE',
  LOGGED_IN: 'CONNECTED_BUT_NOT_READY',
  SPAWNING: 'CONNECTED_BUT_NOT_READY',
  AUTHENTICATING: 'CONNECTED_BUT_NOT_READY',
  CONNECTING: 'CONNECTING',
  STARTING: 'CONNECTING',
  RECONNECTING: 'OFFLINE',
  RECOVERING: 'OFFLINE',
  DISCONNECTED: 'OFFLINE',
  STOPPED: 'OFFLINE',
  SHUTTING_DOWN: 'OFFLINE',
  FAILED: 'OFFLINE',
}

/**
 * Owns exactly one Mineflayer connection and its lifecycle.
 *
 * - An established TCP socket is never reported as online.
 * - ONLINE is only set after login AND a verified spawn (entity + position).
 * - Every connection attempt has a generation; callbacks from older
 *   generations are ignored so a stale socket cannot mutate current state.
 * - Reconnection is single-flight, bounded, exponential with jitter.
 */
export class MinecraftSupervisor extends EventEmitter {
  constructor(config, onChat, {
    maxRetries = 5,
    baseDelayMs = 2_000,
    maxDelayMs = 30_000,
    jitterRatio = 0.2,
    spawnTimeoutMs = 30_000,
    botFactory = createMinecraftBot,
    now = Date.now,
    random = Math.random,
  } = {}) {
    super()
    this.config = config
    this.onChat = onChat
    this.maxRetries = maxRetries
    this.baseDelayMs = baseDelayMs
    this.maxDelayMs = maxDelayMs
    this.jitterRatio = jitterRatio
    this.spawnTimeoutMs = spawnTimeoutMs
    this.botFactory = botFactory
    this.now = now
    this.random = random

    this.bot = null
    this.state = CONNECTION_STATES.STOPPED
    this.generation = 0
    this.retryCount = 0
    this.reconnectTimer = null
    this.spawnTimer = null
    this.stopped = true
    this.loggedIn = false
    this.spawnVerified = false
    this.attachedListeners = null

    this.lastLoginAt = null
    this.lastSpawnAt = null
    this.lastServerEventAt = null
    this.lastDisconnect = null
    this.lastKickReason = null
    this.lastError = null

    this.log = logger.child({ component: 'MinecraftSupervisor', username: config.username })
  }

  get isOnline() {
    return this.state === CONNECTION_STATES.ONLINE && Boolean(this.bot?.entity)
  }

  get label() {
    return LABELS[this.state] ?? 'OFFLINE'
  }

  start() {
    if (!this.stopped) return this
    this.stopped = false
    this.retryCount = 0
    this.#setState(CONNECTION_STATES.STARTING, { reason: 'start requested' })
    this.#connect()
    return this
  }

  stop(reason = 'Supervisor stopped') {
    if (this.stopped) {
      this.#setState(CONNECTION_STATES.STOPPED, { reason })
      return
    }
    this.stopped = true
    this.#clearTimers()
    this.generation += 1 // invalidate every callback from existing sockets
    this.#setState(CONNECTION_STATES.SHUTTING_DOWN, { reason })
    const bot = this.bot
    this.#detach(bot)
    this.bot = null
    if (bot) {
      try { bot.quit(reason) } catch { /* socket may already be closed */ }
    }
    this.loggedIn = false
    this.spawnVerified = false
    this.#setState(CONNECTION_STATES.STOPPED, { reason })
    this.log.info({ reason, pid: process.pid }, 'Minecraft connection stopped intentionally')
  }

  /**
   * Controlled disconnect for acceptance tests / diagnostics. This goes
   * through the exact same recovery path as a real connection loss.
   */
  dropConnection(reason = 'Controlled disconnect request') {
    if (this.stopped || !this.bot) return false
    const bot = this.bot
    const generation = this.generation
    this.log.warn({ reason, generation }, 'Controlled Minecraft disconnect requested')
    try { bot.quit(reason) } catch { /* fall through to the safety net */ }
    // If the socket does not emit 'end' (half-open connection), force the
    // state machine forward after a short grace period.
    const timer = setTimeout(() => {
      if (this.bot !== bot || generation !== this.generation) return
      try { bot._client?.end?.(reason) } catch { /* ignore */ }
      this.#handleDisconnect('controlled', reason, generation)
    }, 3_000)
    timer.unref?.()
    return true
  }

  #connect() {
    if (this.stopped) return
    if (this.bot && READY_STATES.has(this.state)) return
    if (this.reconnectTimer) {
      this.log.warn('Connect requested while a reconnect timer is pending; ignoring duplicate request')
      return
    }

    this.generation += 1
    const generation = this.generation
    this.#setState(CONNECTION_STATES.CONNECTING, { attempt: this.retryCount + 1, generation })

    let bot
    try {
      const onCurrentChat = (...args) => {
        if (this.bot !== bot || generation !== this.generation || !this.spawnVerified || this.stopped) {
          this.log.debug({ generation }, 'Ignoring chat callback from an unverified or stale connection')
          return
        }
        Promise.resolve(this.onChat?.(...args)).catch((error) => {
          this.log.warn({ err: error?.message ?? String(error), generation }, 'Minecraft chat handler failed')
        })
      }
      bot = this.botFactory(this.config, onCurrentChat)
    } catch (error) {
      this.lastError = error
      this.log.error({ err: error?.message ?? String(error) }, 'Minecraft bot creation failed')
      this.#handleDisconnect('factory_error', error, generation)
      return
    }
    if (!bot || typeof bot.on !== 'function') {
      this.#handleDisconnect('factory_error', new Error('botFactory returned an invalid bot'), generation)
      return
    }

    this.bot = bot
    this.loggedIn = false
    this.spawnVerified = false
    this.lastKickReason = null
    this.#attach(bot, generation)
    this.#startSpawnTimeout(generation)
    this.emit('bot', bot)
    this.log.info({ attempt: this.retryCount + 1, generation, pid: process.pid }, 'Minecraft connection attempt started')
  }

  #attach(bot, generation) {
    const isCurrent = () => generation === this.generation && this.bot === bot && !this.stopped
    const onLogin = () => {
      if (!isCurrent()) return
      this.loggedIn = true
      this.lastLoginAt = new Date(this.now()).toISOString()
      this.lastServerEventAt = this.lastLoginAt
      this.#setState(CONNECTION_STATES.LOGGED_IN, { generation })
      this.emit('login', bot)
    }
    const onSpawn = () => {
      if (!isCurrent()) return
      this.lastServerEventAt = new Date(this.now()).toISOString()
      // Login must be observed before a spawn can be trusted as ready.
      if (!this.loggedIn) {
        this.log.warn({ generation }, 'Ignoring player spawn received before login')
        return
      }
      const position = bot.entity?.position
      const verified = Boolean(bot.entity && Number.isFinite(position?.x) && Number.isFinite(position?.z))
      if (!verified) {
        this.log.warn({ generation }, 'Spawn event received without a verified player entity')
        return
      }
      this.#clearSpawnTimeout()
      const wasOnline = this.state === CONNECTION_STATES.ONLINE
      this.spawnVerified = true
      this.lastSpawnAt = new Date(this.now()).toISOString()
      this.retryCount = 0
      this.#setState(CONNECTION_STATES.ONLINE, { generation })
      if (!wasOnline) this.emit('spawn', bot)
      this.log.info({ username: this.config.username, generation, position: { x: position.x, y: position.y, z: position.z } }, 'Minecraft player spawn verified')
    }
    const onKicked = (reason) => {
      if (!isCurrent()) return
      this.lastServerEventAt = new Date(this.now()).toISOString()
      this.lastKickReason = summarizeReason(reason)
      const category = classifyReason(reason, this.lastKickReason)
      this.lastDisconnect = { at: this.lastServerEventAt, source: 'kicked', reason: this.lastKickReason, category, generation }
      this.#setState(CONNECTION_STATES.DISCONNECTED, { reason: this.lastKickReason, category, generation })
      this.emit('kicked', { reason: this.lastKickReason, category, generation })
      this.log.warn({ reason: this.lastKickReason, category, generation }, 'Minecraft bot was kicked')
    }
    const onError = (error) => {
      if (!isCurrent()) return
      this.lastError = error?.message ?? String(error)
      this.lastServerEventAt = new Date(this.now()).toISOString()
      this.emit('connection-error', { error: this.lastError, generation })
      this.log.error({ err: error, generation }, 'Minecraft connection error')
    }
    const onEnd = (reason) => {
      if (!isCurrent()) return
      this.#handleDisconnect('end', reason, generation)
    }

    this.attachedListeners = { onLogin, onSpawn, onKicked, onError, onEnd, bot }
    bot.on('login', onLogin)
    bot.on('spawn', onSpawn)
    bot.on('kicked', onKicked)
    bot.on('error', onError)
    bot.on('end', onEnd)
  }

  #detach(bot = this.bot) {
    const listeners = this.attachedListeners
    this.attachedListeners = null
    if (!bot || !listeners || listeners.bot !== bot) return
    bot.removeListener('login', listeners.onLogin)
    bot.removeListener('spawn', listeners.onSpawn)
    bot.removeListener('kicked', listeners.onKicked)
    bot.removeListener('error', listeners.onError)
    bot.removeListener('end', listeners.onEnd)
  }

  #handleDisconnect(source, reason, generation) {
    if (generation !== this.generation) {
      this.log.debug({ source, generation, currentGeneration: this.generation }, 'Ignoring event from a stale connection generation')
      return
    }
    if (this.stopped) {
      this.#setState(CONNECTION_STATES.STOPPED, { reason })
      return
    }
    if (!this.bot && [CONNECTION_STATES.DISCONNECTED, CONNECTION_STATES.RECONNECTING, CONNECTION_STATES.FAILED].includes(this.state)) {
      return // duplicate end/kick notification for the same socket
    }

    const bot = this.bot
    const position = bot?.entity?.position
    let summarized = summarizeReason(reason)
    // Mineflayer often reports the generic reason "kicked" on 'end' after a
    // 'kicked' event. Prefer the concrete server message we captured.
    if (/^(kicked|unknown|socketclosed|socket closed)$/i.test(summarized) && this.lastKickReason) {
      summarized = this.lastKickReason
    }
    const category = classifyReason(reason, summarized)
    const detail = {
      at: new Date(this.now()).toISOString(),
      source,
      reason: summarized,
      category,
      generation,
      lastPosition: position ? { x: position.x, y: position.y, z: position.z } : null,
      lastLoginAt: this.lastLoginAt,
      lastSpawnAt: this.lastSpawnAt,
    }
    this.lastServerEventAt = detail.at
    this.lastDisconnect = detail
    this.loggedIn = false
    this.spawnVerified = false

    this.#clearSpawnTimeout()
    this.#detach(bot)
    this.bot = null
    this.#setState(CONNECTION_STATES.DISCONNECTED, detail)

    this.retryCount += 1
    if (this.retryCount > this.maxRetries) {
      this.#setState(CONNECTION_STATES.FAILED, detail)
      this.emit('disconnect', { ...detail, willRetry: false, attempt: this.retryCount, maxRetries: this.maxRetries })
      this.emit('exhausted', { ...detail, attempts: this.retryCount, maxRetries: this.maxRetries })
      this.log.error({ ...detail, attempts: this.retryCount }, 'Minecraft reconnection attempts exhausted; manual assistance required')
      return
    }

    const base = Math.min(this.maxDelayMs, this.baseDelayMs * (2 ** (this.retryCount - 1)))
    const delay = Math.round(base * (1 + this.random() * this.jitterRatio))
    this.#setState(CONNECTION_STATES.RECONNECTING, { ...detail, attempt: this.retryCount, delay })
    this.emit('disconnect', { ...detail, willRetry: true, attempt: this.retryCount, maxRetries: this.maxRetries, delay })
    this.log.warn({ ...detail, attempt: this.retryCount, maxRetries: this.maxRetries, delay }, 'Minecraft disconnected; scheduling bounded reconnect')

    this.#clearReconnectTimer()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopped) return
      this.#setState(CONNECTION_STATES.RECOVERING, { attempt: this.retryCount })
      this.emit('reconnect-attempt', { attempt: this.retryCount, maxRetries: this.maxRetries })
      this.#connect()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  #startSpawnTimeout(generation) {
    this.#clearSpawnTimeout()
    this.spawnTimer = setTimeout(() => {
      this.spawnTimer = null
      if (generation !== this.generation || this.stopped) return
      if (this.spawnVerified) return
      this.log.warn({ generation, state: this.state }, 'Minecraft spawn timed out; recycling connection')
      const bot = this.bot
      // Handle the disconnect first so a synchronous 'end' callback cannot
      // race the timeout into a different disconnect category.
      this.#handleDisconnect('spawn_timeout', 'spawn timeout', generation)
      try { bot?.end?.('spawn_timeout') } catch { /* socket may already be gone */ }
    }, this.spawnTimeoutMs)
    this.spawnTimer.unref?.()
  }

  #clearSpawnTimeout() {
    if (this.spawnTimer) clearTimeout(this.spawnTimer)
    this.spawnTimer = null
  }

  #clearReconnectTimer() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  #clearTimers() {
    this.#clearReconnectTimer()
    this.#clearSpawnTimeout()
  }

  #setState(next, details = {}) {
    const previous = this.state
    this.state = next
    const event = {
      state: next,
      previous,
      label: this.label,
      generation: this.generation,
      at: new Date(this.now()).toISOString(),
      ...details,
    }
    this.emit('state', event)
    if (previous !== next) this.log.info({ from: previous, to: next, ...details }, 'Minecraft connection state changed')
    return event
  }

  snapshot() {
    const position = this.bot?.entity?.position
    return {
      pid: process.pid,
      state: this.state,
      label: this.label,
      ready: this.isOnline,
      username: this.config.username,
      host: this.config.host,
      port: this.config.port,
      generation: this.generation,
      loginVerified: this.loggedIn,
      spawnVerified: this.spawnVerified,
      lastLoginAt: this.lastLoginAt,
      lastSpawnAt: this.lastSpawnAt,
      lastServerEventAt: this.lastServerEventAt,
      lastDisconnect: this.lastDisconnect,
      lastKickReason: this.lastKickReason,
      lastError: this.lastError,
      reconnect: {
        attempts: this.retryCount,
        maxRetries: this.maxRetries,
        scheduled: Boolean(this.reconnectTimer),
      },
      position: position ? { x: position.x, y: position.y, z: position.z } : null,
    }
  }
}

function summarizeReason(reason) {
  if (reason == null) return 'unknown'
  if (typeof reason === 'string') return reason.slice(0, 300)
  if (reason instanceof Error) return reason.message.slice(0, 300)
  try {
    const text = reason.text ?? reason.message ?? reason.reason
    if (typeof text === 'string') return text.slice(0, 300)
    return JSON.stringify(reason).slice(0, 300)
  } catch {
    return String(reason).slice(0, 300)
  }
}

function classifyReason(reason, text) {
  const haystack = `${text ?? ''} ${typeof reason === 'object' ? JSON.stringify(reason) : String(reason)}`.toLowerCase()
  if (/controlled|manual disconnect|acceptance_disconnect/.test(haystack)) return 'MANUAL_DISCONNECT'
  if (/duplicate[_ ]login|another location|already logged in|logged in from another/.test(haystack)) return 'DUPLICATE_LOGIN'
  if (/spawn timeout/.test(haystack)) return 'SPAWN_TIMEOUT'
  if (/authentication|auth|invalid session|not authenticated/.test(haystack)) return 'AUTH_ERROR'
  if (/kicked|banned|whitelist/.test(haystack)) return 'KICKED'
  if (/econnrefused|econnreset|etimedout|socketclosed|socket closed|network/.test(haystack)) return 'NETWORK'
  if (/server (is )?(shutting down|closed|stopped)/.test(haystack)) return 'SERVER_SHUTDOWN'
  if (/protocol|version/.test(haystack)) return 'PROTOCOL_ERROR'
  return 'UNKNOWN'
}
