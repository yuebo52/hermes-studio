import { getAvailableModelGroupsForProfile } from '../modules/hermes/controllers/models'
import { codingAgentRunManager } from '../modules/coding-agents/services/runtime/run-manager'
import { AgentBridgeClient } from '../modules/hermes/services/bridge/client'
import { getAgentBridgeManager } from '../modules/hermes/services/bridge/manager'
import {
  findExistingSessionIdsInDbWithProfile,
  getExactSessionDetailFromDbWithProfile,
  getSessionDetailFromDb,
  getSessionDetailFromDbWithProfile,
  getSessionDetailPaginatedFromDbWithProfile,
  getUsageStatsFromDb,
  hasExactSessionInDbWithProfile,
  listSessionSummaries,
  listSessionSummaryGroups,
} from '../modules/hermes/services/history/sessions-db'
import { deleteSessionForProfile, getSession } from '../modules/hermes/services/runtime/cli'
import { getModelContextLength } from '../modules/hermes/services/models/context'
import { logger } from '../modules/studio/public/logging'
import { configureSessionAgentRuntime } from '../modules/studio/public/session-agent-runtime'

const CLI_DELETE_CONCURRENCY = 4

function getReadyBridgeClient(): AgentBridgeClient | null {
  const state = getAgentBridgeManager().getRuntimeState()
  if (!state.ready || !state.running) return null
  return new AgentBridgeClient({
    endpoint: state.endpoint,
    timeoutMs: 10_000,
    connectRetryMs: 0,
  })
}

async function deleteHermesSessionBridgeFirst(sessionId: string, profile: string): Promise<boolean> {
  const bridge = getReadyBridgeClient()
  if (bridge) {
    try {
      const res = await bridge.deleteSession(sessionId, profile)
      if (res.deleted === true || res.not_found === true) return true
      if (res.error) {
        logger.warn({ sessionId, profile, error: res.error }, '[session-delete] bridge refused Hermes session delete')
        return false
      }
      return false
    } catch (err) {
      logger.warn({ err, sessionId, profile }, '[session-delete] bridge delete_session failed; falling back to CLI')
    }
  }
  return deleteSessionForProfile(sessionId, profile)
}

async function deleteHermesSessionsBridgeFirst(
  sessionIds: string[],
  profile: string,
): Promise<{ deleted: string[]; failed: Array<{ id: string; error: string }> }> {
  const uniqueIds = Array.from(new Set(sessionIds.map(id => String(id || '').trim()).filter(Boolean)))
  if (uniqueIds.length === 0) return { deleted: [], failed: [] }

  const bridge = getReadyBridgeClient()
  if (bridge) {
    try {
      const res = await bridge.deleteSessions(uniqueIds, profile)
      return {
        deleted: Array.isArray(res.deleted) ? res.deleted : [],
        failed: Array.isArray(res.failed) ? res.failed : [],
      }
    } catch (err) {
      logger.warn({ err, count: uniqueIds.length, profile }, '[session-delete] bridge delete_sessions failed; falling back to CLI')
    }
  }

  const deleted: string[] = []
  const failed: Array<{ id: string; error: string }> = []
  let cursor = 0
  const workers = Array.from({ length: Math.min(CLI_DELETE_CONCURRENCY, uniqueIds.length) }, async () => {
    while (cursor < uniqueIds.length) {
      const id = uniqueIds[cursor++]
      try {
        const ok = await deleteSessionForProfile(id, profile)
        if (ok) deleted.push(id)
        else failed.push({ id, error: 'Failed to delete Hermes session' })
      } catch (err: any) {
        failed.push({ id, error: err?.message || 'Failed to delete Hermes session' })
      }
    }
  })
  await Promise.all(workers)
  return { deleted, failed }
}

configureSessionAgentRuntime({
  getAvailableModelGroups: getAvailableModelGroupsForProfile,
  deleteHermesSessionForProfile: deleteHermesSessionBridgeFirst,
  deleteHermesSessionsForProfile: deleteHermesSessionsBridgeFirst,
  hasExactHermesSessionForProfile: hasExactSessionInDbWithProfile,
  findExistingHermesSessionIdsForProfile: findExistingSessionIdsInDbWithProfile,
  getHermesCliSession: getSession,
  getHermesModelContextLength: getModelContextLength,
  getHermesSessionDetail: getSessionDetailFromDb,
  getHermesSessionDetailForProfile: getSessionDetailFromDbWithProfile,
  getHermesSessionDetailPaginatedForProfile: getSessionDetailPaginatedFromDbWithProfile,
  getExactHermesSessionDetailForProfile: getExactSessionDetailFromDbWithProfile,
  getHermesUsageStats: getUsageStatsFromDb,
  listHermesSessionSummaries: listSessionSummaries,
  listHermesSessionSummaryGroups: listSessionSummaryGroups,
  notifyHermesSessionModelChanged: async (sessionId, model, provider, profile) => {
    const state = getAgentBridgeManager().getRuntimeState()
    if (!state.ready || !state.running) return
    const bridge = new AgentBridgeClient({
      endpoint: state.endpoint,
      timeoutMs: 5000,
      connectRetryMs: 0,
    })
    await bridge.switchSessionModel(
      sessionId,
      model,
      provider === 'claude-oauth' ? 'anthropic' : provider,
      profile,
    )
  },
  stopCodingAgentSessionRun: (sessionId, options) => codingAgentRunManager.stop(sessionId, options),
  invalidateCodingAgentSessionRuntime: (sessionId, agentId = 'grok') => codingAgentRunManager.invalidateMatching(
    launch => launch.sessionId === sessionId && launch.agentId === agentId,
  ),
})
