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
import { runtimeBotGroups } from '../../bots/bot-group-runtime'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { AutomationService } from '../automation-service'

/** Where a self-sent run's prompt went when Orca quit before saving its chat: the chat holding
 *  it, or 'unsent' only when no chat and no group room holds it, so its agent never got it. Null
 *  when a chat took it but can't be read (unreadable or deleted), or holds it from a build before
 *  run-derived ids: the run can't be confirmed, and sending it again could reach the agent twice. */
export async function selfSentRunReceipt(
  runtime: OrcaRuntimeService,
  run: Pick<AutomationRun, 'id' | 'createdAt'>
): Promise<AutomationRunReceipt | 'unsent' | null> {
  const messageId = automationRunOperationId(run, 'run-message')
  const records = await runtime.openAgentSessionRecordStore()
  const chats = await records.chatsHoldingRun(messageId, run.id)
  // A room post owes its member's turn until startup's group delivery admits it.
  const roomTurn = runtimeBotGroups(runtime)
    .store.operationMessage(messageId)
    ?.turns.find((turn) => turn.operationId === messageId)
  const sessionId = chats.byMessage[0] ?? roomTurn?.sessionId
  if (!sessionId) {
    return chats.byRun.length === 0 ? 'unsent' : null
  }
  const workspaceId = records.getConversation(sessionId)?.location.workspaceId
  return workspaceId ? { kind: 'chat', sessionId, workspaceId, messageId, accepted: true } : null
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
  const opened = sessionId && (await host?.conversation(sessionId))
  const fence = sessionId ? host?.deps.store.getConversation(sessionId)?.currentFence : undefined
  if (!host || !sessionId || !opened || fence === undefined) {
    return
  }
  const messageId = automationRunOperationId(run, 'run-message')
  const { journal } = opened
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

/** A self-sent run Orca quit before saving its chat: saved against the chat holding its prompt,
 *  or dispatched once, through the same checks as any dispatch (precheck, fence, a paused or
 *  missing target), when no chat holds it. Unchanged when it can't be confirmed. Throws once Orca
 *  is quitting, so the next start finds the run as it was. */
export async function recoverSelfSentRun(
  runtime: OrcaRuntimeService,
  service: Pick<AutomationService, 'resumeUnsentDispatch' | 'markDispatchResult'>,
  automation: Automation,
  run: AutomationRun,
  signal: AbortSignal
): Promise<AutomationRun> {
  const found = await selfSentRunReceipt(runtime, run)
  signal.throwIfAborted()
  if (found === 'unsent') {
    // A dispatch Orca's quit cut short throws, and the watcher leaves an aborted run unsettled.
    const dispatched = await service.resumeUnsentDispatch(automation, run)
    signal.throwIfAborted()
    return dispatched
  }
  if (found?.kind !== 'chat') {
    return run
  }
  return service.markDispatchResult({
    runId: run.id,
    status: 'dispatched',
    sessionKind: 'chat',
    chatSessionId: found.sessionId,
    workspaceId: found.workspaceId,
    terminalSessionId: null,
    terminalPaneKey: null,
    terminalPtyId: null,
    error: null
  })
}
