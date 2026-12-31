export type ClarifyAnswerValue = string | string[] | null
export type ClarifyOutcome = 'submitted' | 'cancelled' | 'timed_out' | 'undelivered'

export interface ClarifyQuestion {
  qid: string
  question: string
  choices: string[] | null
  choices_offered: string[] | null
  multi_select: boolean
}

export interface ClarifySubmitPayload {
  response?: string
  answers?: Record<string, ClarifyAnswerValue>
  outcome?: ClarifyOutcome
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const items = value
    .map(item => typeof item === 'string' ? item.trim() : String(item ?? '').trim())
    .filter(Boolean)
  return items.length ? items : null
}

export function normalizeClarifyQuestions(value: unknown): ClarifyQuestion[] {
  if (!Array.isArray(value)) return []
  const questions: ClarifyQuestion[] = []
  for (const [index, entry] of value.entries()) {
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
      choices_offered: offered,
      multi_select: row.multi_select === true || row.multiSelect === true,
    })
  }
  return questions
}

export function clarifyQuestionsFromEvent(event: Record<string, unknown>): ClarifyQuestion[] {
  const questions = normalizeClarifyQuestions(event.questions)
  if (questions.length) return questions
  const question = typeof event.question === 'string' ? event.question.trim() : ''
  if (!question) return []
  return [{
    qid: 'q0',
    question,
    choices: stringList(event.choices),
    choices_offered: stringList(event.choices_offered),
    multi_select: event.multi_select === true || event.multiSelect === true,
  }]
}

export function normalizeClarifyAnswers(value: unknown): Record<string, ClarifyAnswerValue> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const answers: Record<string, ClarifyAnswerValue> = {}
  for (const [qid, raw] of Object.entries(value as Record<string, unknown>)) {
    const key = qid.trim()
    if (!key) continue
    if (raw === null || raw === undefined) {
      answers[key] = null
      continue
    }
    if (Array.isArray(raw)) {
      const items = raw
        .map(item => typeof item === 'string' ? item.trim() : String(item ?? '').trim())
        .filter(Boolean)
      answers[key] = items.length ? items : null
      continue
    }
    if (typeof raw === 'string') {
      const text = raw.trim()
      answers[key] = text || null
      continue
    }
    answers[key] = String(raw)
  }
  return answers
}

export function normalizeClarifyOutcome(value: unknown): ClarifyOutcome | undefined {
  return value === 'submitted' || value === 'cancelled' || value === 'timed_out' || value === 'undelivered'
    ? value
    : undefined
}

export function legacyClarifyResponse(data: ClarifySubmitPayload): string {
  if (data.outcome === 'cancelled' || data.outcome === 'timed_out' || data.outcome === 'undelivered') {
    return ''
  }
  if (typeof data.response === 'string') return data.response
  const answers = data.answers && typeof data.answers === 'object' && !Array.isArray(data.answers)
    ? data.answers
    : null
  if (!answers) return ''
  const first = Object.values(answers)[0]
  if (typeof first === 'string') return first
  if (Array.isArray(first)) return first.map(item => String(item)).join(', ')
  return ''
}
