import { describe, expect, it } from 'vitest'
import { IncidentClient, evaluate5xx } from '../src/incident.ts'

describe('incident task handoff', () => {
  it('resumes a task with an explicit ID and bounded event cursor', async () => {
    const fetcher: typeof fetch = async (input) => {
      expect(input instanceof URL ? input.href : input).toBe('http://dsh-control.dsh.svc/_control/incidents/fb6119e0-48f8-4cf9-8782-98bc8777662e?after=3')
      return Response.json({ task: { revision: 4 }, events: [] })
    }
    const client = new IncidentClient('http://dsh-control.dsh.svc', fetcher)
    await expect(client.resume('fb6119e0-48f8-4cf9-8782-98bc8777662e', 3)).resolves.toEqual({
      task: { revision: 4 }, events: [],
    })
  })

  it('rejects task IDs that could change the endpoint path', async () => {
    const client = new IncidentClient('http://dsh-control.dsh.svc')
    await expect(client.resume('../other')).rejects.toThrow('Invalid incident task ID')
  })

  it('does not treat Pod readiness as evidence sufficient to explain 5xx', () => {
    expect(evaluate5xx([{ id: 'pod', kind: 'workload_status', complete: true }]).outcome).toBe('partial')
    expect(evaluate5xx([
      { id: 'rate', kind: 'error_rate', complete: true },
      { id: 'trace', kind: 'affected_trace', complete: true },
    ])).toMatchObject({ outcome: 'sufficient', evidenceRefs: ['rate', 'trace'] })
  })
})

it('registers the three incident actions and reads through the ToolRuntime', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const { default: ToolRuntime } = await import('@deepseek-ai/dsh-tools')
  const { ToolCallId } = await import('@deepseek-ai/dsh-llm')
  const { registerIncidentTools } = await import('../src/incident-tools.ts')
  const { vi } = await import('vitest')
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    task: { revision: 4, phase: 'waiting_diagnosis' }, events: [],
  }))
  try {
    registerIncidentTools(ctx, 'http://dsh-control.dsh.svc')
    expect(ctx.tools.schemas().map(tool => tool.name).sort()).toEqual([
      'dsh_incident_record', 'dsh_incident_resume', 'dsh_incident_start',
    ])
    const taskId = 'fb6119e0-48f8-4cf9-8782-98bc8777662e'
    const eventId = '6f2c8b41-3a97-4d05-9e63-b1f7a2c4d8e6'
    for (const [event, field] of [
      [{ kind: 'finish', outcome: 'partial', summary: 'summary' }, 'evidenceRefs'],
      [{ kind: 'finish', outcome: 'no_active_restart_loop', summary: 'summary', evidenceRefs: [] }, 'outcome'],
    ] as const) {
      const rejected = await ctx.tools.execute({ callId: ToolCallId(field), name: 'dsh_incident_record',
        arguments: { taskId, eventId, revision: 6, event }, signal: new AbortController().signal })
      expect(JSON.stringify(rejected)).toContain(field)
      expect(fetcher).not.toHaveBeenCalled()
    }
    const result = await ctx.tools.execute({ callId: ToolCallId('task-resume'), name: 'dsh_incident_resume',
      arguments: { taskId: 'fb6119e0-48f8-4cf9-8782-98bc8777662e' }, signal: new AbortController().signal })
    expect(result).toMatchObject({ isError: false, value: { task: { phase: 'waiting_diagnosis' } } })
  } finally {
    fetcher.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('automatically captures only structured ACK evidence inside the active scope', async () => {
  const { captureIncidentEvidence } = await import('../src/incident-capture.ts')
  const tool = 'mcp__ack__ack_get_workload_status'
  const response = { isError: false, value: { structuredContent: {
    schema_version: 1, status: 'partial', scope: { cluster_id: 'ack', namespace: 'dsh' }, data: ['raw log'],
  } } }
  expect(captureIncidentEvidence(tool, response, { clusterId: 'ack', namespace: 'dsh' }))
    .toEqual({ kind: 'workload_status', status: 'partial' })
  expect(captureIncidentEvidence(tool, response, { clusterId: 'ack', namespace: 'kube-system' })).toBeUndefined()
  expect(captureIncidentEvidence('mcp__other__ack_get_workload_status', response, { clusterId: 'ack', namespace: 'dsh' })).toBeUndefined()
})

it('requires a declared service/window and distinct observed versions for comparison', async () => {
  const { captureIncidentMetric } = await import('../src/incident-capture.ts')
  const target = { clusterId: 'ack', namespace: 'dsh', service: 'web',
    windowStart: '2026-12-03T09:00:00Z', windowEnd: '2026-12-03T09:05:00Z' }
  const profile = { ...target, errorRateQuery: 'rate_fixture', versionComparisonQuery: 'compare_fixture', versionLabel: 'version' }
  const args = { cluster_id: 'ack', start_time: target.windowStart, end_time: target.windowEnd, promql: 'compare_fixture' }
  const response = (versions: string[]) => ({ isError: false, value: { structuredContent: {
    resultType: 'matrix', truncated: false, result: versions.map(version => ({ metric: { version }, values: [[1, '0.05']] })),
  } } })
  const tool = 'mcp__ack__query_prometheus'
  expect(captureIncidentMetric(tool, args, response(['v1', 'v2']), target, profile))
    .toEqual({ kind: 'version_comparison', status: 'success' })
  expect(captureIncidentMetric(tool, args, response(['v1', 'v1']), target, profile)).toBeUndefined()
  expect(captureIncidentMetric(tool, { ...args, end_time: '2026-12-03T09:01:00Z' }, response(['v1', 'v2']), target, profile)).toBeUndefined()
})

it('only accepts a completed diagnostic previously attached to this task', async () => {
  const { captureIncidentDiagnosis } = await import('../src/incident-capture.ts')
  const target = { clusterId: 'ack', namespace: 'dsh', service: 'web' }
  const tool = 'mcp__ack__get_diagnose_resource_result'
  const args = { cluster_id: 'ack', diagnose_task_id: 'diag-1' }
  const result = { isError: false, value: { structuredContent: { diagnosis_id: 'diag-1', status: 'COMPLETED' } } }
  expect(captureIncidentDiagnosis(tool, args, result, target, [])).toBeUndefined()
  expect(captureIncidentDiagnosis(tool, args, result, target, [
    { payload: { kind: 'evidence', diagnosisId: 'diag-1', outcome: 'pending' } },
  ])).toMatchObject({ status: 'success', diagnosisId: 'diag-1' })
})

it('distinguishes model, effective evidence, and completion timings', async () => {
  const { incidentTimes } = await import('../src/incident-capture.ts')
  expect(incidentTimes({ createdAt: '2026-12-03T01:00:00Z', finishedAt: '2026-12-03T01:00:10Z' }, [
    { payload: { kind: 'timing', point: 'first_model_response', observedAt: '2026-12-03T01:00:01Z' } },
    { createdAt: '2026-12-03T01:00:02Z', payload: { kind: 'evidence', reference: 'workload_status:one', outcome: 'success' } },
    { createdAt: '2026-12-03T01:00:05Z', payload: { kind: 'evidence', reference: 'error_rate:two', outcome: 'success' } },
  ])).toEqual({ firstModelResponseMs: 1000, firstEffectiveEvidenceMs: 5000, taskDurationMs: 10_000 })
})

it('validates referenced evidence before recording a sufficient outcome', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const { default: ToolRuntime } = await import('@deepseek-ai/dsh-tools')
  const { ToolCallId } = await import('@deepseek-ai/dsh-llm')
  const { registerIncidentTools } = await import('../src/incident-tools.ts')
  const { vi } = await import('vitest')
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const events = ['error_rate:a', 'version_comparison:b'].map((reference, i) => ({
    revision: i + 1, payload: { kind: 'evidence', reference, outcome: 'success' },
  }))
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ task: { revision: 2 }, events }))
    .mockResolvedValueOnce(Response.json({ task: { revision: 2 }, events }))
    .mockResolvedValueOnce(Response.json({ status: 'applied', revision: 3 }))
  registerIncidentTools(ctx, 'http://dsh-control.dsh.svc')
  const run = (evidenceRefs: string[]) => ctx.tools.execute({
    callId: ToolCallId(`finish-${evidenceRefs.length}`), name: 'dsh_incident_record', signal: new AbortController().signal,
    arguments: {
      taskId: 'fb6119e0-48f8-4cf9-8782-98bc8777662e', eventId: '8bbf1253-8cb9-4033-8096-abafd1c320f3', revision: 2,
      event: { kind: 'finish', outcome: 'sufficient', summary: '已核实版本差异，继续查看受影响路径', evidenceRefs },
    },
  })
  try {
    expect(await run(['error_rate:a'])).toMatchObject({ isError: false, value: { status: 'insufficient_evidence' } })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(await run(['error_rate:a', 'version_comparison:b']))
      .toMatchObject({ isError: false, value: { status: 'applied', revision: 3 } })
    expect(fetcher).toHaveBeenCalledTimes(3)
  } finally {
    fetcher.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('uses distinct completion criteria for release, restart, and unclassified incidents', async () => {
  const { assessIncident } = await import('../src/incident.ts')
  const records = (kinds: string[]) => kinds.map(kind => ({ reference: `${kind}:fixture`, outcome: 'success' }))
  expect(assessIncident('release_failed', records(['release_progress', 'release_failure_event'])).outcome).toBe('sufficient')
  expect(assessIncident('release_failed', records(['release_progress', 'pod_restart_event'])).outcome).toBe('partial')
  expect(assessIncident('pod_restart', records(['pod_restart_count', 'pod_restart_event'])).outcome).toBe('sufficient')
  expect(assessIncident('pod_restart', records(['workload_status', 'events'])).outcome).toBe('partial')
  expect(assessIncident('unclassified', records(['release_progress', 'release_failure_event'])).outcome).toBe('partial')
})

it('requires an exact Pod target for restart evidence', async () => {
  const { captureScenarioEvidence } = await import('../src/incident-capture.ts')
  const target = { clusterId: 'ack', namespace: 'dsh', service: 'web-pod' }
  const args = { cluster_id: 'ack', namespace: 'dsh', kind: 'Pod', name: 'web-pod' }
  const result = { isError: false, value: { structuredContent: { schema_version: 1, status: 'success',
    coverage: { complete: true }, data: [{ name: 'web-pod', containers: [{ restarts: 2 }] }] } } }
  expect(captureScenarioEvidence('pod_restart', 'mcp__ack__ack_get_workload_status', args, result, target))
    .toEqual({ kind: 'pod_restart_count', status: 'success' })
  expect(captureScenarioEvidence('pod_restart', 'mcp__ack__ack_get_workload_status', { ...args, name: 'other' }, result, target))
    .toBeUndefined()
})

it('binds release diagnosis to the exact deployment and expected revision', async () => {
  const { captureScenarioEvidence } = await import('../src/incident-capture.ts')
  const target = { clusterId: 'ack', namespace: 'dsh', service: 'web', expectedRevision: 'a'.repeat(40) }
  const args = { cluster_id: 'ack', namespace: 'dsh', workload: 'web', expected_revision: target.expectedRevision }
  const result = { isError: false, value: { structuredContent: { focus: 'web', workloads: [{ name: 'web', ready: 1, desired: 3 }] } } }
  expect(captureScenarioEvidence('release_failed', 'mcp__ack__describe_release', args, result, target))
    .toEqual({ kind: 'release_progress', status: 'success' })
  expect(captureScenarioEvidence('release_failed', 'mcp__ack__describe_release', { ...args, expected_revision: 'b'.repeat(40) }, result, target))
    .toBeUndefined()
})
