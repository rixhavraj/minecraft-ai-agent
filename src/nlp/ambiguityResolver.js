export function detectAmbiguity(text, objectives) {
  const missingGatherQuantity = /\b(?:some|a few|enough)\b/i.test(text)
    && objectives.some((objective) => ['GATHER', 'MINE'].includes(objective.skill))
    && !objectives.some((objective) => objective.quantities && Object.keys(objective.quantities).length)
  const conflict = /\b(?:stop|cancel)\b/i.test(text)
    && objectives.some((objective) => !['STOP', 'CANCEL_OBJECTIVE'].includes(objective.skill))

  return {
    clarificationRequired: missingGatherQuantity,
    question: missingGatherQuantity ? 'How many materials should I gather?' : null,
    contradictions: conflict
      ? ['Cancellation conflicts with other objectives; latest stop instruction takes priority.']
      : [],
  }
}
