export type UserQuestion = Readonly<{
  title: string
  options?: readonly string[]
}>

export type UserQuestions = Readonly<{
  kind: "user_questions"
  questions: readonly UserQuestion[]
}>

export type SessionPlan = Readonly<{
  kind: "plan"
  explanation?: string
  plan: readonly Readonly<{
    step: string
    status: "pending" | "in_progress" | "completed"
  }>[]
}>

export function parseUserQuestions(value: unknown): UserQuestions | undefined {
  if (!isRecord(value) || !Array.isArray(value.questions)) return undefined
  if (value.questions.length === 0) return undefined
  const questions: UserQuestion[] = []
  for (const question of value.questions) {
    if (!isRecord(question) || !nonempty(question.title)) return undefined
    if (
      question.options !== undefined &&
      (!Array.isArray(question.options) ||
        question.options.length === 0 ||
        !question.options.every(nonempty))
    )
      return undefined
    questions.push({
      title: question.title,
      ...(question.options === undefined ? {} : { options: question.options }),
    })
  }
  return { kind: "user_questions", questions }
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
