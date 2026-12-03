// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { IncidentProfileForm } from '../src/client/IncidentProfileForm.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const sample = {
  clusterId: 'ack', namespace: 'dsh', service: 'web', versionLabel: 'revision',
  errorRateQuery: 'fixture_error_rate', versionComparisonQuery: 'fixture_by_version',
}

it('loads a saved profile, edits it, and saves it with the current session', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ profile: sample }))
    .mockResolvedValueOnce(Response.json({ profile: { ...sample, service: 'api' } }))
  vi.stubGlobal('fetch', fetcher)
  const view = render(<IncidentProfileForm origin="https://dsh.example.com" lang="zh" />)
  const input = await view.findByDisplayValue('web')
  fireEvent.change(input, { target: { value: 'api' } })
  fireEvent.click(view.getByRole('button', { name: '保存指标配置' }))
  await view.findByText('已保存。下次开始或续办排障时会读取这份配置。')
  const post = fetcher.mock.calls[1]
  expect(post?.[0]).toBe('https://dsh.example.com/user-incident-profile')
  expect(post?.[1]?.credentials).toBe('include')
  expect((post?.[1]?.body as URLSearchParams).get('service')).toBe('api')
})

it('preserves input after a rejected save', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ profile: sample }))
    .mockResolvedValueOnce(Response.json({ error: 'invalid_profile' }, { status: 400 })))
  const view = render(<IncidentProfileForm origin="https://dsh.example.com" lang="zh" />)
  fireEvent.change(await view.findByDisplayValue('web'), { target: { value: 'api' } })
  fireEvent.click(view.getByRole('button', { name: '保存指标配置' }))
  await waitFor(() => {
    expect(view.getByRole('status').textContent).toContain('请检查必填项')
    expect(view.getByDisplayValue('api')).toBeDefined()
  })
})
