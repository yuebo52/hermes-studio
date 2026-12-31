import { beforeEach, describe, expect, it, vi } from 'vitest'

const addMessageMock = vi.fn(() => 101)
const updateSessionStatsMock = vi.fn()
const updateSessionMock = vi.fn()
const updateUsageMock = vi.fn()
const calcAndUpdateUsageMock = vi.fn(async () => ({ inputTokens: 2, outputTokens: 1 }))
const buildDbSnapshotAwareHistoryMock = vi.fn(async () => [{ role: 'user', content: 'hi' }])
const estimateUsageTokensFromMessagesMock = vi.fn(() => ({ inputTokens: 2, outputTokens: 1 }))

vi.mock('../../packages/server/src/modules/studio/repositories/session-store', () => ({
  addMessage: addMessageMock,
  createSession: vi.fn(),
  getFirstSessionMessageByRole: vi.fn(() => null),
  getSession: vi.fn(() => ({ id: 's1', profile: 'default', model: 'gpt-test', provider: 'openai', source: 'cli' })),
  getSessionMessageCountByRole: vi.fn(() => 1),
  updateSession: updateSessionMock,
  updateSessionStats: updateSessionStatsMock,
}))

vi.mock('../../packages/server/src/modules/studio/repositories/usage-store', () => ({
  updateUsage: updateUsageMock,
}))

vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  bridgeLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

vi.mock('../../packages/server/src/modules/studio/public/runs/prompt', () => ({
  getSystemPrompt: vi.fn(() => 'system prompt'),
}))

vi.mock('../../packages/server/src/modules/studio/services/context-compressor', () => ({
  countTokens: vi.fn(() => 1),
  SUMMARY_PREFIX: '[Summary] ',
}))

vi.mock('../../packages/server/src/modules/studio/repositories/compression-snapshot', () => ({
  getCompressionSnapshot: vi.fn(),
}))

vi.mock('../../packages/server/src/modules/studio/services/chat-run/compression', async () => {
  const actual = await vi.importActual<any>('../../packages/server/src/modules/studio/services/chat-run/compression')
  return {
    ...actual,
    buildDbHistory: vi.fn(async () => [{ role: 'user', content: 'hi' }]),
    buildDbSnapshotAwareHistory: buildDbSnapshotAwareHistoryMock,
    buildCompressedHistory: vi.fn(async () => [{ role: 'user', content: 'hi' }]),
    forceCompressBridgeHistory: vi.fn(),
  }
})

vi.mock('../../packages/server/src/modules/studio/services/chat-run/usage', () => ({
  calcAndUpdateUsage: calcAndUpdateUsageMock,
  contextTokensWithCachedOverhead: vi.fn((_state, tokens) => tokens),
  estimateUsageTokensFromMessages: estimateUsageTokensFromMessagesMock,
  getCachedBridgeContextOverhead: vi.fn(() => undefined),
  updateMessageContextTokenUsage: vi.fn((_sid, state, _emit, tokens) => {
    state.contextTokens = tokens
    return tokens
  }),
}))

vi.mock('../../packages/server/src/modules/studio/services/chat-run/model-config', () => ({
  resolveBridgeRunModelConfig: vi.fn(async () => ({
    resolvedModel: 'gpt-test',
    selectedProvider: 'openai',
    resolvedProvider: 'openai',
  })),
}))

vi.mock('../../packages/server/src/modules/studio/services/chat-run/workspace', () => ({
  ensureHermesRunWorkspace: vi.fn(async () => undefined),
}))

vi.mock('../../packages/server/src/modules/studio/services/chat-run/workspace-diff-tracker', () => ({
  startWorkspaceRunCheckpoint: vi.fn(),
  completeWorkspaceRunCheckpoint: vi.fn(async () => null),
}))

vi.mock('../../packages/server/src/modules/studio/services/chat-run/model-run-prompt', () => ({
  writeModelRunProfileToken: vi.fn(async () => undefined),
}))

vi.mock('../../packages/server/src/modules/studio/services/chat-run/studio-mcp', () => ({
  hermesStudioMcpCapabilities: vi.fn(() => ({})),
}))

function makeNamespace() {
  const emitted: Array<{ event: string; payload: any }> = []
  return {
    emitted,
    nsp: {
      adapter: { rooms: { get: vi.fn(() => new Set(['socket-1'])) } },
      to: vi.fn(() => ({
        emit: vi.fn((event: string, payload: any) => emitted.push({ event, payload })),
      })),
    },
  }
}

async function* doneStream(runId: string) {
  yield {
    ok: true,
    run_id: runId,
    session_id: 's1',
    status: 'complete',
    delta: 'ok',
    output: 'ok',
    cursor: 2,
    done: true,
    events: [],
    event_cursor: 0,
  }
}

function makeSocket() {
  return {
    id: 'socket-1',
    connected: true,
    join: vi.fn(),
    emit: vi.fn(),
    to: vi.fn(() => ({ emit: vi.fn() })),
    data: {},
  }
}

describe('handleBridgeRun already-running recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    addMessageMock.mockReturnValue(101)
    calcAndUpdateUsageMock.mockResolvedValue({ inputTokens: 2, outputTokens: 1 })
    buildDbSnapshotAwareHistoryMock.mockResolvedValue([{ role: 'user', content: 'hi' }])
    estimateUsageTokensFromMessagesMock.mockReturnValue({ inputTokens: 2, outputTokens: 1 })
  })

  it('retries bridge.chat once when statusIfLoaded shows the session is already idle', async () => {
    const { handleBridgeRun } = await import('../../packages/server/src/modules/studio/services/chat-run/handle-bridge-run')
    const { nsp, emitted } = makeNamespace()
    const socket = makeSocket()
    const sessionMap = new Map<string, any>([['s1', { messages: [], isWorking: false, events: [], queue: [] }]])
    const bridge = {
      chat: vi.fn()
        .mockRejectedValueOnce(new Error('session s1 is already running'))
        .mockResolvedValueOnce({ run_id: 'run-retry', status: 'running' }),
      statusIfLoaded: vi.fn(async () => ({ running: false })),
      streamOutput: vi.fn(() => doneStream('run-retry')),
      getSessionTitle: vi.fn(async () => ({ title: '' })),
      destroy: vi.fn(),
    }

    await handleBridgeRun(
      nsp as any,
      socket as any,
      { session_id: 's1', input: 'hello', source: 'cli', queue_id: 'q1' },
      'default',
      sessionMap,
      bridge as any,
      false,
      async () => {},
      vi.fn(),
    )

    expect(bridge.chat).toHaveBeenCalledTimes(2)
    expect(bridge.statusIfLoaded).toHaveBeenCalledWith('s1', 'default', { timeoutMs: 2000 })
    expect(bridge.destroy).not.toHaveBeenCalled()
    expect(emitted.filter(item => item.event === 'run.failed')).toEqual([])
    expect(emitted.some(item => item.event === 'run.started' && item.payload.run_id === 'run-retry')).toBe(true)
  })

  it('queues the incoming message and reattaches when statusIfLoaded reports an active run_id', async () => {
    const { handleBridgeRun } = await import('../../packages/server/src/modules/studio/services/chat-run/handle-bridge-run')
    const { nsp, emitted } = makeNamespace()
    const socket = makeSocket()
    const state = { messages: [], isWorking: false, events: [], queue: [] as any[] }
    const sessionMap = new Map<string, any>([['s1', state]])
    const dequeueNextQueuedRun = vi.fn()
    const bridge = {
      chat: vi.fn().mockRejectedValueOnce(new Error('session s1 is already running')),
      statusIfLoaded: vi.fn(async () => ({ running: true, current_run_id: 'run-prev' })),
      getOutput: vi.fn(async () => ({
        ok: true,
        run_id: 'run-prev',
        session_id: 's1',
        status: 'complete',
        delta: 'prev-ok',
        output: 'prev-ok',
        cursor: 7,
        done: true,
        events: [],
        event_cursor: 0,
      })),
      streamOutput: vi.fn(() => doneStream('run-prev')),
      getSessionTitle: vi.fn(async () => ({ title: '' })),
      destroy: vi.fn(),
    }

    await handleBridgeRun(
      nsp as any,
      socket as any,
      { session_id: 's1', input: 'follow-up', source: 'cli', queue_id: 'q-follow' },
      'default',
      sessionMap,
      bridge as any,
      false,
      async () => {},
      dequeueNextQueuedRun,
    )

    expect(bridge.chat).toHaveBeenCalledTimes(1)
    expect(bridge.destroy).not.toHaveBeenCalled()
    expect(emitted.filter(item => item.event === 'run.failed')).toEqual([])
    expect(emitted.some(item => item.event === 'run.queued' && item.payload.queue_id === 'q-follow')).toBe(true)
    expect(bridge.getOutput).toHaveBeenCalledWith('run-prev', 0, 0)
    // User message was already persisted in DB, so queued entry uses displayInput: null to avoid duplication.
    expect(state.queue).toHaveLength(1)
    expect(state.queue[0].displayInput).toBeNull()
    expect(dequeueNextQueuedRun).toHaveBeenCalled()
  })

  it('destroys a stuck bridge session without current_run_id and retries bridge.chat', async () => {
    const { handleBridgeRun } = await import('../../packages/server/src/modules/studio/services/chat-run/handle-bridge-run')
    const { nsp, emitted } = makeNamespace()
    const socket = makeSocket()
    const sessionMap = new Map<string, any>([['s1', { messages: [], isWorking: false, events: [], queue: [] }]])
    const bridge = {
      chat: vi.fn()
        .mockRejectedValueOnce(new Error('session s1 is already running'))
        .mockResolvedValueOnce({ run_id: 'run-clean', status: 'running' }),
      statusIfLoaded: vi.fn(async () => ({ running: true })),
      streamOutput: vi.fn(() => doneStream('run-clean')),
      getSessionTitle: vi.fn(async () => ({ title: '' })),
      destroy: vi.fn(async () => ({ destroyed: true })),
    }

    await handleBridgeRun(
      nsp as any,
      socket as any,
      { session_id: 's1', input: 'hello', source: 'cli', queue_id: 'q-stuck' },
      'default',
      sessionMap,
      bridge as any,
      false,
      async () => {},
      vi.fn(),
    )

    expect(bridge.destroy).toHaveBeenCalledWith('s1', 'default')
    expect(bridge.chat).toHaveBeenCalledTimes(2)
    expect(emitted.filter(item => item.event === 'run.failed')).toEqual([])
    expect(emitted.some(item => item.event === 'run.started' && item.payload.run_id === 'run-clean')).toBe(true)
  })
})
