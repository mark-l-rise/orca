import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AutomationRun } from '../../../shared/automations/history/automation-run'
import { closeTestStores, createStore, testState } from '../../persistence/persistence-test-harness'
import type { Store } from '../../persistence/loading-store/store'
import { OrchestrationDb } from '../../runtime/orchestration/db/orchestration-db'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { makeTestBot } from '../../bots/bot.test-fixture'
import { AutomationService } from '../automation-service'
import type { AutomationBotLauncher } from '../launch/automation-launch'
import { recoverSelfSentRun } from './self-sent-run-restart-recovery'

vi.mock('electron', () => ({ app: { getPath: () => testState.dir } }))

// Orca quit after a self-sent run claimed its dispatch but before its prompt reached any chat. The
// next start dispatches it once through the service's own dispatch (with its checks), and a quit
// during that recovery leaves the run for the start after.
let orchestration: OrchestrationDb
beforeEach(() => {
  testState.dir = mkdtempSync(join(tmpdir(), 'orca-self-sent-redispatch-'))
  orchestration = new OrchestrationDb(join(testState.dir, 'orchestration.db'))
})
afterEach(async () => {
  orchestration.close()
  await closeTestStores()
  rmSync(testState.dir, { recursive: true, force: true })
})

function botAutomation(store: Store) {
  const group = store.createProjectGroup({
    name: 'Agents',
    parentPath: testState.dir,
    connectionId: null,
    parentGroupId: null,
    createdFrom: 'manual'
  })
  const folder = store.createFolderWorkspace({
    projectGroupId: group.id,
    folderPath: testState.dir
  })
  store.saveBot(makeTestBot({ folderWorkspaceId: folder.id }))
  return store.createAutomation({
    name: 'Daily report',
    prompt: 'Report',
    agentId: 'codex',
    projectId: '',
    workspaceMode: 'existing',
    bot: { botId: 'bot-1', runsIn: 'new', resultsTo: 'chat' },
    timezone: 'UTC',
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
    dtstart: Date.now()
  })
}

/** No chat holds any run's prompt: the journal and the group rooms are empty. */
function noChats(): OrcaRuntimeService {
  const runtime = {
    openAgentSessionRecordStore: async () => ({
      chatsHoldingRun: async () => ({ byMessage: [], byRun: [] }),
      getConversation: () => null
    }),
    getOrchestrationDb: () => orchestration
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the reads recovery makes
  return runtime as unknown as OrcaRuntimeService
}

/** One Orca process: the service and its completion watcher, recovering through `recoverSelfSentRun`. */
function startOrca(store: Store, botDispatcher: AutomationBotLauncher) {
  const service: AutomationService = new AutomationService(store, {
    botDispatcher,
    terminalObserver: {
      resolveRunTerminal: (run) => `automation:${run.id}`,
      observeCompletion: async (_handle, { run, signal }) => {
        const automation = store.listAutomations()[0]!
        const recovered = await recoverSelfSentRun(noChats(), service, automation, run!, signal)
        return { status: recovered.status === 'dispatched' ? 'completed' : 'dispatch_failed' }
      }
    }
  })
  return service
}

const hangs: AutomationBotLauncher = () => new Promise(() => {})
const launched = (runs: string[]): AutomationBotLauncher =>
  vi.fn(async ({ run, target }) => {
    runs.push(run.id)
    return {
      sessionKind: 'chat' as const,
      chatSessionId: 'chat-1',
      workspaceId: target.workspaceId,
      terminalSessionId: null,
      completion: Promise.resolve({ status: 'completed' as const })
    }
  })

async function quitMidDispatch(store: Store): Promise<AutomationRun> {
  const automation = botAutomation(store)
  const first = startOrca(store, hangs)
  const run = await first.runNow(automation.id)
  await vi.waitFor(() =>
    expect(store.listAutomationRuns(automation.id)[0]?.status).toBe('dispatching')
  )
  first.stop()
  return run
}

const runOf = (store: Store, run: AutomationRun) =>
  store.listAutomationRuns(run.automationId).find((entry) => entry.id === run.id)!

it('dispatches a run whose prompt reached no chat once, after the restart', async () => {
  const store = createStore()
  const run = await quitMidDispatch(store)
  const sent: string[] = []
  const second = startOrca(store, launched(sent))
  second.start()
  await vi.waitFor(() => expect(runOf(store, run).status).toBe('completed'))
  expect(sent).toEqual([run.id])
  expect(runOf(store, run).chatSessionId).toBe('chat-1')
  second.stop()
})

it('skips the run as any dispatch would when its target is paused now', async () => {
  const store = createStore()
  const run = await quitMidDispatch(store)
  store.saveBot(
    makeTestBot({ folderWorkspaceId: store.getBots()[0]!.folderWorkspaceId, paused: true })
  )
  const sent: string[] = []
  const second = startOrca(store, launched(sent))
  second.start()
  await vi.waitFor(() => expect(runOf(store, run).status).toBe('skipped_unavailable'))
  expect(sent).toEqual([])
  second.stop()
})

it('leaves the run for the next start when Orca quits during the recovery', async () => {
  const store = createStore()
  const run = await quitMidDispatch(store)
  let stopped: ((error: Error) => void) | null = null
  const second = startOrca(store, () => new Promise((_resolve, reject) => (stopped = reject)))
  second.start()
  await vi.waitFor(() => expect(stopped).not.toBeNull())
  second.stop()
  stopped!(new Error('host stopped'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(runOf(store, run)).toMatchObject({ status: 'dispatching', chatSessionId: null })
})
