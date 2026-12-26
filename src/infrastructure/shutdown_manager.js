import { logger } from '../utils/logger.js'

const log = logger.child({ component: 'ShutdownCoordinator' })

/**
 * Idempotent, ordered shutdown executor.
 *
 * All termination paths (SIGINT, SIGTERM, Windows task termination through
 * process 'exit' handlers, uncaught exceptions, unhandled rejections, explicit
 * requests) funnel through here so cleanup never runs twice or concurrently.
 */
export class ShutdownCoordinator {
  constructor({ timeoutMs = 15_000 } = {}) {
    this.timeoutMs = timeoutMs
    this.handlers = []
    this.started = false
    this.finished = false
    this.promise = null
    this.result = null
  }

  register(name, handler) {
    if (typeof name !== 'string' || typeof handler !== 'function') throw new Error('register(name, handler) requires a string and a function')
    this.handlers.push({ name, handler })
    return this
  }

  get isShuttingDown() {
    return this.started
  }

  async shutdown(reason = 'shutdown', exitCode = 0) {
    if (this.promise) return this.promise
    this.started = true
    this.promise = (async () => {
      const startedAt = Date.now()
      log.info({ reason, exitCode, handlers: this.handlers.map((entry) => entry.name) }, 'Shutdown started')
      const outcomes = []
      for (const { name, handler } of this.handlers) {
        const handlerStartedAt = Date.now()
        let timer = null
        try {
          await Promise.race([
            Promise.resolve().then(handler),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error(`shutdown handler "${name}" timed out`)), this.timeoutMs)
              timer.unref?.()
            }),
          ])
          outcomes.push({ name, ok: true, durationMs: Date.now() - handlerStartedAt })
        } catch (error) {
          outcomes.push({ name, ok: false, error: error?.message ?? String(error), durationMs: Date.now() - handlerStartedAt })
          log.warn({ handler: name, err: error?.message ?? String(error) }, 'Shutdown handler failed; continuing cleanup')
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      this.finished = true
      this.result = { reason, exitCode, durationMs: Date.now() - startedAt, outcomes }
      log.info(this.result, 'Shutdown complete')
      return this.result
    })()
    return this.promise
  }
}
