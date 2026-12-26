import test from 'node:test'
import assert from 'node:assert/strict'
import { SystemHealthMonitor } from '../src/monitoring/system_health_monitor.js'

test('reports CONNECTED_BUT_NOT_READY when the socket is up but spawn is not verified', () => {
  const monitor = new SystemHealthMonitor({
    taskExecutor: {},
    memoryStore: { db: {} },
    getConnectionSnapshot: () => ({
      pid: 1234,
      state: 'LOGGED_IN',
      label: 'CONNECTED_BUT_NOT_READY',
      ready: false,
      username: 'newbee',
      host: '127.0.0.1',
      port: 58139,
      generation: 2,
      loginVerified: true,
      spawnVerified: false,
      lastLoginAt: '2026-01-01T00:00:00.000Z',
      lastSpawnAt: null,
      lastServerEventAt: '2026-01-01T00:00:00.000Z',
      lastDisconnect: null,
      reconnect: { attempts: 0, maxRetries: 5, scheduled: false },
    }),
    getLockSnapshot: () => ({ ownsLock: true, status: 'held', owner: { pid: 1234 } }),
    getTelegramStatus: () => ({ configured: true, connected: false }),
    getDatabaseStatus: () => ({ connected: true, host: '127.0.0.1' }),
  })
  const report = monitor.check()
  assert.equal(report.minecraft.label, 'CONNECTED_BUT_NOT_READY')
  assert.equal(report.minecraft.ready, false)
  assert.equal(report.components.minecraft_connection.status, 'DEGRADED')
  assert.equal(report.components.minecraft_connection.label, 'CONNECTED_BUT_NOT_READY')
  assert.equal(report.components.instance_lock.status, 'WORKING')
  assert.equal(report.components.database.status, 'WORKING')
})

test('reports ONLINE only when the lifecycle state machine says ready', () => {
  const monitor = new SystemHealthMonitor({
    getConnectionSnapshot: () => ({
      state: 'ONLINE',
      label: 'ONLINE',
      ready: true,
      spawnVerified: true,
      loginVerified: true,
      reconnect: { attempts: 0, maxRetries: 5, scheduled: false },
    }),
  })
  const report = monitor.check()
  assert.equal(report.minecraft.label, 'ONLINE')
  assert.equal(report.components.minecraft_connection.status, 'WORKING')
  assert.equal(report.components.minecraft_connection.spawnVerified, true)
})

test('health report never caches a stale ONLINE after disconnect', () => {
  let state = 'ONLINE'
  let ready = true
  const monitor = new SystemHealthMonitor({
    getConnectionSnapshot: () => ({ state, label: ready ? 'ONLINE' : 'OFFLINE', ready, spawnVerified: ready, reconnect: { attempts: 0, maxRetries: 5 } }),
  })
  assert.equal(monitor.getReport().components.minecraft_connection.status, 'WORKING')
  state = 'DISCONNECTED'
  ready = false
  const after = monitor.getReport()
  assert.equal(after.minecraft.label, 'OFFLINE')
  assert.equal(after.components.minecraft_connection.status, 'NOT_TESTED')
})

test('reports OFFLINE for disconnected and failed sessions', () => {
  const offline = new SystemHealthMonitor({
    getConnectionSnapshot: () => ({
      state: 'DISCONNECTED',
      label: 'OFFLINE',
      ready: false,
      spawnVerified: false,
      lastDisconnect: { reason: 'Server closed', category: 'SERVER_SHUTDOWN' },
      reconnect: { attempts: 1, maxRetries: 5, scheduled: true },
    }),
  }).check()
  assert.equal(offline.minecraft.label, 'OFFLINE')
  assert.equal(offline.components.minecraft_connection.status, 'NOT_TESTED')
  assert.equal(offline.components.minecraft_connection.lastDisconnectReason, 'Server closed')

  const failed = new SystemHealthMonitor({
    getConnectionSnapshot: () => ({
      state: 'FAILED',
      label: 'OFFLINE',
      ready: false,
      spawnVerified: false,
      reconnect: { attempts: 6, maxRetries: 5, scheduled: false },
    }),
  }).check()
  assert.equal(failed.components.minecraft_connection.status, 'FAILING')
  assert.equal(failed.overall, 'DEGRADED')
})
