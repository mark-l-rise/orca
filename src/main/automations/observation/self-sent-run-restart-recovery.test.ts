import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AutomationRun } from '../../../shared/automations/history/automation-run'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  QUEUED_RIG_CALLER,
  type QueuedMessageTestRig
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { agentSessionMessagePayload } from '../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { automationRunOperationId } from '../launch/automation-run-operation'
import { selfSentRunReceipt, sendRunPromptKeptAtRestart } from './self-sent-run-restart-recovery'

// Orca quit while a self-sent run's prompt waited for its agent to start: after the restart, the run finds
// its chat by the prompt's id and sends the kept prompt exactly once, however often recovery runs.
let rig: QueuedMessageTestRig | null = null
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
})
afterEach(async () => {
  vi.useRealTimers()
  setStructuredAgentSessionHost(null)
  await rig?.dispose()
  rig = null
})

const run = { id: 'run-1', createdAt: NOW, chatSessionId: SESSION } satisfies Partial<AutomationRun>
const messageId = automationRunOperationId(run, 'run-message')

it('sends a run prompt kept at restart once, and finds its chat by its id', async () => {
  rig = await createQueuedMessageTestRig({ probeOwner: async () => ({ outcome: 'pid-absent' }) })
  rig.holdNextStart()
  const body = {
    kind: 'message' as const,
    role: 'user' as const,
    blocks: [{ type: 'text' as const, text: 'Daily: report.' }]
  }
  const fields = { body: agentSessionMessagePayload(body), delivery: 'queue-if-active' as const }
  const sent = await rig.host.send(QUEUED_RIG_CALLER, {
    envelope: rig.envelope(fields, 'agentSession.send', messageId),
    ...fields,
    body,
    userSend: true
  })
  expect(sent).toMatchObject({ ok: true })
  await rig.crashRestartHostFromDisk()
  // The restart kept the prompt as a card in its chat; the agent never got it.
  expect(await rig.drafts()).toEqual([expect.objectContaining({ messageId, state: 'waiting' })])
  expect(await rig.submission(messageId)).toMatchObject({ rejection: { kind: 'hostRestarted' } })

  const chat = rig
  setStructuredAgentSessionHost(chat.host)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the runtime calls recovery makes
  const runtime = {
    ensureStructuredAgentSessionHost: async () => {},
    openAgentSessionRecordStore: async () => chat.store
  } as unknown as OrcaRuntimeService
  expect(await selfSentRunReceipt(runtime, run)).toMatchObject({ kind: 'chat', sessionId: SESSION })
  expect(await selfSentRunReceipt(runtime, { id: 'run-2', createdAt: NOW })).toBeNull()

  await Promise.all([
    sendRunPromptKeptAtRestart(runtime, run),
    sendRunPromptKeptAtRestart(runtime, run)
  ])
  await sendRunPromptKeptAtRestart(runtime, run)
  // One send took the card; the later recoveries found it consumed and sent nothing.
  const journal = chat.host.collaboratorsForTests().sessions.get(SESSION)!.journal
  const sends = await journal.reads.input({ kind: 'linked-to', messageId })
  expect(sends.submissions).toHaveLength(1)
  expect(await chat.drafts()).toEqual([])
})
