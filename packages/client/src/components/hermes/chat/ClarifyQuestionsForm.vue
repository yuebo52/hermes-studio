<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NInput } from 'naive-ui'
import type {
  ClarifyAnswerValue,
  ClarifyQuestion,
  ClarifySubmitPayload,
} from '@/utils/clarify'

const props = withDefaults(defineProps<{
  questions: ClarifyQuestion[]
  initialResponse?: string
  responseMode?: string
}>(), {
  initialResponse: '',
  responseMode: '',
})

const emit = defineEmits<{
  (event: 'submit', payload: ClarifySubmitPayload): void
  (event: 'cancel', payload: ClarifySubmitPayload): void
}>()

const { t } = useI18n()
const selected = reactive<Record<string, string | string[] | null>>({})
const texts = reactive<Record<string, string>>({})

function resetDrafts() {
  for (const key of Object.keys(selected)) delete selected[key]
  for (const key of Object.keys(texts)) delete texts[key]
  for (const question of props.questions) {
    selected[question.qid] = question.multiSelect ? [] : null
    texts[question.qid] = ''
  }
  const first = props.questions[0]
  if (first && props.questions.length === 1 && props.initialResponse) {
    texts[first.qid] = props.initialResponse
  }
}

watch(() => props.questions, resetDrafts, { immediate: true, deep: true })

function isChoiceSelected(question: ClarifyQuestion, choice: string): boolean {
  const value = selected[question.qid]
  return Array.isArray(value) ? value.includes(choice) : value === choice
}

function toggleChoice(question: ClarifyQuestion, choice: string) {
  if (question.multiSelect) {
    const current = Array.isArray(selected[question.qid])
      ? [...(selected[question.qid] as string[])]
      : []
    const index = current.indexOf(choice)
    if (index >= 0) current.splice(index, 1)
    else current.push(choice)
    selected[question.qid] = current
    return
  }
  const next = selected[question.qid] === choice ? null : choice
  selected[question.qid] = next
  if (next) texts[question.qid] = ''
}

function updateText(question: ClarifyQuestion, value: string) {
  texts[question.qid] = value
  if (!question.multiSelect && value.trim()) {
    selected[question.qid] = null
  }
}

function buildAnswers(): Record<string, ClarifyAnswerValue> {
  const answers: Record<string, ClarifyAnswerValue> = {}
  for (const question of props.questions) {
    const text = (texts[question.qid] || '').trim()
    if (question.multiSelect) {
      const picked = Array.isArray(selected[question.qid])
        ? [...(selected[question.qid] as string[])]
        : []
      if (text) picked.push(text)
      answers[question.qid] = picked.length ? picked : null
      continue
    }
    const picked = typeof selected[question.qid] === 'string'
      ? selected[question.qid] as string
      : ''
    answers[question.qid] = text || picked || null
  }
  return answers
}

const hasAnswer = computed(() => Object.values(buildAnswers()).some(value => value !== null))

function submit() {
  if (!hasAnswer.value) return
  emit('submit', { answers: buildAnswers(), outcome: 'submitted' })
}

function cancel() {
  const answered = Object.fromEntries(
    Object.entries(buildAnswers()).filter(([, value]) => value !== null),
  ) as ClarifySubmitPayload['answers']
  emit('cancel', { answers: answered, outcome: 'cancelled' })
}

function onInputKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey) return
  if (props.responseMode === 'editor') return
  event.preventDefault()
  submit()
}

defineExpose({ submit, cancel })
</script>

<template>
  <div class="clarify-batch-form">
    <div
      v-for="(question, index) in questions"
      :key="question.qid"
      class="clarify-batch-question"
    >
      <div class="clarify-batch-question-title">
        <span v-if="questions.length > 1" class="clarify-batch-index">{{ index + 1 }}.</span>
        {{ question.question }}
      </div>
      <div
        v-if="question.choices && question.choices.length"
        class="approval-float-actions clarify-batch-choices"
      >
        <NButton
          v-for="choice in question.choices"
          :key="choice"
          size="small"
          :type="isChoiceSelected(question, choice) ? 'primary' : 'default'"
          :secondary="!isChoiceSelected(question, choice)"
          @click="toggleChoice(question, choice)"
        >
          {{ choice }}
        </NButton>
      </div>
      <div class="clarify-float-input-row clarify-batch-input-row">
        <NInput
          :value="texts[question.qid] || ''"
          size="small"
          :type="responseMode === 'editor' ? 'textarea' : 'text'"
          :placeholder="t('chat.clarifyPlaceholder')"
          @update:value="value => updateText(question, value)"
          @keydown="onInputKeydown"
        />
      </div>
    </div>
    <div class="approval-float-actions clarify-batch-actions">
      <NButton size="small" type="primary" :disabled="!hasAnswer" @click="submit">
        {{ t('chat.clarifySubmit') }}
      </NButton>
      <NButton size="small" type="error" secondary @click="cancel">
        {{ t('chat.clarifyDismiss') }}
      </NButton>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.clarify-batch-form {
  display: grid;
  gap: 10px;
  max-height: min(420px, 50dvh);
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.clarify-batch-question {
  padding-top: 8px;
  border-top: 1px solid $border-color;
}

.clarify-batch-question:first-child {
  padding-top: 0;
  border-top: 0;
}

.clarify-batch-question-title {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.45;
  color: $text-primary;
  overflow-wrap: anywhere;
}

.clarify-batch-index {
  margin-inline-end: 4px;
  color: $text-secondary;
}

.clarify-batch-choices {
  margin-top: 6px;
  padding-top: 0;
  border-top: 0;
}

.clarify-batch-input-row {
  margin-top: 6px;
  padding-top: 0;
  border-top: 0;
}

.clarify-batch-actions {
  margin-top: 2px;
}
</style>
