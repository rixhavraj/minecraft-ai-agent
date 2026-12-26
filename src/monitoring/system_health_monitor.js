import { agentRegistry } from '../agents/agent_registry.js'
import { skillRegistry } from '../skills/registry.js'

const STATES = new Set(['WORKING', 'DEGRADED', 'FAILING', 'NOT_IMPLEMENTED', 'NOT_TESTED', 'BLOCKED'])
const TRANSIENT_STATES = new Set(['STARTING', 'CONNECTING', 'AUTHENTICATING', 'LOGGED_IN', 'SPAWNING', 'RECONNECTING', 'RECOVERING'])

export class SystemHealthMonitor {
  constructor({
    getBot = () => null,
    taskExecutor = null,
    memoryStore = null,
    intervalMs = 30_000,
    // Optional live providers. When absent the monitor falls back to the
    // legacy bot-entity heuristic so existing callers keep working.
    getConnectionSnapshot = null,
    getLockSnapshot = null,
    getTelegramStatus = null,
    getDatabaseStatus = null,
  } = {}) {
    this.getBot = getBot; this.taskExecutor = taskExecutor; this.memoryStore = memoryStore
    this.intervalMs = intervalMs; this.components = new Map(); this.timer = null; this.lastReport = null
    this.getConnectionSnapshot = getConnectionSnapshot
    this.getLockSnapshot = getLockSnapshot
    this.getTelegramStatus = getTelegramStatus
    this.getDatabaseStatus = getDatabaseStatus
  }
  check() {
    const bot = this.getBot(); const now = new Date().toISOString(); const report = { generatedAt: now, overall: 'WORKING', components: {}, agents: agentRegistry.listAgents().map((a) => ({ name: a.name, status: a.status === 'online' ? 'WORKING' : 'DEGRADED', lastActive: a.lastActive })) }
    const add = (name, status, details = {}) => { const s = STATES.has(status) ? status : 'NOT_TESTED'; const old = this.components.get(name); const failing = ['FAILING', 'BLOCKED'].includes(s); const entry = { name, status: s, checkedAt: now, lastSuccessfulTest: s === 'WORKING' ? now : old?.lastSuccessfulTest ?? null, failureCount: failing ? (old?.status === s ? old.failureCount ?? 0 : (old?.failureCount ?? 0) + 1) : old?.failureCount ?? 0, ...details }; this.components.set(name, entry); report.components[name] = entry; if (failing) report.overall = 'DEGRADED' }
    add('agents', report.agents.every((a) => a.status === 'WORKING') ? 'WORKING' : 'DEGRADED', { count: report.agents.length })

    // Connection truth comes from the lifecycle state machine, never from the
    // mere existence of a TCP socket. An established socket that has not
    // completed login + spawn is explicitly CONNECTED_BUT_NOT_READY.
    const connection = this.getConnectionSnapshot?.() ?? null
    let connectionStatus = bot?.entity ? 'WORKING' : 'NOT_TESTED'
    let connectionLabel = bot?.entity ? 'ONLINE' : 'OFFLINE'
    if (connection) {
      connectionLabel = connection.label ?? (connection.ready ? 'ONLINE' : 'OFFLINE')
      if (connection.state === 'ONLINE' && connection.ready) connectionStatus = 'WORKING'
      else if (connection.state === 'FAILED') connectionStatus = 'FAILING'
      else if (TRANSIENT_STATES.has(connection.state)) connectionStatus = 'DEGRADED'
      else connectionStatus = 'NOT_TESTED'
    } else if (bot?.entity) {
      connectionLabel = 'ONLINE'
    }
    report.minecraft = connection ? {
      pid: connection.pid,
      state: connection.state,
      label: connectionLabel,
      ready: Boolean(connection.ready),
      username: connection.username,
      server: connection.host && connection.port ? `${connection.host}:${connection.port}` : null,
      generation: connection.generation,
      loginVerified: connection.loginVerified,
      spawnVerified: connection.spawnVerified,
      lastLoginAt: connection.lastLoginAt,
      lastSpawnAt: connection.lastSpawnAt,
      lastServerEventAt: connection.lastServerEventAt,
      lastDisconnect: connection.lastDisconnect,
      reconnect: connection.reconnect,
    } : null
    add('minecraft_connection', connectionStatus, {
      username: connection?.username ?? bot?.username ?? null,
      label: connectionLabel,
      state: connection?.state ?? null,
      spawnVerified: connection?.spawnVerified ?? Boolean(bot?.entity),
      lastServerEventAt: connection?.lastServerEventAt ?? null,
      lastDisconnectReason: connection?.lastDisconnect?.reason ?? null,
      reconnect: connection?.reconnect ?? null,
    })
    add('world_perception', bot?.entity ? 'WORKING' : 'NOT_TESTED', { entityCount: bot?.entities ? Object.keys(bot.entities).length : null })
    add('navigation', bot?.pathfinder ? 'WORKING' : 'NOT_TESTED')
    add('task_executor', this.taskExecutor ? 'WORKING' : 'FAILING')
    const database = this.getDatabaseStatus?.() ?? null
    add('database', database ? (database.connected ? 'WORKING' : 'FAILING') : (this.memoryStore?.db ? 'WORKING' : 'NOT_TESTED'), database ?? {})
    if (this.getLockSnapshot) {
      const lock = this.getLockSnapshot()
      const { status: lockStatus = null, ...lockDetails } = lock ?? {}
      add('instance_lock', lock?.ownsLock ? 'WORKING' : 'FAILING', { ...lockDetails, lockStatus })
    }
    const deps = skillRegistry.validateDependencies(); add('skill_registry', deps.valid ? 'WORKING' : 'FAILING', { skillCount: skillRegistry.size, missingDependencies: deps.missing })
    const telegram = this.getTelegramStatus?.() ?? null
    add('telegram', telegram ? (telegram.connected ? 'WORKING' : telegram.configured ? 'DEGRADED' : 'NOT_TESTED') : 'NOT_TESTED', telegram ?? { limitation: 'Requires configured token, group, and reachable Telegram API' })
    add('model_providers', 'NOT_TESTED', { limitation: 'Requires configured provider and model call' })
    add('live_gameplay_suite', 'NOT_TESTED', { limitation: 'Requires a controlled Minecraft world' })
    this.lastReport = report; return report
  }
  start() { if (!this.timer) { this.check(); this.timer = setInterval(() => this.check(), this.intervalMs); this.timer.unref?.() } }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null }
  getReport() { return this.check() }
}
