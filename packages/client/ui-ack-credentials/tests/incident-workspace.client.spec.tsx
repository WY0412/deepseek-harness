// @vitest-environment jsdom
import { render, screen, fireEvent } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { IncidentWorkspace } from '../src/client/IncidentWorkspace.tsx'

it('offers four scenarios and shows explicit scope review before creation', async () => {
  const request = vi.fn(async () => ({ tasks: [], next: null }))
  render(<IncidentWorkspace request={request} onResume={() => {}} />)
  await screen.findByText('暂无任务')
  fireEvent.click(screen.getByRole('button', { name: '新建任务' }))
  for (const label of ['服务 5xx', '发布失败', 'Pod 反复重启', '未分类事故']) {
    expect(screen.getByRole('button', { name: new RegExp(label) })).toBeTruthy()
  }
  fireEvent.click(screen.getByRole('button', { name: /Pod 反复重启/ }))
  fireEvent.change(screen.getByLabelText('ACK 集群 ID'), { target: { value: 'dshwy-id' } })
  fireEvent.change(screen.getByLabelText('命名空间'), { target: { value: 'kube-system' } })
  fireEvent.change(screen.getByLabelText('完整 Pod 名'), { target: { value: 'csi-plugin-1' } })
  fireEvent.click(screen.getByRole('button', { name: '预览执行范围' }))
  expect(screen.getByText(/系统默认 · 最近 30 分钟/)).toBeTruthy()
  expect(screen.getByText('csi-plugin-1')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(1)
})

it('opens a task with its history and continues using the original ID', async () => {
  const task = {
    taskId: '550e8400-e29b-41d4-a716-446655440000', scenario: 'pod_restart' as const,
    phase: 'evaluating', updatedAt: '2026-12-06T08:00:00Z', revision: 1,
    target: { description: '示例排障', clusterId: 'fixture', namespace: 'dsh', service: 'example-pod' },
  }
  const request = vi.fn(async (query: URLSearchParams) => query.has('taskId')
    ? { task, events: [{ eventId: 'e1', revision: 1, createdAt: task.updatedAt, payload: { kind: 'decision', summary: '继续补查事件' } }] }
    : { tasks: [task], next: null })
  const onResume = vi.fn()
  render(<IncidentWorkspace request={request} onResume={onResume} />)
  fireEvent.click(await screen.findByRole('button', { name: /示例排障/ }))
  expect(await screen.findByText('继续补查事件')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '在对话中继续' }))
  expect(onResume).toHaveBeenCalledWith(task.taskId)
})

it('uses DSH menus to filter history by status and scenario', async () => {
  const request = vi.fn(async (_query: URLSearchParams) => ({ tasks: [], next: null }))
  render(<IncidentWorkspace request={request} onResume={() => {}} />)
  await screen.findByText('暂无任务')
  fireEvent.click(screen.getByRole('button', { name: /任务状态.*全部状态/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '已结案' }))
  fireEvent.click(screen.getByRole('button', { name: /排障场景.*全部场景/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Pod 反复重启' }))
  expect(request.mock.lastCall?.[0].toString()).toBe('status=finished&scenario=pod_restart')
})
