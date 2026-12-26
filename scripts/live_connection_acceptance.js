import { fork, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { config } from '../src/config/config.js'

const projectDir = process.cwd()
const lockPath = path.resolve('data', 'minecraft-ai-squad.lock')
const results = []
const entries = []

function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  } catch {
    return null
  }
}

// Simulate a previous crash before the child starts so startup must recover a
// stale lock. The PID is intentionally not running.
if (!readLock()) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, JSON.stringify({
    appName: 'minecraft-ai-squad',
    ownershipId: randomUUID(),
    pid: 999_999,
    processStartTime: new Date(0).toISOString(),
    commandLine: 'node src/index.js',
    projectDir,
    createdAt: new Date().toISOString(),
    lockVersion: 1,
  }, null, 2))
}

const child = fork(path.join(projectDir, 'src', 'index.js'), [], {
  cwd: projectDir,
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  env: { ...process.env },
})

const ackQueues = new Map()
child.on('message', (message) => {
  const queue = ackQueues.get(message?.type)
  if (queue?.length) queue.shift()(message)
})

function request(type, payload = {}, timeoutMs = 8_000) {
  const responseType = type === 'objective' ? 'objective-ack' : type === 'disconnect' ? 'disconnect-ack' : type
  return new Promise((resolve, reject) => {
    const queue = ackQueues.get(responseType) ?? []
    ackQueues.set(responseType, queue)
    const timer = setTimeout(() => reject(new Error(`${type} request timed out`)), timeoutMs)
    queue.push((message) => {
      clearTimeout(timer)
      resolve(message)
    })
    child.send({ type, ...payload })
  })
}

function handleLine(line) {
  const text = String(line).trim()
  if (!text) return
  try {
    entries.push(JSON.parse(text))
  } catch {
    entries.push({ msg: text })
  }
}

child.stdout.on('data', (chunk) => String(chunk).split(/\r?\n/).forEach(handleLine))
child.stderr.on('data', (chunk) => String(chunk).split(/\r?\n/).forEach(handleLine))

async function waitFor(predicate, description, timeoutMs = 60_000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const match = entries.find(predicate)
    if (match) return match
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

let exitResult = null
const exitPromise = new Promise((resolve) => {
  child.on('exit', (code, signal) => {
    exitResult = { code, signal }
    resolve(exitResult)
  })
})

async function main() {
  const staleLock = readLock()
  record('Stale lock detected before startup', Boolean(staleLock), staleLock ? `owner pid ${staleLock.pid}` : 'none')

  const online = await waitFor((entry) => entry.msg === 'Minecraft player spawn verified', 'spawn verification', 90_000)
  record('Minecraft login verified', entries.some((entry) => entry.to === 'LOGGED_IN'), 'state machine reached LOGGED_IN')
  record('Minecraft spawn verified', Boolean(online.entity || online.position), `${online.username}`)

  const lock = readLock()
  record('Lock owned by this process', lock?.pid === child.pid && Boolean(lock?.ownershipId), `pid ${lock?.pid}`)
  record('Stale lock recovered automatically', staleLock?.pid !== child.pid && lock?.pid === child.pid, `old pid ${staleLock?.pid} -> ${lock?.pid}`)

  const status = await request('status')
  record('IPC health reports ONLINE', status.connection?.state === 'ONLINE' && status.connection?.ready === true)
  record('IPC health reports spawn verified', status.connection?.spawnVerified === true && status.connection?.loginVerified === true)
  record('IPC health reports MySQL connectivity', status.databaseConnected === true)
  record('IPC health reports lock ownership', status.lock?.ownsLock === true && status.lock?.status === 'held')
  record('Exactly one bot connection exists', status.botCount === 1, `bots=${status.botCount}`)

  const second = spawnSync(process.execPath, ['src/index.js'], {
    cwd: projectDir,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env },
  })
  const secondOutput = `${second.stdout ?? ''}${second.stderr ?? ''}`
  record('Second instance refused to start', second.status === 1 && /Refusing to start/.test(secondOutput), `exit ${second.status}`)
  record('Second instance did not replace the live lock', readLock()?.ownershipId === lock?.ownershipId)

  // Phase 12.9-10: owner-equivalent objective through the local control channel.
  const instruction = process.env.LIVE_CONNECTION_INSTRUCTION ?? 'explore 64 blocks'
  const objective = await request('objective', { instruction }, 30_000)
  record('Objective accepted', Boolean(objective.taskId) && !objective.error, objective.taskId ? `#${objective.taskId.slice(0, 8)}` : objective.error)
  let before = await request('status')
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const tracked = before.task?.activeTask?.id === objective.taskId
      || (before.task?.pausedObjectives ?? []).some((entry) => entry.id === objective.taskId)
    if (tracked) break
    await delay(500)
    before = await request('status')
  }
  const trackedBefore = before.task?.activeTask?.id === objective.taskId
    || (before.task?.pausedObjectives ?? []).some((entry) => entry.id === objective.taskId)
  record('Objective tracked before disconnect', trackedBefore, before.task?.activeTask?.instruction ?? instruction)

  // Phase 12.11-13: controlled socket loss, checkpoint capture, single reconnect.
  const accepted = await request('disconnect', { reason: 'LIVE_ACCEPTANCE_DISCONNECT' }, 5_000)
  record('Controlled disconnect accepted', accepted.accepted === true)
  const disconnect = await waitFor(
    (entry) => entry.msg === 'Minecraft disconnected' && entry.generation === 1,
    'disconnect detection',
    15_000,
  )
  record('Disconnect detected with real reason', true, `${disconnect.reason} [${disconnect.category}]`)
  record('Bot marked OFFLINE (no false ONLINE)', (await request('status')).connection?.state !== 'ONLINE')
  const shortId = objective.taskId?.slice(0, 8) ?? ''
  const pausedLog = await waitFor(
    (entry) => entry.component === 'TaskExecutor' && /\[PAUSED\]/.test(entry.update ?? '') && entry.update.includes(shortId),
    'task checkpoint pause',
    10_000,
  ).catch(() => null)
  const pausedStatus = await request('status')
  const checkpoint = (pausedStatus.task?.pausedObjectives ?? []).some((entry) => entry.id === objective.taskId)
  record('Task checkpoint saved on disconnect', Boolean(pausedLog) || checkpoint, pausedLog?.update ?? 'owner objective retained in paused checkpoints')

  // Phase 12.14-17: single reconnect generation, verified login+spawn, resume.
  const recovered = await waitFor(
    (entry) => entry.msg === 'Minecraft player spawn verified' && entry.generation >= 2,
    'reconnect spawn verification',
    90_000,
  )
  record('Reconnect + login + spawn verified', true, `generation ${recovered.generation}`)
  const after = await request('status')
  record('Single connection after recovery', after.botCount === 1 && after.connection?.state === 'ONLINE', `bots=${after.botCount} gen=${after.connection?.generation}`)
  record('Lock remained owned by the same process', readLock()?.ownershipId === lock?.ownershipId)

  const resumed = await waitFor(
    (entry) => entry.component === 'TaskExecutor' && /\[RESUMED\]/.test(entry.update ?? '') && entry.update.includes(shortId),
    'objective resume',
    45_000,
  ).catch(() => null)
  record(
    'Previous objective resumed after recovery',
    Boolean(resumed),
    resumed ? resumed.update : 'not resumed yet (safety gate may hold while hostiles are near)',
  )

  // Phase 12.18-20: graceful shutdown through the parent IPC channel.
  child.send({ type: 'shutdown', reason: 'LIVE_ACCEPTANCE', exitCode: 0 })
  const exited = await Promise.race([exitPromise, delay(30_000).then(() => null)])
  record('Graceful shutdown exited 0', exited?.code === 0, exited ? `code ${exited.code}` : 'timed out')
  record('Lock released on shutdown', !fs.existsSync(lockPath))
}

main()
  .catch((error) => {
    record('Live acceptance completed without harness error', false, error.message)
  })
  .finally(async () => {
    if (!exitResult) {
      try { child.send({ type: 'shutdown', reason: 'HARNESS_CLEANUP', exitCode: 1 }) } catch { /* gone */ }
      await Promise.race([exitPromise, delay(8_000)])
    }
    if (!exitResult) {
      try { child.kill() } catch { /* ignore */ }
      await Promise.race([exitPromise, delay(3_000)])
    }
    const failed = results.filter((result) => !result.ok)
    console.log(`\n${results.length - failed.length}/${results.length} live checks passed`)
    if (failed.length) {
      console.log('\nConnection-related log tail:')
      const relevant = entries.filter((entry) =>
        entry.component === 'MinecraftSupervisor' ||
        entry.component === 'TaskExecutor' ||
        entry.component === 'InstanceLock' ||
        entry.component === 'ShutdownCoordinator')
      for (const entry of relevant.slice(-25)) console.log(JSON.stringify(entry))
      process.exitCode = 1
    }
  })
