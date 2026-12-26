import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { MinecraftSupervisor } from '../src/integrations/minecraft_supervisor.js'

function fakeBotFactory(bots) {
  return () => {
    const bot = new EventEmitter()
    bot.quit = () => { bot.quitCalled = true; bot.emit('end', 'quit') }
    bot.end = () => bot.emit('end', 'socketClosed')
    bot.entity = null
    bot.player = null
    bot.chat = () => {}
    bots.push(bot)
    return bot
  }
}

function spawned(bot) {
  bot.entity = { position: { x: 1, y: 64, z: 2 } }
  bot.player = { username: 'test' }
  bot.emit('spawn')
}

const fast = {
  baseDelayMs: 1,
  maxDelayMs: 2,
  jitterRatio: 0,
  spawnTimeoutMs: 5_000,
}

test('ONLINE is only reported after login and a verified spawn', () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test', host: 'localhost', port: 25565 }, () => {}, {
    ...fast,
    botFactory: fakeBotFactory(bots),
  }).start()

  assert.equal(supervisor.state, 'CONNECTING')
  assert.equal(supervisor.label, 'CONNECTING')

  bots[0].emit('login')
  assert.equal(supervisor.state, 'LOGGED_IN')
  assert.equal(supervisor.label, 'CONNECTED_BUT_NOT_READY')
  assert.equal(supervisor.snapshot().spawnVerified, false)

  spawned(bots[0])
  assert.equal(supervisor.state, 'ONLINE')
  assert.equal(supervisor.label, 'ONLINE')
  assert.equal(supervisor.isOnline, true)
  assert.equal(supervisor.snapshot().spawnVerified, true)
  assert.equal(supervisor.snapshot().loginVerified, true)
  supervisor.stop()
  assert.equal(bots[0].quitCalled, true)
})

test('a spawn received before login is not treated as an online connection', () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    botFactory: fakeBotFactory(bots),
  }).start()
  spawned(bots[0])
  assert.equal(supervisor.isOnline, false)
  assert.equal(supervisor.snapshot().loginVerified, false)
  bots[0].emit('login')
  assert.equal(supervisor.isOnline, false)
  spawned(bots[0])
  assert.equal(supervisor.isOnline, true)
  supervisor.stop()
})

test('a spawn without a player entity does not mark the bot ONLINE', () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    botFactory: fakeBotFactory(bots),
  }).start()
  bots[0].emit('login')
  bots[0].emit('spawn') // no bot.entity yet
  assert.equal(supervisor.state, 'LOGGED_IN')
  assert.equal(supervisor.isOnline, false)
  supervisor.stop()
})

test('duplicate end events schedule exactly one reconnect', async () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    maxRetries: 2,
    botFactory: fakeBotFactory(bots),
  }).start()
  bots[0].emit('end', 'socketClosed')
  bots[0].emit('end', 'socketClosed')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(bots.length, 2)
  assert.equal(supervisor.snapshot().reconnect.attempts, 1)
  supervisor.stop()
})

test('events from a stale connection generation are ignored', async () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    maxRetries: 2,
    botFactory: fakeBotFactory(bots),
  }).start()
  bots[0].emit('login')
  spawned(bots[0])
  assert.equal(supervisor.state, 'ONLINE')

  bots[0].emit('end', 'socketClosed')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(bots.length, 2)

  // The old socket must not be able to mark the new connection online.
  spawned(bots[0])
  assert.equal(supervisor.state, 'CONNECTING')
  bots[1].emit('login')
  spawned(bots[1])
  assert.equal(supervisor.state, 'ONLINE')
  supervisor.stop()
})

test('reconnects then stops at the configured retry limit and reports failure', async () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    maxRetries: 1,
    botFactory: fakeBotFactory(bots),
  }).start()
  const events = []
  supervisor.on('exhausted', (detail) => events.push(detail))

  bots[0].emit('end', 'socketClosed')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(bots.length, 2)

  bots[1].emit('end', 'socketClosed')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(bots.length, 2)
  assert.equal(supervisor.state, 'FAILED')
  assert.equal(events.length, 1)
  assert.equal(events[0].attempts, 2)
  assert.equal(events[0].maxRetries, 1)
  supervisor.stop()
})

test('intentional stop cancels pending reconnects and never calls the factory again', async () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    maxRetries: 5,
    botFactory: fakeBotFactory(bots),
  }).start()
  bots[0].emit('end', 'socketClosed')
  supervisor.stop('owner shutdown')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(bots.length, 1)
  assert.equal(supervisor.state, 'STOPPED')
  // The socket already ended before stop(), so there is nothing left to quit;
  // what matters is that no second connection was created.
  assert.equal(bots[0].quitCalled, undefined)
})

test('captures a kick reason and classifies duplicate login', async () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    maxRetries: 1,
    botFactory: fakeBotFactory(bots),
  }).start()
  const disconnects = []
  supervisor.on('disconnect', (detail) => disconnects.push(detail))

  bots[0].emit('kicked', { text: 'You logged in from another location' })
  bots[0].emit('end', 'kicked')
  await new Promise((resolve) => setTimeout(resolve, 5))

  assert.equal(disconnects.length, 1)
  assert.match(disconnects[0].reason, /another location/)
  assert.equal(disconnects[0].category, 'DUPLICATE_LOGIN')
  assert.equal(disconnects[0].willRetry, true)
  supervisor.stop()
})

test('a connection that never spawns is recycled after the spawn timeout', async () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    spawnTimeoutMs: 10,
    maxRetries: 1,
    botFactory: fakeBotFactory(bots),
  }).start()
  const disconnects = []
  supervisor.on('disconnect', (detail) => disconnects.push(detail))

  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(disconnects.length >= 1, true)
  assert.equal(disconnects[0].category, 'SPAWN_TIMEOUT')
  assert.equal(bots.length, 2)
  supervisor.stop()
})

test('a pre-login spawn does not cancel the login and spawn timeout', async () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    spawnTimeoutMs: 10,
    maxRetries: 1,
    botFactory: fakeBotFactory(bots),
  }).start()
  const disconnects = []
  supervisor.on('disconnect', (detail) => disconnects.push(detail))

  spawned(bots[0])
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(bots.length, 2)
  assert.equal(disconnects[0]?.category, 'SPAWN_TIMEOUT')
  assert.equal(supervisor.snapshot().spawnVerified, false)
  supervisor.stop()
})

test('controlled drop reconnects through the same state machine', async () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, () => {}, {
    ...fast,
    maxRetries: 2,
    botFactory: fakeBotFactory(bots),
  }).start()
  bots[0].emit('login')
  spawned(bots[0])
  assert.equal(supervisor.state, 'ONLINE')

  assert.equal(supervisor.dropConnection('test drop'), true)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(bots.length, 2)
  assert.equal(supervisor.state, 'CONNECTING')
  bots[1].emit('login')
  spawned(bots[1])
  assert.equal(supervisor.state, 'ONLINE')
  assert.equal(supervisor.snapshot().generation, 2)
  supervisor.stop()
})

test('snapshot exposes connection truth for diagnostics', () => {
  const bots = []
  const supervisor = new MinecraftSupervisor({ username: 'test', host: '127.0.0.1', port: 58139 }, () => {}, {
    ...fast,
    botFactory: fakeBotFactory(bots),
  }).start()
  bots[0].emit('login')
  spawned(bots[0])
  const snapshot = supervisor.snapshot()
  assert.equal(snapshot.pid, process.pid)
  assert.equal(snapshot.state, 'ONLINE')
  assert.equal(snapshot.host, '127.0.0.1')
  assert.equal(snapshot.port, 58139)
  assert.equal(snapshot.generation, 1)
  assert.equal(typeof snapshot.lastSpawnAt, 'string')
  assert.deepEqual(snapshot.position, { x: 1, y: 64, z: 2 })
  assert.equal(snapshot.lastDisconnect, null)
  supervisor.stop()
})

test('chat callbacks are accepted only from the current verified connection', async () => {
  const bots = []
  const chatCallbacks = []
  const delivered = []
  const supervisor = new MinecraftSupervisor({ username: 'test' }, (...args) => delivered.push(args), {
    ...fast,
    maxRetries: 2,
    botFactory: (config, onChat) => {
      const bot = fakeBotFactory(bots)()
      chatCallbacks.push(onChat)
      return bot
    },
  }).start()

  chatCallbacks[0]('Owner', 'build a house', bots[0])
  assert.equal(delivered.length, 0)
  bots[0].emit('login')
  spawned(bots[0])
  chatCallbacks[0]('Owner', 'build a house', bots[0])
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(delivered.length, 1)

  bots[0].emit('end', 'socketClosed')
  chatCallbacks[0]('Owner', 'build another house', bots[0])
  assert.equal(delivered.length, 1)
  supervisor.stop()
})
