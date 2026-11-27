import { expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import {
  addWorkspace,
  emptySession
} from '../../../../shared/workspace-layout/persistence/workspace-layout-session.test-fixture'
import { admitPaneToSession, withdrawPaneFromSession } from './terminal-pane-admission'

vi.mock('../../../../shared/workspace-layout/layout-owner-switch', () => ({
  ORCA_LAYOUT_OWNER_IS_MAIN: process.env.BENCH_MAIN === '1'
}))

const hex = (index: number): string => index.toString(16).padStart(8, '0')
const keyOf = (index: number): string => `repo-1::/fleet/w${index}`

function fleet(n: number) {
  const session = emptySession()
  const tabGroups: Record<string, unknown> = {}
  for (let i = 0; i < n; i++) {
    const s = addWorkspace(
      {
        ...session,
        unifiedTabs: {},
        tabGroups: {},
        tabGroupLayouts: {},
        activeGroupIdByWorktree: {},
        activeTabIdByWorktree: {}
      },
      keyOf(i),
      [
        {
          id: `group-${i}`,
          tabs: [
            {
              id: `tab-${i}`,
              leaves: [
                [`${hex(i)}-0000-4000-8000-000000000000`, i % 10 === 0 ? `pty-${i}` : undefined]
              ]
            }
          ]
        }
      ]
    )
    for (const f of [
      'unifiedTabs',
      'tabGroupLayouts',
      'activeGroupIdByWorktree',
      'activeTabIdByWorktree'
    ] as const) {
      ;(session as Record<string, Record<string, unknown>>)[f] = {
        ...(session as Record<string, Record<string, unknown>>)[f]
      }
      Object.assign(
        (session as Record<string, Record<string, unknown>>)[f],
        (s as Record<string, Record<string, unknown>>)[f]
      )
    }
    Object.assign(tabGroups, s.tabGroups)
  }
  session.tabGroups = tabGroups as typeof session.tabGroups
  return session
}

it('bench', () => {
  const session = fleet(1_900)
  expect(Object.keys(session.tabsByWorktree).length).toBe(1_900)
  const times: number[] = []
  let last = session
  for (let r = 0; r < 12; r++) {
    const t = performance.now()
    const change = admitPaneToSession(LOCAL_EXECUTION_HOST_ID, session, {
      type: 'createTerminalTab',
      workspace: keyOf(500),
      tabId: `new-tab-${r}`,
      leafId: `${hex(900000 + r)}-0000-4000-8000-000000000000`
    })
    times.push(performance.now() - t)
    expect(change.value).toBe('admitted')
    last = change.session ?? last
  }
  const t2 = performance.now()
  withdrawPaneFromSession(LOCAL_EXECUTION_HOST_ID, last, {
    type: 'closePane',
    workspace: keyOf(500),
    tabId: 'new-tab-11',
    leafId: `${hex(900011)}-0000-4000-8000-000000000000`
  } as never)
  const w = performance.now() - t2
  times.sort((a, b) => a - b)
  console.log(
    `BENCH main=${process.env.BENCH_MAIN} admit median ${times[6]!.toFixed(1)} ms min ${times[0]!.toFixed(1)} withdraw ${w.toFixed(1)}`
  )
})
