<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { NButton, NModal, NSelect, useMessage } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { request } from '@/api/client'
import FolderPicker from './FolderPicker.vue'

interface FolderEntry {
  name: string
  path: string
  fullPath: string
}

interface FolderListResponse {
  base: string
  current: string
  folders: FolderEntry[]
}

interface CreateFolderResponse {
  ok: boolean
  folder?: FolderEntry
}

interface RecentWorkspaceEntry {
  path: string
  lastUsed: number
  useCount: number
}

const props = withDefaults(
  defineProps<{
    modelValue: string | null
    recentWorkspaces?: RecentWorkspaceEntry[]
    showDefaultToggle?: boolean
    isDefault?: boolean
    disabled?: boolean
  }>(),
  {
    recentWorkspaces: () => [],
    showDefaultToggle: false,
    isDefault: false,
    disabled: false,
  },
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
  'toggle-default': []
}>()

const { t } = useI18n()
const message = useMessage()

const loading = ref(false)
const creating = ref(false)
const folders = ref<FolderEntry[]>([])
const selectRevision = ref(0)
const showBrowseModal = ref(false)
const browseValue = ref('')

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || path
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value)
}

function isInvalidFolderName(name: string): boolean {
  return !name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')
}

async function refresh() {
  loading.value = true
  try {
    const res = await request<FolderListResponse>('/api/studio/workspace/folders')
    folders.value = Array.isArray(res?.folders) ? res.folders : []
  } catch {
    folders.value = []
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  void refresh()
})

const selectOptions = computed(() => {
  const orderedPaths: string[] = []
  const seen = new Set<string>()
  const pushUnique = (path: string) => {
    const normalized = String(path || '').trim()
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    orderedPaths.push(normalized)
  }

  const recentSorted = [...props.recentWorkspaces].sort((a, b) => b.lastUsed - a.lastUsed)
  for (const entry of recentSorted) pushUnique(entry.path)

  const sortedFolders = [...folders.value].sort((a, b) => a.name.localeCompare(b.name))
  for (const folder of sortedFolders) pushUnique(folder.fullPath)

  if (props.modelValue) pushUnique(props.modelValue)

  const nameCounts = new Map<string, number>()
  for (const path of orderedPaths) {
    const name = basename(path)
    nameCounts.set(name, (nameCounts.get(name) || 0) + 1)
  }

  return [
    { label: t('chat.defaultWorkspace'), value: '' },
    ...orderedPaths.map((path) => {
      const name = basename(path)
      const label = (nameCounts.get(name) || 0) > 1 ? `${name} (${path})` : name
      return { label, value: path }
    }),
  ]
})

async function handleSelectChange(value: string | null) {
  if (!value) {
    emit('update:modelValue', '')
    return
  }

  if (selectOptions.value.some((option) => option.value === value)) {
    emit('update:modelValue', value)
    return
  }

  const trimmed = value.trim()
  if (!trimmed) {
    selectRevision.value += 1
    return
  }

  const existing = folders.value.find(
    (folder) => folder.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase(),
  )
  if (existing) {
    emit('update:modelValue', existing.fullPath)
    selectRevision.value += 1
    return
  }

  if (isAbsolutePath(trimmed)) {
    emit('update:modelValue', trimmed)
    selectRevision.value += 1
    return
  }

  if (isInvalidFolderName(trimmed)) {
    message.error(t('chat.workspaceCreateFailed'))
    selectRevision.value += 1
    return
  }

  creating.value = true
  try {
    const res = await request<CreateFolderResponse>('/api/studio/workspace/folders', {
      method: 'POST',
      body: JSON.stringify({ parentPath: '', name: trimmed }),
    })
    let createdPath = res?.folder?.fullPath || ''
    if (res?.folder) {
      if (!folders.value.some((folder) => folder.fullPath === res.folder!.fullPath)) {
        folders.value = [...folders.value, res.folder].sort((a, b) => a.name.localeCompare(b.name))
      }
    } else {
      await refresh()
      const found = folders.value.find(
        (folder) => folder.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase(),
      )
      createdPath = found?.fullPath || ''
    }
    if (!createdPath) throw new Error(t('chat.workspaceCreateFailed'))
    emit('update:modelValue', createdPath)
    message.success(t('chat.workspaceCreated', { name: trimmed }))
  } catch (error: any) {
    message.error(error?.message || t('chat.workspaceCreateFailed'))
  } finally {
    creating.value = false
    selectRevision.value += 1
  }
}

function openBrowseModal() {
  browseValue.value = props.modelValue || ''
  showBrowseModal.value = true
}

function confirmBrowseModal() {
  emit('update:modelValue', browseValue.value || '')
  showBrowseModal.value = false
  void refresh()
}

defineExpose({ refresh })
</script>

<template>
  <div class="workspace-select">
    <div class="workspace-select-row">
      <NSelect
        :key="selectRevision"
        :value="modelValue || ''"
        :options="selectOptions"
        :placeholder="t('chat.workspaceSelectPlaceholder')"
        :loading="loading || creating"
        :disabled="disabled || creating"
        filterable
        tag
        class="workspace-select-input"
        @update:value="handleSelectChange"
      />
      <NButton
        v-if="showDefaultToggle"
        size="medium"
        quaternary
        class="workspace-select-action"
        :disabled="disabled || creating || !modelValue"
        :title="isDefault ? t('chat.workspaceUnpin') : t('chat.workspacePin')"
        @click="emit('toggle-default')"
      >
        <span class="workspace-pin-star" :class="{ active: isDefault }">
          {{ isDefault ? '★' : '☆' }}
        </span>
      </NButton>
      <NButton
        size="medium"
        quaternary
        class="workspace-select-action workspace-browse-btn"
        :disabled="disabled || creating"
        :title="t('chat.workspaceBrowse')"
        @click="openBrowseModal"
      >
        {{ t('chat.workspaceBrowse') }}
      </NButton>
    </div>
    <span class="workspace-select-hint">{{ t('chat.workspaceCreateHint') }}</span>
    <span v-if="modelValue" class="workspace-select-path" :title="modelValue">
      {{ modelValue }}
    </span>

    <NModal
      v-model:show="showBrowseModal"
      preset="dialog"
      :title="t('chat.workspaceBrowse')"
      :positive-text="t('common.ok')"
      :negative-text="t('common.cancel')"
      style="width: 520px"
      @positive-click="confirmBrowseModal"
    >
      <FolderPicker v-model="browseValue" />
    </NModal>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.workspace-select {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.workspace-select-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.workspace-select-input {
  flex: 1;
  min-width: 0;
}

.workspace-select-action {
  flex-shrink: 0;
}

.workspace-browse-btn {
  padding-inline: 8px;
}

.workspace-pin-star {
  font-size: 14px;
  line-height: 1;
  color: $text-muted;

  &.active {
    color: #f5a623;
  }
}

.workspace-select-hint {
  font-size: 12px;
  color: $text-muted;
}

.workspace-select-path {
  font-size: 11px;
  color: $text-muted;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
