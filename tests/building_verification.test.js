import test from 'node:test'
import assert from 'node:assert/strict'
import { skillRegistry } from '../src/skills/registry.js'
import '../src/skills/index.js'

test('feature house verification requires the built structure, door, windows, and bed', () => {
  const origin = { x: 10, y: 64, z: 10 }
  const blocks = new Map()
  const put = (x, y, z, name) => blocks.set(`${x},${y},${z}`, { name })

  for (let x = 0; x < 5; x += 1) {
    for (let z = 0; z < 5; z += 1) {
      put(origin.x + x, origin.y, origin.z + z, 'oak_planks')
      put(origin.x + x, origin.y + 4, origin.z + z, 'oak_planks')
    }
  }
  for (let y = 1; y <= 3; y += 1) {
    for (let x = 0; x < 5; x += 1) {
      for (let z = 0; z < 5; z += 1) {
        const perimeter = x === 0 || x === 4 || z === 0 || z === 4
        const door = z === 0 && x === 2 && y <= 2
        const window = y === 2 && ((z === 0 && (x === 1 || x === 3)) || ((x === 0 || x === 4) && z === 2))
        if (perimeter && !door && !window) put(origin.x + x, origin.y + y, origin.z + z, 'oak_planks')
      }
    }
  }
  put(origin.x + 2, origin.y + 1, origin.z, 'oak_door')
  for (const [x, z] of [[1, 0], [3, 0], [0, 2], [4, 2]]) put(origin.x + x, origin.y + 2, origin.z + z, 'glass_pane')
  put(origin.x + 2, origin.y + 1, origin.z + 2, 'red_bed')
  put(origin.x + 3, origin.y + 1, origin.z + 2, 'red_bed')

  const bot = { blockAt: (position) => blocks.get(`${position.x},${position.y},${position.z}`) }
  const verify = skillRegistry.get('build_small_house').verify
  const args = { material: 'oak_planks', includeDoor: true, includeWindows: true, includeBed: true }
  const result = {
    origin,
    doorBlockName: 'oak_door',
    windowBlockName: 'glass_pane',
    bedBlockName: 'red_bed',
  }

  assert.deepEqual(verify(bot, args, result), { valid: true })
  blocks.delete(`${origin.x + 3},${origin.y + 1},${origin.z + 2}`)
  assert.equal(verify(bot, args, result).valid, false)
})

test('requested house features fail explicitly when their materials are unavailable', async () => {
  const skill = skillRegistry.get('build_small_house')
  const result = await skill.execute({
    inventory: { items: () => [] },
    entity: { position: { x: 0, y: 64, z: 0 } },
  }, { includeDoor: true, includeWindows: true, includeBed: true }, {})
  assert.equal(result.success, false)
  assert.equal(result.failureClass, 'MISSING_RESOURCE')
  assert.match(result.error, /wooden door.*glass panes.*bed/)
})
