// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import type { ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { IncidentTaskCard } from '../src/client/tool/toolviews/IncidentTaskCard.tsx'

afterEach(cleanup)

function settled(value: unknown): ToolResultNode {
  return {
    kind: 'tool-result', seq: 2, time: 2_000, callId: 'incident-1',
    name: 'dsh_incident_resume', args: PartialArguments.EMPTY, call: null, callTime: 1_000,
    content: [{ type: 'text', text: JSON.stringify(value) }],
    isError: false, meta: undefined, subCalls: [],
  }
}

it('shows the waiting phase and keeps existing evidence available', () => {
  const view = render(<IncidentTaskCard block={settled({
    task: { taskId: 'current-task', phase: 'waiting_diagnosis', target: { namespace: 'dsh', service: 'web' } },
    events: [{ payload: { kind: 'evidence', reference: 'evt-1', outcome: 'partial' } }],
  })} />)
  expect(view.getByText('等待诊断')).toBeDefined()
  expect(view.getByText('诊断报告就绪后，续办同一个任务。')).toBeDefined()
  fireEvent.click(view.getByText('排障范围与证据 · 1'))
  expect(view.getByText('evt-1')).toBeDefined()
})

it('renders a denied request as an error without displaying placeholder evidence', () => {
  const view = render(<IncidentTaskCard block={settled({ status: 'denied', message: '当前租约无法访问排障任务。' })} />)
  expect(view.getByRole('status').textContent).toContain('当前租约无法访问排障任务。')
  expect(view.queryByText('下一步')).toBeNull()
})
