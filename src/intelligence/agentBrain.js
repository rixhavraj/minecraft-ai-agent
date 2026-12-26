/**
 * Turns an instruction into registered skills, or into one question.
 * The model may only propose skill ids that are already registered.
 * Movement and block changes still happen inside those skills.
 */

import { taskPlanner } from '../tasks/task_planner.js'
import { skillRegistry } from '../skills/registry.js'
import { askModelWithFallback } from '../integrations/providers.js'
import { logger } from '../utils/logger.js'

const log = logger.child({ component: 'AgentBrain' })

const BACKGROUND_ISSUERS = new Set(['Autonomy', 'CognitiveLoop', 'NPCBehaviour', 'Survival'])

const AGENT_BY_CATEGORY = {
  movement: 'Explorer',
  exploration: 'Explorer',
  resource_gathering: 'Miner',
  food_farming: 'Survival',
  survival: 'Survival',
  crafting: 'Crafter',
  inventory: 'Memory',
  building: 'Builder',
  combat: 'Combat',
  world_management: 'Commander',
}

export function modelPlanningAllowed() {
  if (process.env.NODE_TEST_CONTEXT) return false
  return !process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test'))
}

export function isFallbackScan(plan, instruction) {
  if (plan?.tasks?.length !== 1 || plan.tasks[0]?.skillId !== 'scan_nearby') return false
  return !/\b(scan|look around|nearby)\b/i.test(instruction)
}

export function questionForFailure(step, error) {
  const detail = error?.message || 'the step failed'
  const what = step?.description || step?.skillId || 'this step'
  if (error?.code === 'NAVIGATION_STUCK' || /stuck/i.test(detail)) {
    return `I'm stuck while trying to ${what}. Should I try another path, come to you, or stop?`
  }
  if (/no food found|no suitable food/i.test(detail)) {
    return `I can't find food nearby. Should I hunt animals, search farther, or will you bring food?`
  }
  if (error?.code === 'MISSING_RESOURCE' || /missing|need(?:s)? (?:a|an|more)|ingredient/i.test(detail)) {
    return `I can't continue "${what}" because ${detail}. What should I gather or craft first?`
  }
  if (error?.code === 'TOOL_REQUIREMENT_FAILURE' || /tool/i.test(detail)) {
    return `I need a better tool for "${what}" (${detail}). Should I craft one, or do you have one for me?`
  }
  if (/unreachable|cannot reach|could not find|not found/i.test(detail)) {
    return `I can't reach the target for "${what}" (${detail}). Should I search a wider area, or can you point me somewhere?`
  }
  return `I couldn't finish "${what}" because ${detail}. What should I do next?`
}

function clonePlan(plan) {
  return {
    ...plan,
    tasks: plan.tasks.map((step) => ({ ...step, args: { ...(step.args ?? {}) } })),
  }
}

function latestGuidance(instruction) {
  const parts = String(instruction).split(/\s*\|\s*owner guidance:\s*/i).map((part) => part.trim()).filter(Boolean)
  if (parts.length < 2) return null
  return parts.at(-1)
}

function lessonText(lessons) {
  return (lessons ?? []).map((lesson) => {
    const content = lesson?.content
    if (typeof content === 'string') return content
    try { return JSON.stringify(content) } catch { return '' }
  }).join('\n')
}

/**
 * Change a keyword plan when a recent lesson says the same approach already failed.
 */
export function applyExperience(plan, lessons) {
  const adjusted = clonePlan(plan)
  const text = lessonText(lessons)
  if (!text) return adjusted

  if (/MISSING_CRAFTING_TABLE|no crafting table|craft_crafting_table/i.test(text)) {
    const crafts = adjusted.tasks.some((step) => step.skillId === 'craft_item' || step.skillId === 'craft_wooden_tools' || step.skillId === 'craft_stone_tools')
    const hasTable = adjusted.tasks.some((step) => step.skillId === 'place_crafting_table' || step.skillId === 'craft_crafting_table')
    if (crafts && !hasTable && skillRegistry.has('craft_crafting_table') && skillRegistry.has('place_crafting_table')) {
      adjusted.tasks.unshift(
        { id: 'step_learned_table', description: 'Craft a crafting table before retrying', skillId: 'craft_crafting_table', agent: 'Crafter', args: {} },
        { id: 'step_learned_place_table', description: 'Place the crafting table', skillId: 'place_crafting_table', agent: 'Crafter', args: {} },
      )
      adjusted.learnedFrom = 'missing_crafting_table'
    }
  }

  if (/no food found|no suitable food/i.test(text)) {
    for (const step of adjusted.tasks) {
      if (step.skillId === 'find_food' || step.skillId === 'survive_food' || step.skillId === 'hunt_animal') {
        const current = Number(step.args.maxDistance ?? step.args.radius ?? 32)
        step.args.maxDistance = Math.min(160, Math.max(current, 96))
        adjusted.learnedFrom = adjusted.learnedFrom ?? 'wider_food_search'
      }
    }
  }

  if (/NAVIGATION_STUCK|navigation stuck|couldn't finish/i.test(text)) {
    const already = adjusted.tasks[0]?.skillId === 'recover_stuck'
    if (!already && skillRegistry.has('recover_stuck')) {
      adjusted.tasks.unshift({
        id: 'step_learned_unstick',
        description: 'Free the bot before repeating a route that got stuck',
        skillId: 'recover_stuck',
        agent: 'Explorer',
        args: {},
      })
      adjusted.learnedFrom = adjusted.learnedFrom ?? 'unstick_before_retry'
    }
  }

  return adjusted
}

function sanitizeArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {}
  const clean = {}
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') clean[key] = value
  }
  return clean
}

function stepsFromModel(payload) {
  const steps = Array.isArray(payload?.steps) ? payload.steps.slice(0, 8) : []
  const tasks = []
  for (const step of steps) {
    const skillId = typeof step?.skillId === 'string' ? step.skillId.trim() : ''
    if (!skillRegistry.has(skillId)) continue
    const skill = skillRegistry.get(skillId)
    tasks.push({
      id: `step_model_${tasks.length + 1}_${skillId}`,
      description: typeof step.description === 'string' && step.description.trim()
        ? step.description.trim().slice(0, 180)
        : skill.description,
      skillId,
      agent: AGENT_BY_CATEGORY[skill.category] ?? 'Commander',
      args: sanitizeArgs(step.args),
    })
  }
  const question = typeof payload?.question === 'string' && payload.question.trim()
    ? payload.question.trim().slice(0, 300)
    : null
  return { tasks, question }
}

async function proposeWithModel(instruction, keywordPlan, lessons, providers, askModel) {
  const catalog = skillRegistry.list().map((skill) => `${skill.id}: ${skill.description}`).join('\n')
  const prompt = [
    'You are the planning brain of one Minecraft survival bot.',
    'Return only JSON: {"summary":"short","steps":[{"skillId":"registered id","description":"what this step achieves","args":{}}],"question":null}',
    'Use only skill ids from the catalog. Do not invent skills, commands, or code.',
    'If the instruction is too vague to act on, return an empty steps array and put one specific question in "question".',
    'Prefer a short survival sequence: gather what is missing, craft the tool, then do the requested action.',
    `Instruction: ${instruction}`,
    `Keyword attempt: ${keywordPlan.tasks.map((step) => step.skillId).join(' -> ') || 'none'}`,
    lessons?.length ? `Recent lessons: ${lessonText(lessons).slice(0, 1200)}` : 'Recent lessons: none',
    `Skill catalog:\n${catalog}`,
  ].join('\n')

  const response = askModel
    ? await askModel({ prompt })
    : await askModelWithFallback({
      providers,
      prompt,
      timeoutMs: 12_000,
      retries: 0,
      maxTokens: 700,
      structuredJson: true,
    })
  const text = typeof response === 'string' ? response : response?.text
  const cleaned = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  return stepsFromModel(JSON.parse(cleaned))
}

/**
 * @returns {Promise<{ needsInput: boolean, question: string|null, plan: object|null, source: string }>}
 */
export async function decideExecutablePlan({
  instruction,
  issuerName = null,
  lessons = [],
  providers = [],
  allowModel = false,
  askModel = null,
} = {}) {
  const original = String(instruction ?? '').trim()
  if (!original) {
    return { needsInput: true, question: 'What should I do?', plan: null, source: 'empty' }
  }

  const guidance = latestGuidance(original)
  let planningText = original
  if (guidance) {
    const guided = taskPlanner.plan(guidance, issuerName)
    if (!isFallbackScan(guided, guidance)) planningText = guidance
  }

  let plan = applyExperience(taskPlanner.plan(planningText, issuerName), lessons)
  const unrecognized = isFallbackScan(plan, planningText)
  const background = BACKGROUND_ISSUERS.has(issuerName)
  const shouldAskModel = allowModel && (askModel || providers.length) && (unrecognized || guidance || plan.learnedFrom)

  if (shouldAskModel) {
    try {
      const proposed = await proposeWithModel(planningText, plan, lessons, providers, askModel)
      if (proposed.tasks.length) {
        plan = {
          planId: `plan_model_${Date.now()}`,
          instruction: original,
          tasks: proposed.tasks,
          totalSteps: proposed.tasks.length,
          estimatedDuration: proposed.tasks.length * 30_000,
          source: 'model',
        }
        log.info({ instruction: original, skills: proposed.tasks.map((step) => step.skillId) }, 'Model skill plan accepted')
        return { needsInput: false, question: null, plan, source: 'model' }
      }
      if (proposed.question && !background) {
        return { needsInput: true, question: proposed.question, plan: null, source: 'model-question' }
      }
    } catch (error) {
      log.warn({ err: error.message, instruction: original }, 'Model planning unavailable; using the keyword plan')
    }
  }

  if (unrecognized && !background) {
    const question = guidance
      ? `I still don't know how to do that after "${guidance}". Tell me the first concrete action, such as "mine 16 coal" or "collect 16 oak logs".`
      : `I don't know how to "${original}" yet. What should I do first? For example: collect wood, mine stone, find food, or build a small house.`
    return { needsInput: true, question, plan: null, source: 'ask' }
  }

  plan.instruction = original
  plan.source = plan.learnedFrom ? 'experience' : 'keywords'
  return { needsInput: false, question: null, plan, source: plan.source }
}
