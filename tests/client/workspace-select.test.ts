// @vitest-environment jsdom
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import WorkspaceSelect from '@/components/hermes/chat/WorkspaceSelect.vue'

const requestMock = vi.hoisted(() => vi.fn())
const messageMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}))

vi.mock('@/api/client', () => ({
  request: requestMock,
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.name ? `${key}:${params.name}` : key,
  }),
}))

vi.mock('@/components/hermes/chat/FolderPicker.vue', () => ({
  default: defineComponent({
    name: 'FolderPicker',
    props: { modelValue: { type: String, default: '' } },
    emits: ['update:modelValue'],
    setup() {
      return () => h('div', { class: 'folder-picker-stub' })
    },
  }),
}))

vi.mock('naive-ui', () => ({
  NButton: defineComponent({
    name: 'NButton',
    props: { disabled: Boolean, title: String },
    emits: ['click'],
    setup(props, { slots, emit, attrs }) {
      return () =>
        h(
          'button',
          {
            ...attrs,
            disabled: props.disabled,
            title: props.title,
            onClick: () => emit('click'),
          },
          slots.default?.(),
        )
    },
  }),
  NModal: defineComponent({
    name: 'NModal',
    props: { show: Boolean, title: String },
    emits: ['update:show', 'positive-click'],
    setup(props, { slots }) {
      return () =>
        props.show ? h('div', { class: 'modal-stub' }, slots.default?.()) : null
    },
  }),
  NSelect: defineComponent({
    name: 'NSelect',
    props: {
      value: { type: String, default: '' },
      options: { type: Array, default: () => [] },
      placeholder: String,
      loading: Boolean,
      disabled: Boolean,
      filterable: Boolean,
      tag: Boolean,
    },
    emits: ['update:value'],
    setup(props) {
      return () =>
        h('div', {
          class: 'select-stub',
          'data-value': props.value,
          'data-options': JSON.stringify(props.options),
        })
    },
  }),
  useMessage: () => messageMock,
}))

describe('WorkspaceSelect', () => {
  beforeEach(() => {
    requestMock.mockReset()
    messageMock.success.mockReset()
    messageMock.error.mockReset()
  })

  it('loads folders and orders recent workspaces first after default workspace', async () => {
    requestMock.mockResolvedValueOnce({
      base: '/opt/data/workspaces',
      current: '',
      folders: [
        { name: 'alpha', path: 'alpha', fullPath: '/opt/data/workspaces/alpha' },
        { name: 'beta', path: 'beta', fullPath: '/opt/data/workspaces/beta' },
      ],
    })

    const wrapper = mount(WorkspaceSelect, {
      props: {
        modelValue: '',
        recentWorkspaces: [
          { path: '/opt/data/workspaces/beta', lastUsed: 200, useCount: 1 },
          { path: '/custom/repo', lastUsed: 100, useCount: 1 },
        ],
      },
    })
    await flushPromises()

    const options = JSON.parse(wrapper.get('.select-stub').attributes('data-options') || '[]')
    expect(options).toEqual([
      { label: 'chat.defaultWorkspace', value: '' },
      { label: 'beta', value: '/opt/data/workspaces/beta' },
      { label: 'repo', value: '/custom/repo' },
      { label: 'alpha', value: '/opt/data/workspaces/alpha' },
    ])
  })

  it('auto-creates a new workspace folder when typing a non-existent name', async () => {
    requestMock
      .mockResolvedValueOnce({
        base: '/opt/data/workspaces',
        current: '',
        folders: [
          { name: 'alpha', path: 'alpha', fullPath: '/opt/data/workspaces/alpha' },
        ],
      })
      .mockResolvedValueOnce({
        ok: true,
        folder: {
          name: 'erp-demo',
          path: 'erp-demo',
          fullPath: '/opt/data/workspaces/erp-demo',
        },
      })

    const wrapper = mount(WorkspaceSelect, {
      props: { modelValue: '' },
    })
    await flushPromises()

    const select = wrapper.findComponent({ name: 'NSelect' })
    select.vm.$emit('update:value', 'erp-demo')
    await flushPromises()

    expect(requestMock).toHaveBeenLastCalledWith('/api/studio/workspace/folders', {
      method: 'POST',
      body: JSON.stringify({ parentPath: '', name: 'erp-demo' }),
    })
    expect(wrapper.emitted('update:modelValue')).toEqual([
      ['/opt/data/workspaces/erp-demo'],
    ])
    expect(messageMock.success).toHaveBeenCalledWith('chat.workspaceCreated:erp-demo')
  })

  it('selects an existing folder case-insensitively without creating a new one', async () => {
    requestMock.mockResolvedValueOnce({
      base: '/opt/data/workspaces',
      current: '',
      folders: [
        { name: 'Alpha', path: 'Alpha', fullPath: '/opt/data/workspaces/Alpha' },
      ],
    })

    const wrapper = mount(WorkspaceSelect, {
      props: { modelValue: '' },
    })
    await flushPromises()

    const select = wrapper.findComponent({ name: 'NSelect' })
    select.vm.$emit('update:value', 'alpha')
    await flushPromises()

    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('update:modelValue')).toEqual([
      ['/opt/data/workspaces/Alpha'],
    ])
  })

  it('opens the FolderPicker modal when clicking Browse', async () => {
    requestMock.mockResolvedValueOnce({
      base: '/opt/data/workspaces',
      current: '',
      folders: [],
    })

    const wrapper = mount(WorkspaceSelect, {
      props: { modelValue: '' },
    })
    await flushPromises()

    expect(wrapper.find('.folder-picker-stub').exists()).toBe(false)
    await wrapper.get('.workspace-browse-btn').trigger('click')
    expect(wrapper.find('.folder-picker-stub').exists()).toBe(true)
  })
})
