export type ClarifyAnswerValue = string | string[] | null
export type ClarifyOutcome = 'submitted' | 'cancelled'

export interface ClarifyQuestion {
  qid: string
  question: string
  choices: string[] | null
  choicesOffered: string[] | null
  multiSelect: boolean
}

export interface ClarifySubmitPayload {
  answers: Record<string, ClarifyAnswerValue>
  outcome: ClarifyOutcome
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const items = value
    .map(item => typeof item === 'string' ? item.trim() : String(item ?? '').trim())
    .filter(Boolean)
  return items.length ? items : null
}

export function normalizeClarifyQuestions(input: {
  questions?: unknown
  question?: unknown
  choices?: unknown
  choices_offered?: unknown
  multi_select?: unknown
  multiSelect?: unknown
}): ClarifyQuestion[] {
  if (Array.isArray(input.questions)) {
    const questions: ClarifyQuestion[] = []
    for (const [index, entry] of input.questions.entries()) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const row = entry as Record<string, unknown>
      const question = typeof row.question === 'string' ? row.question.trim() : ''
      if (!question) continue
      const qid = typeof row.qid === 'string' && row.qid.trim() ? row.qid.trim() : `q${index}`
      const offered = stringList(row.choices_offered)
      questions.push({
        qid,
        question,
        choices: stringList(row.choices),
        choicesOffered: offered,
        multiSelect: row.multi_select === true || row.multiSelect === true,
      })
    }
    if (questions.length) return questions
  }
  const question = typeof input.question === 'string' ? input.question.trim() : ''
  if (!question) return []
  return [{
    qid: 'q0',
    question,
    choices: stringList(input.choices),
    choicesOffered: stringList(input.choices_offered),
    multiSelect: input.multi_select === true || input.multiSelect === true,
  }]
}

export function hasBatchClarifyPayload(input: { questions?: unknown }): boolean {
  return Array.isArray(input.questions) && input.questions.length > 0
}

export function pendingClarifyIsBatch(input: {
  batch?: unknown
  questions?: unknown
}): boolean {
  return input.batch === true || hasBatchClarifyPayload(input)
}

export function clarifyQuestionSummary(questions: ClarifyQuestion[], fallback = ''): string {
  if (!questions.length) return fallback
  return questions.length === 1
    ? questions[0].question
    : `${questions[0].question} (+${questions.length - 1})`
}
