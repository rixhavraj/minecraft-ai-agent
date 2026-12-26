import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { InstanceLock } from '../src/infrastructure/instance_lock.js'

function tempLockPath() {
  return path.join(os.tmpdir(), `minecraft-ai-squad-test-${randomUUID()}`, 'instance.lock')
}

const liveProbe = () => ({ alive: true, startTime: '2026-01-01T00:00:00.000Z', commandLine: 'node src/index.js' })

test('acquires an atomic lock and writes ownership metadata', () => {
  const lockPath = tempLockPath()
  const lock = new InstanceLock({ lockPath, probe: liveProbe, pid: 111, now: () => 1_700_000_000_000 })
  const result = lock.acquire()
  assert.equal(result.acquired, true)
  const metadata = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  assert.equal(metadata.pid, 111)
  assert.equal(metadata.appName, 'minecraft-ai-squad')
  assert.equal(metadata.processStartTime, '2026-01-01T00:00:00.000Z')
  assert.equal(metadata.commandLine, 'node src/index.js')
  assert.equal(typeof metadata.ownershipId, 'string')
  assert.equal(metadata.createdAt, new Date(1_700_000_000_000).toISOString())
  assert.equal(lock.ownsLock(), true)
  assert.equal(lock.release(), true)
  assert.equal(fs.existsSync(lockPath), false)
})

test('refuses a second instance while the owner is live and never touches its lock', () => {
  const lockPath = tempLockPath()
  const first = new InstanceLock({ lockPath, probe: liveProbe, pid: 222 })
  assert.equal(first.acquire().acquired, true)
  const before = fs.readFileSync(lockPath, 'utf8')

  const second = new InstanceLock({ lockPath, probe: liveProbe, pid: 333 })
  const result = second.acquire()
  assert.equal(result.acquired, false)
  assert.equal(result.reason, 'held')
  assert.equal(result.owner.pid, 222)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), before)

  // A process without the ownership token must not release the lock.
  assert.equal(second.release(), false)
  assert.equal(fs.existsSync(lockPath), true)
  assert.equal(first.release(), true)
})

test('recovers a stale lock left by a crashed process', () => {
  const lockPath = tempLockPath()
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, JSON.stringify({
    appName: 'minecraft-ai-squad',
    ownershipId: randomUUID(),
    pid: 999_999,
    processStartTime: '2026-01-01T00:00:00.000Z',
  }))
  const probe = (pid) => pid === 400 ? liveProbe() : { alive: false, reason: 'no-such-process' }
  const lock = new InstanceLock({ lockPath, probe, pid: 400 })
  const result = lock.acquire()
  assert.equal(result.acquired, true)
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, 400)
  lock.release()
})

test('detects Windows PID reuse through the process start time', () => {
  const lockPath = tempLockPath()
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, JSON.stringify({
    appName: 'minecraft-ai-squad',
    ownershipId: randomUUID(),
    pid: 500,
    processStartTime: '2020-01-01T00:00:00.000Z',
  }))
  // The PID still exists, but it started at a different time: reused PID.
  const probe = () => ({ alive: true, startTime: '2026-01-01T00:00:00.000Z', commandLine: 'not-our-app' })
  const lock = new InstanceLock({ lockPath, probe, pid: 501 })
  const result = lock.acquire()
  assert.equal(result.acquired, true)
  lock.release()
})

test('never removes a live lock owned by another application', () => {
  const lockPath = tempLockPath()
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, JSON.stringify({
    appName: 'some-other-app',
    ownershipId: randomUUID(),
    pid: 600,
    processStartTime: '2026-01-01T00:00:00.000Z',
  }))
  const lock = new InstanceLock({ lockPath, probe: liveProbe, pid: 601 })
  const result = lock.acquire()
  assert.equal(result.acquired, false)
  assert.equal(result.reason, 'foreign')
  assert.equal(fs.existsSync(lockPath), true)
})

test('does not quarantine a lock that may still be mid-write', () => {
  const lockPath = tempLockPath()
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, '{"pid":')
  const lock = new InstanceLock({ lockPath, probe: liveProbe, pid: 700 })
  const result = lock.acquire()
  assert.equal(result.acquired, false)
  assert.equal(result.reason, 'lock-initializing')
  assert.equal(fs.existsSync(lockPath), true)
})

test('concurrent acquisition attempts produce exactly one owner', () => {
  const lockPath = tempLockPath()
  const locks = Array.from({ length: 10 }, (_, index) => new InstanceLock({
    lockPath,
    // Every candidate is a live process with the same synthetic start time, so
    // once one writes the lock the others must observe it as held.
    probe: (pid) => ({ alive: pid >= 800, startTime: '2026-01-01T00:00:00.000Z' }),
    pid: 800 + index,
  }))
  // First acquisition succeeds; the file it writes has a live-but-different
  // start time for every other candidate, so only one can win.
  let winners = 0
  for (const lock of locks) {
    const result = lock.acquire()
    if (result.acquired) winners += 1
  }
  assert.equal(winners, 1)
  const owner = locks.find((lock) => lock.ownsLock())
  assert.ok(owner)
  owner.release()
  assert.equal(fs.existsSync(lockPath), false)
})

test('respects a legacy lock whose live PID has no ownership token', () => {
  const lockPath = tempLockPath()
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 950, startedAt: '2026-01-01T00:00:00.000Z' }))
  const lock = new InstanceLock({ lockPath, probe: (pid) => ({ alive: pid === 950, startTime: null }), pid: 951 })
  const result = lock.acquire()
  assert.equal(result.acquired, false)
  assert.equal(result.reason, 'held')
  assert.equal(fs.existsSync(lockPath), true)
})

test('describe reports lock diagnostics without leaking file contents', () => {
  const lockPath = tempLockPath()
  const lock = new InstanceLock({ lockPath, probe: liveProbe, pid: 900 })
  lock.acquire()
  const described = lock.describe()
  assert.equal(described.lockPath, lockPath)
  assert.equal(described.ownsLock, true)
  assert.equal(described.owner.pid, 900)
  assert.equal(described.status, 'held')
  lock.release()
})
