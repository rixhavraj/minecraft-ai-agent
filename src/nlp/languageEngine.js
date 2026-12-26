import { z } from 'zod'
import { askModelWithFallback } from '../integrations/providers.js'
import { logger } from '../utils/logger.js'
import { memoryStore } from '../database/memory_store.js'
import { classifyIntents } from './intentClassifier.js'
import { decompose } from './objectiveDecomposer.js'
import { detectAmbiguity } from './ambiguityResolver.js'
import { buildTaskGraph } from '../planning/taskGraphBuilder.js'
import { resolveDependencies } from '../planning/dependencyResolver.js'
import { validateInstruction } from './instructionValidator.js'
import { ContextResolver } from './contextResolver.js'
import { ConversationMemory } from '../memory/conversationMemory.js'
import { TaskMemory } from '../memory/taskMemory.js'
import { ExperienceMemory } from '../memory/experienceMemory.js'

const log = logger.child({ component: 'LanguageEngine' })
const structuredPlanSchema = z.object({
  summary: z.string().min(1),
  objectives: z.array(z.object({
    description: z.string().min(1),
    restrictions: z.array(z.string()).default([]),
    completion_criteria: z.array(z.string()).default([]),
  }).strict()).min(1),
}).strict()

export class LanguageEngine {
  constructor({
    model = null,
    providerCandidates = [],
    conversationMemory = new ConversationMemory(),
    taskMemory = new TaskMemory(memoryStore),
    experienceMemory = new ExperienceMemory(memoryStore),
    logger: customLogger = log,
  } = {}) {
    this.model = model
    this.providerCandidates = providerCandidates
    this.conversationMemory = conversationMemory
    this.taskMemory = taskMemory
    this.experienceMemory = experienceMemory
    this.context = new ContextResolver({ conversationMemory })
    this.log = customLogger
  }

  setProviderCandidates(candidates) {
    this.providerCandidates = candidates
  }

  async interpret(originalInstruction, { providerCandidates = this.providerCandidates, allowModel = true } = {}) {
    const original = String(originalInstruction).trim()
    if (!original) throw new Error('Instruction must not be empty')

    const resolved = this.context.resolve(original)
    const intents = classifyIntents(resolved.text)
    let objectives = decompose(resolved.text, intents)
    let summary = objectives.map((objective) => objective.description).join('; ')

    if (allowModel && (this.model || providerCandidates.length)) {
      try {
        const proposed = this.model
          ? await this.model({ instruction: resolved.text, objectives })
          : await this.#requestStructuredPlan(resolved.text, objectives, providerCandidates)
        const candidate = parseStructuredPlan(proposed)
        summary = candidate.summary
        objectives = mergeModelObjectives(objectives, candidate.objectives)
      } catch (error) {
        this.log.warn({ err: error.message }, 'Structured NLU unavailable or invalid; using deterministic plan')
      }
    }

    const ambiguity = detectAmbiguity(resolved.text, objectives)
    const graph = resolveDependencies(buildTaskGraph(objectives))
    const plan = {
      message_type: 'instruction',
      intent: intents,
      original_instruction: original,
      summary,
      objectives,
      global_conditions: objectives.flatMap((objective) => objective.conditions),
      global_restrictions: [...new Set(objectives.flatMap((objective) => objective.restrictions))],
      clarification_required: ambiguity.clarificationRequired,
      clarification_question: ambiguity.question,
      execution_plan: graph.order.map((id) => ({ objective_id: id })),
      memory_references: [
        ...this.taskMemory.relevant(original),
        ...this.experienceMemory.relevant(original),
      ].map((item) => item.id ?? item),
      confidence: ambiguity.clarificationRequired ? 0.62 : 0.88,
    }

    const validated = validateInstruction(plan)
    this.conversationMemory.add(original, validated)
    this.log.info({
      original_instruction: original,
      intent: intents,
      objective_count: validated.objectives.length,
      clarification_required: validated.clarification_required,
      confidence: validated.confidence,
    }, 'Instruction understood')
    return validated
  }

  async #requestStructuredPlan(instruction, objectives, providers) {
    const baseline = objectives.map(({ description, restrictions }) => ({ description, restrictions }))
    const response = await askModelWithFallback({
      providers,
      timeoutMs: 10_000,
      retries: 1,
      maxTokens: 600,
      structuredJson: true,
      prompt: [
        'Interpret this Minecraft instruction and return only a JSON object with this shape:',
        '{"summary":"short summary","objectives":[{"description":"objective","restrictions":["constraint"],"completion_criteria":["observable outcome"]}]}',
        'Keep the number and order of objectives aligned with the supplied deterministic objectives.',
        'Do not provide code, commands, skills, tool calls, or claims that actions already happened.',
        `Instruction: ${instruction}`,
        `Deterministic objectives: ${JSON.stringify(baseline)}`,
      ].join('\n'),
    })
    return response.text
  }
}

function parseStructuredPlan(candidate) {
  if (typeof candidate === 'string') {
    const text = candidate.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    candidate = JSON.parse(text)
  }
  return structuredPlanSchema.parse(candidate)
}

function mergeModelObjectives(base, candidate) {
  return base.map((objective, index) => {
    const suggestion = candidate[index]
    if (!suggestion) return objective
    return {
      ...objective,
      description: suggestion.description,
      restrictions: [...new Set([...objective.restrictions, ...suggestion.restrictions])],
      completion_criteria: [...new Set([...objective.completion_criteria, ...suggestion.completion_criteria])],
    }
  })
}

export const languageEngine = new LanguageEngine()
