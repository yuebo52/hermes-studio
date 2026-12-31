// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

import ClarifyQuestionsForm from '@/components/hermes/chat/ClarifyQuestionsForm.vue'

function questionSet() {
  return [
    {
      qid: 'q0',
      question: 'Gender?',
      choices: ['Male (Recommended)', 'Female'],
      choicesOffered: ['Male', 'Female'],
      multiSelect: false,
    },
    {
      qid: 'q1',
      question: 'Tools?',
      choices: ['A', 'B'],
      choicesOffered: ['A', 'B'],
      multiSelect: true,
    },
    {
      qid: 'q2',
      question: 'Notes?',
      choices: null,
      choicesOffered: null,
      multiSelect: false,
    },
  ]
}

function findButton(wrapper: ReturnType<typeof mount>, label: string) {
  return wrapper.findAll('button').find(button => button.text() === label)
}

describe('ClarifyQuestionsForm', () => {
  it('submits single-select, multi-select and free-text answers together', async () => {
    const wrapper = mount(ClarifyQuestionsForm, {
      props: { questions: questionSet() },
    })

    const submitButton = findButton(wrapper, 'chat.clarifySubmit')!
    expect(submitButton.attributes('disabled')).toBeDefined()

    await findButton(wrapper, 'Male (Recommended)')!.trigger('click')
    expect(findButton(wrapper, 'chat.clarifySubmit')!.attributes('disabled')).toBeUndefined()

    await findButton(wrapper, 'A')!.trigger('click')
    await findButton(wrapper, 'B')!.trigger('click')
    await wrapper.findAll('input')[2].setValue('custom note')
    await findButton(wrapper, 'chat.clarifySubmit')!.trigger('click')

    expect(wrapper.emitted('submit')?.[0]?.[0]).toEqual({
      answers: {
        q0: 'Male (Recommended)',
        q1: ['A', 'B'],
        q2: 'custom note',
      },
      outcome: 'submitted',
    })
  })

  it('submits partial answers with a cancelled outcome', async () => {
    const wrapper = mount(ClarifyQuestionsForm, {
      props: { questions: questionSet() },
    })

    await findButton(wrapper, 'Female')!.trigger('click')
    await findButton(wrapper, 'A')!.trigger('click')
    await findButton(wrapper, 'chat.clarifyDismiss')!.trigger('click')

    expect(wrapper.emitted('cancel')?.[0]?.[0]).toEqual({
      answers: { q0: 'Female', q1: ['A'] },
      outcome: 'cancelled',
    })
  })

  it('prefills a single-question initial response', async () => {
    const wrapper = mount(ClarifyQuestionsForm, {
      props: {
        questions: [questionSet()[2]],
        initialResponse: 'existing answer',
      },
    })

    expect((wrapper.findAll('input')[0].element as HTMLInputElement).value).toBe('existing answer')
    await findButton(wrapper, 'chat.clarifySubmit')!.trigger('click')
    expect(wrapper.emitted('submit')?.[0]?.[0]).toEqual({
      answers: { q2: 'existing answer' },
      outcome: 'submitted',
    })
  })
})
