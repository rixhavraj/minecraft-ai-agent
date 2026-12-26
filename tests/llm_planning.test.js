import test from 'node:test'
import assert from 'node:assert/strict'
import { LanguageEngine } from '../src/nlp/languageEngine.js'
import { askModel, createProviderCandidates } from '../src/integrations/providers.js'
import { parseConfig } from '../src/config/config.js'

test('default provider configuration supports OpenRouter free with Ollama fallback', () => {
  const providers = parseConfig({}).providers
  assert.equal(providers.openRouterModel, 'openrouter/free')
  assert.deepEqual(providers.providerOrder, ['openrouter', 'ollama'])
  const candidates = createProviderCandidates(providers)
  assert.deepEqual(candidates.map(({ provider }) => provider), ['openrouter', 'ollama'])
  assert.equal(candidates[1].model, providers.ollamaModel)
})

test('structured model interpretation is schema-validated and cannot choose executable skills', async () => {
  const engine = new LanguageEngine({
    model: async () => ({
      summary: 'Gather wood while avoiding caves',
      objectives: [{
        description: 'Collect the requested oak logs safely',
        restrictions: ['Do not enter caves'],
        completion_criteria: ['Inventory confirms the requested logs'],
      }],
    }),
  })

  const plan = await engine.interpret('Collect 16 oak logs. Do not enter caves.')
  assert.equal(plan.summary, 'Gather wood while avoiding caves')
  assert.equal(plan.objectives[0].skill, 'GATHER')
  assert.ok(plan.global_restrictions.includes('Do not enter caves'))
  assert.equal(Object.hasOwn(plan.objectives[0], 'executeAction'), false)
  assert.deepEqual(plan.execution_plan.map(({ objective_id }) => objective_id), ['objective_1'])
})

test('model unavailability falls back to deterministic survival interpretation', async () => {
  const engine = new LanguageEngine({
    model: async () => { throw new Error('offline') },
  })
  const plan = await engine.interpret('Find food and eat if hungry')
  assert.equal(plan.objectives.length, 1)
  assert.equal(plan.objectives[0].skill, 'GATHER')
  assert.equal(plan.clarification_required, false)
})

test('a small house request uses a reasonable default instead of blocking for size clarification', async () => {
  const engine = new LanguageEngine()
  const plan = await engine.interpret('Build a small wooden house with a door, windows and a bed.')
  assert.equal(plan.clarification_required, false)
  assert.equal(plan.clarification_question, null)
})

test('an underspecified material-gathering quantity still asks for clarification', async () => {
  const engine = new LanguageEngine()
  const plan = await engine.interpret('Gather a few logs.')
  assert.equal(plan.clarification_required, true)
  assert.equal(plan.clarification_question, 'How many materials should I gather?')
})

test('OpenRouter sends structured JSON mode and returns provider token usage', async () => {
  const originalFetch = globalThis.fetch
  let request
  globalThis.fetch = async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"summary":"safe plan","objectives":[]}' } }],
      usage: { prompt_tokens: 32, completion_tokens: 18 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  try {
    const response = await askModel({
      provider: 'openrouter',
      apiKey: 'test-key',
      model: 'openrouter/free',
      prompt: 'Return structured JSON',
      structuredJson: true,
    })
    assert.match(request.url, /openrouter\.ai/)
    assert.equal(request.body.model, 'openrouter/free')
    assert.deepEqual(request.body.response_format, { type: 'json_object' })
    assert.equal(response.text, '{"summary":"safe plan","objectives":[]}')
    assert.equal(response.usage.prompt_tokens, 32)
  } finally {
    globalThis.fetch = originalFetch
  }
})
