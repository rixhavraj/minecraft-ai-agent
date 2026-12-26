import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { logger } from '../utils/logger.js'

const APP_NAME = 'minecraft-ai-squad'
const log = logger.child({ component: 'InstanceLock' })

/**
 * Windows/POSIX process probe.
 *
 * process.kill(pid, 0) alone is NOT sufficient:
 *  - EPERM means the process exists but is not ours (never treat as dead);
 *  - PIDs are reused, so the start time must match the lock metadata.
 */
export function probeProcess(pid, { platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false, reason: 'invalid-pid' }

  let alive = true
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code === 'EPERM') {
      alive = true // exists, owned by another user
    } else if (error.code === 'ESRCH') {
      return { alive: false, reason: 'no-such-process' }
    } else {
      return { alive: false, reason: error.code ?? 'probe-failed' }
    }
  }
  if (!alive) return { alive: false }

  const details = platform === 'win32' ? probeWindows(pid) : probePosix(pid)
  return { alive: true, ...details }
}

function probeWindows(pid) {
  try {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { [pscustomobject]@{ creationDate = $p.CreationDate; commandLine = $p.CommandLine } | ConvertTo-Json -Compress }`
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    }).trim()
    if (!output) return { startTime: null, commandLine: null }
    const parsed = JSON.parse(output)
    return { startTime: normalizeDate(parsed.creationDate), commandLine: parsed.commandLine ?? null }
  } catch {
    return { startTime: null, commandLine: null }
  }
}

function probePosix(pid) {
  try {
    if (fs.existsSync(`/proc/${pid}/stat`)) {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      // Field 22 (1-based) is starttime in clock ticks since boot.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return { startTime: `proc:${fields[19]}`, commandLine: null }
    }
    const lstart = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim()
    return { startTime: normalizeDate(lstart), commandLine: null }
  } catch {
    return { startTime: null, commandLine: null }
  }
}

function toEpoch(value) {
  if (!value) return null
  const text = String(value)
  const microsoftDate = /^\/Date\((-?\d+)\)\/$/.exec(text)
  if (microsoftDate) return Number(microsoftDate[1])
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeDate(value) {
  if (!value) return null
  const epoch = toEpoch(value)
  return epoch != null ? new Date(epoch).toISOString() : String(value)
}

function sameStartTime(first, second) {
  if (!first || !second) return null
  const a = toEpoch(first)
  const b = toEpoch(second)
  if (a != null && b != null) return Math.abs(a - b) <= 2_000
  return String(first) === String(second)
}

/**
 * Atomic, ownership-verified single-instance lock.
 *
 * Guarantees:
 *  - `open(..., 'wx')` is the only creation primitive (atomic on Windows/NTFS);
 *  - a stale lock is quarantined with an atomic rename, never blindly unlinked;
 *  - a lock is only released by the process holding its ownership token;
 *  - PID reuse is detected via process start time;
 *  - a foreign application's live lock is never removed.
 */
export class InstanceLock {
  constructor({
    lockPath,
    appName = APP_NAME,
    projectDir = process.cwd(),
    commandLine = process.argv.join(' '),
    probe = (pid) => probeProcess(pid),
    pid = process.pid,
    now = Date.now,
    maxAttempts = 4,
  } = {}) {
    if (!lockPath) throw new Error('lockPath is required')
    this.lockPath = path.resolve(lockPath)
    this.quarantinePath = `${this.lockPath}.quarantine`
    this.appName = appName
    this.projectDir = projectDir
    this.commandLine = commandLine
    this.probe = probe
    this.pid = pid
    this.now = now
    this.maxAttempts = maxAttempts
    this.metadata = null
    this.exitHook = null
  }

  buildMetadata() {
    const probed = this.probe(this.pid)
    return {
      appName: this.appName,
      ownershipId: randomUUID(),
      pid: this.pid,
      processStartTime: probed?.startTime ?? null,
      commandLine: probed?.commandLine ?? this.commandLine,
      projectDir: this.projectDir,
      hostname: os.hostname(),
      createdAt: new Date(this.now()).toISOString(),
      lockVersion: 1,
    }
  }

  read() {
    let raw
    let mtimeMs = null
    try {
      raw = fs.readFileSync(this.lockPath, 'utf8')
      mtimeMs = fs.statSync(this.lockPath).mtimeMs
    } catch (error) {
      if (error.code === 'ENOENT') return { status: 'free' }
      return { status: 'invalid', error: error.message, mtimeMs }
    }

    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { status: 'invalid', raw: null, mtimeMs }
    }
    if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.pid)) {
      return { status: 'invalid', raw, mtimeMs }
    }

    const probed = this.probe(parsed.pid)
    if (!probed?.alive) {
      return { status: 'stale', metadata: parsed, owner: probed, reason: probed?.reason ?? 'dead-process' }
    }
    if (parsed.appName && parsed.appName !== this.appName) {
      return { status: 'foreign', metadata: parsed, owner: probed, reason: 'app-name-mismatch' }
    }
    const sameStart = sameStartTime(parsed.processStartTime, probed.startTime)
    // sameStart === null when the platform cannot report it; PID liveness is
    // then the only signal, so the lock must be treated as held.
    if (sameStart === false) {
      return { status: 'stale', metadata: parsed, owner: probed, reason: 'pid-reused' }
    }
    if (typeof parsed.ownershipId !== 'string' || !parsed.ownershipId) {
      // Legacy lock from a previous version: it has no ownership token, but
      // its owner PID is alive, so it must still be respected.
      return { status: 'held', metadata: parsed, owner: probed, reason: 'legacy-lock-without-token' }
    }
    return { status: 'held', metadata: parsed, owner: probed }
  }

  acquire() {
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true })
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const metadata = this.buildMetadata()
      try {
        const fd = fs.openSync(this.lockPath, 'wx')
        try {
          fs.writeFileSync(fd, JSON.stringify(metadata, null, 2))
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        this.metadata = metadata
        this.#registerExitHook()
        log.info({ lockPath: this.lockPath, pid: metadata.pid }, 'Instance lock acquired')
        return { acquired: true, metadata, attempts: attempt }
      } catch (error) {
        if (error.code !== 'EEXIST') {
          return { acquired: false, reason: 'lock-io-error', error: error.message }
        }
      }

      const inspected = this.read()
      if (inspected.status === 'held' || inspected.status === 'foreign') {
        return {
          acquired: false,
          reason: inspected.status,
          owner: inspected.metadata,
          detail: inspected.reason ?? null,
          attempts: attempt,
        }
      }
      if (inspected.status === 'invalid') {
        // A lock that was created milliseconds ago may still be mid-write.
        // Never quarantine a file that could belong to a live starter.
        const ageMs = Number.isFinite(inspected.mtimeMs) ? this.now() - inspected.mtimeMs : Infinity
        if (ageMs < 5_000) {
          return { acquired: false, reason: 'lock-initializing', attempts: attempt }
        }
        // Corrupt lock: quarantine it like a stale one, but only via rename.
        if (!this.#quarantine(null)) continue
      } else if (inspected.status === 'stale') {
        if (!this.#quarantine(inspected.metadata)) continue
      }
    }
    return { acquired: false, reason: 'concurrent-startup-race' }
  }

  #quarantine(expectedMetadata) {
    const quarantinePath = `${this.lockPath}.${randomUUID()}.stale`
    try {
      fs.renameSync(this.lockPath, quarantinePath)
    } catch (error) {
      // Another starter moved it first; retry acquisition and let the winner win.
      if (error.code === 'ENOENT') return true
      log.warn({ err: error.message, lockPath: this.lockPath }, 'Could not quarantine stale lock')
      return false
    }
    // Verify we moved the exact stale lock we inspected, not a fresh live one
    // created between read and rename.
    let moved = null
    try {
      moved = JSON.parse(fs.readFileSync(quarantinePath, 'utf8'))
    } catch {
      moved = null
    }
    const matches = !expectedMetadata || !moved || moved.ownershipId === expectedMetadata.ownershipId
    if (!matches) {
      try {
        if (!fs.existsSync(this.lockPath)) fs.renameSync(quarantinePath, this.lockPath)
      } catch { /* best effort restore */ }
      log.warn({ lockPath: this.lockPath }, 'Refused to remove a lock that changed ownership during recovery')
      return false
    }
    try { fs.unlinkSync(quarantinePath) } catch { /* already gone */ }
    log.warn({ lockPath: this.lockPath, previousOwner: expectedMetadata?.pid ?? null, reason: expectedMetadata ? 'stale-owner' : 'corrupt-file' }, 'Recovered stale instance lock')
    return true
  }

  release() {
    if (!this.metadata) return false
    let current
    try {
      current = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.metadata = null
        return true
      }
      log.warn({ err: error.message, lockPath: this.lockPath }, 'Could not read lock during release')
      return false
    }
    // The ownership token uniquely identifies this acquisition; a matching
    // token means this process is the only legitimate releaser.
    if (!current || current.ownershipId !== this.metadata.ownershipId) {
      log.warn({ lockPath: this.lockPath }, 'Refusing to release a lock owned by another process')
      return false
    }
    try {
      fs.unlinkSync(this.lockPath)
      this.metadata = null
      log.info({ lockPath: this.lockPath }, 'Instance lock released')
      return true
    } catch (error) {
      log.warn({ err: error.message, lockPath: this.lockPath }, 'Could not release instance lock')
      return false
    }
  }

  ownsLock() {
    if (!this.metadata) return false
    // Token comparison only: ownership checks run on every health request and
    // must not probe the OS.
    try {
      const current = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'))
      return current?.ownershipId === this.metadata.ownershipId
    } catch {
      return false
    }
  }

  describe() {
    // Diagnostics must never spawn a process probe: this is called by health
    // and status endpoints and must stay fast and non-blocking.
    let metadata = this.metadata
    if (!metadata) {
      try { metadata = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) } catch { metadata = null }
    }
    const ownsLock = this.ownsLock()
    return {
      lockPath: this.lockPath,
      appName: this.appName,
      pid: this.pid,
      ownsLock,
      status: metadata ? (ownsLock ? 'held' : 'not-owned') : 'free',
      owner: metadata,
      detail: null,
    }
  }

  #registerExitHook() {
    if (this.exitHook) return
    this.exitHook = () => {
      try { this.release() } catch { /* never throw during exit */ }
    }
    process.once('exit', this.exitHook)
  }
}
