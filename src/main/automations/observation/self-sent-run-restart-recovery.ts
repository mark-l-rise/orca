// A run that sends its own prompt, after Orca quit inside its dispatch: its chat is found by the
// prompt's run-derived id, and a prompt that chat kept unsent at the restart is sent then, once.
import type { AutomationRun } from '../../../shared/automations/history/automation-run'
import { structuredAgentSessionPayloadFingerprint } from '../../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { mintAgentSessionOperationId } from '../../runtime/orchestration/mailbox/structured-pointer/structured-pointer-operation-id'
import { rpcCallerOperationKey } from '../../runtime/rpc/callers/rpc-caller-identity'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import {
  AUTOMATION_AGENT_CALLER,
  automationRunOperationId
} from '../launch/automation-run-operation'
import type { AutomationRunReceipt } from '../launch/automation-run-receipt'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { AutomationBotLauncher, AutomationLaunch } from '../launch/automation-launch'
import type { Store } from '../../persistence/loading-store/store'
import { resolveBotAutomationRunTarget } from '../bot-run-target'
import type { AutomationService } from '../automation-service'
import type { AutomationRunCompletionObservation } from './run-completion-watcher'

/** The chat holding a self-sent run's prompt when Orca quit before saving it; null when no chat
 *  holds it, so the agent never got it. */
export async function selfSentRunReceipt(
  runtime: OrcaRuntimeService,
  run: Pick<AutomationRun, 'id' | 'createdAt'>
): Promise<AutomationRunReceipt | null> {
  const messageId = automationRunOperationId(run, 'run-message')
  const records = await runtime.openAgentSessionRecordStore()
  const [sessionId] = await records.chatsHoldingMessage(messageId)
  const workspaceId = sessionId && records.getConversation(sessionId)?.location.workspaceId
  return sessionId && workspaceId
    ? { kind: 'chat', sessionId, workspaceId, messageId, accepted: true }
    : null
}

/** Sends a self-sent run's prompt that its chat kept unsent when Orca restarted. Sending consumes the
 *  kept card, and a consumed card is never sent again. */
export async function sendRunPromptKeptAtRestart(
  runtime: OrcaRuntimeService,
  run: Pick<AutomationRun, 'id' | 'createdAt' | 'chatSessionId'>
): Promise<void> {
  const sessionId = run.chatSessionId
  await runtime.ensureStructuredAgentSessionHost()
  const host = getStructuredAgentSessionHost()
  const fence = sessionId ? host?.deps.store.getConversation(sessionId)?.currentFence : undefined
  if (!host || !sessionId || fence === undefined) {
    return
  }
  const messageId = automationRunOperationId(run, 'run-message')
  const { journal } = await host.conversation(sessionId)
  const [submission, card] = await Promise.all([
    journal.reads.submission(messageId),
    journal.queuedMessages.get(messageId)
  ])
  if (submission?.rejection?.kind !== 'hostRestarted' || card?.state !== 'waiting') {
    return
  }
  const fields = { messageId }
  const sent = await host.queuedMessageSend(
    { callerKey: rpcCallerOperationKey(AUTOMATION_AGENT_CALLER) },
    {
      envelope: {
        sessionId,
        clientOperationId: mintAgentSessionOperationId(Date.now()),
        expectedRuntimeFence: fence,
        payloadFingerprint: structuredAgentSessionPayloadFingerprint({
          method: 'agentSession.queuedMessageSend',
          sessionId,
          fields
        })
      },
      ...fields
    }
  )
  if (!sent.ok) {
    // The card stays in its chat, where the run waits for it like any queued prompt.
    console.warn('[automations] could not send a run prompt kept at restart:', sent.refusal)
  }
}

/** Dispatches a self-sent run whose prompt no chat holds, so its agent never got it; its one send. */
export async function dispatchUnsentRun(
  deps: {
    store: Store
    service: Pick<AutomationService, 'markDispatchResult'>
    botDispatcher: AutomationBotLauncher
  },
  automation: Automation,
  run: AutomationRun
): Promise<AutomationRunCompletionObservation> {
  const target = automation.bot && resolveBotAutomationRunTarget(deps.store, automation.bot)
  if (!target || !target.ok) {
    return { status: 'dispatch_failed', error: target ? target.error : null }
  }
  const dispatchedAt = Date.now()
  let launch: AutomationLaunch
  try {
    launch = await deps.botDispatcher({ automation, run, target })
  } catch (error) {
    return {
      status: 'dispatch_failed',
      error: error instanceof Error ? error.message : String(error)
    }
  }
  await deps.service.markDispatchResult({
    runId: run.id,
    status: 'dispatched',
    sessionKind: 'chat',
    chatSessionId: launch.chatSessionId ?? null,
    workspaceId: launch.workspaceId,
    workspaceDisplayName: launch.workspaceDisplayName ?? null,
    terminalSessionId: null,
    terminalPaneKey: null,
    terminalPtyId: null,
    dispatchedAt,
    launchedAt: dispatchedAt,
    error: null
  })
  return launch.completion ?? { status: 'dispatch_failed', error: null }
}
