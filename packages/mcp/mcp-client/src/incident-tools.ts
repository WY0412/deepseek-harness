import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { captureIncidentDiagnosis, captureIncidentEvidence, captureIncidentMetric, captureScenarioEvidence, incidentHistory, incidentRecord, incidentTimes, parseIncidentMetricProfile, type IncidentMetricProfile } from './incident-capture.ts'
import { activeTurnTraceState } from '@deepseek-ai/dsh-trace'
import { assessIncident, IncidentClient, IncidentRequestError, type IncidentScenario } from './incident.ts'
import { AsyncLocalStorage } from 'node:async_hooks'

const output: ToolDefinition['output'] = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

const string = { type: 'string' } as const
const identifier = { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' } as const
const revision = { type: 'integer', minimum: 0 } as const
const metricConfig = {
  type: 'object', additionalProperties: false,
  properties: { errorRateQuery: string, versionComparisonQuery: string, versionLabel: string },
  required: ['errorRateQuery', 'versionComparisonQuery', 'versionLabel'],
} as const

async function request(call: () => Promise<unknown>) {
  try {
    return await call()
  } catch (error) {
    if (!(error instanceof IncidentRequestError)) {
      return { status: 'unavailable', message: '任务记录暂时不可用，请保留已取得的证据后重试。' }
    }
    if (error.status === 409) return { status: 'conflict', message: '任务版本已更新，请续办读取最新版本。' }
    if (error.status === 404) return { status: 'missing', message: '找不到可访问的任务，请核对任务 ID。' }
    if (error.status === 401) return { status: 'denied', message: '当前租约无法访问排障任务。' }
    if (error.status === 400) return { status: 'invalid', message: '请核对任务目标、事件内容与时间窗。' }
    return { status: 'unavailable', message: '保存失败，请在结论中标明任务记录未保存。' }
  }
}

export function registerIncidentTools(ctx: Context, origin: string, profile?: IncidentMetricProfile) {
  const client = new IncidentClient(origin)
  const active = new WeakMap<object, { taskId: string; target: unknown; scenario: unknown; metricProfile?: IncidentMetricProfile }>()
  const turn = new AsyncLocalStorage<{ agent: object; firstModelAt?: string }>()
  ctx.on('agent/turn', ({ agent }, next) => turn.run({ agent }, next))
  ctx.on('llm/stream', (_options, next) => {
    const current = turn.getStore()
    const stream = next()
    if (!current) return stream
    return (async function* () {
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta' && chunk.text.trim() && current.firstModelAt === undefined) {
          current.firstModelAt = new Date().toISOString()
        }
        yield chunk
      }
    })()
  })

  async function metricProfile(signal: AbortSignal) {
    try {
      return parseIncidentMetricProfile(await client.profile(signal)) ?? profile
    } catch {
      return profile
    }
  }

  function profileKey(value: IncidentMetricProfile) {
    return createHash('sha256').update(JSON.stringify([
      value.clusterId, value.namespace, value.service, value.errorRateQuery,
      value.versionComparisonQuery, value.versionLabel,
    ])).digest('hex').slice(0, 24)
  }

  function metricQueries(target: unknown, profile?: IncidentMetricProfile) {
    const scope = incidentRecord(target)
    if (!profile || scope.clusterId !== profile.clusterId || scope.namespace !== profile.namespace
      || scope.service !== profile.service) return undefined
    const parameters = { cluster_id: profile.clusterId, start_time: scope.windowStart, end_time: scope.windowEnd }
    return {
      errorRate: { ...parameters, promql: profile.errorRateQuery },
      versionComparison: { ...parameters, promql: profile.versionComparisonQuery },
    }
  }

  async function persistFirstResponse(taskId: string, signal: AbortSignal) {
    const current = turn.getStore()
    if (!current?.firstModelAt) return
    const history = await incidentHistory(after => client.resume(taskId, after, signal))
    if (!history || history.task.phase === 'finished' || typeof history.task.revision !== 'number'
      || typeof history.task.createdAt !== 'string'
      || Date.parse(current.firstModelAt) < Date.parse(history.task.createdAt)
      || history.events.some(row => incidentRecord(row.payload).kind === 'timing')) return
    await client.append(taskId, randomUUID(), history.task.revision, {
      kind: 'timing', point: 'first_model_response', observedAt: current.firstModelAt,
    }, signal)
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const selected = exec.agent && active.get(exec.agent)
    if (!selected || !exec.name.startsWith('mcp__ack__') || exec.name === 'mcp__ack__list_clusters') return next()
    const scope = incidentRecord(selected.target)
    if (scope.pending === true) {
      return { kind: 'deny', reason: '任务目标待确认。请在运维任务页确认集群、命名空间、对象和时间窗后再续办。' }
    }
    const input = incidentRecord(exec.arguments)
    if ((typeof input.cluster_id === 'string' && input.cluster_id !== scope.clusterId)
      || (typeof input.namespace === 'string' && input.namespace !== scope.namespace)) {
      return { kind: 'deny', reason: '本次查询超出已确认的集群或命名空间。' }
    }
    const nested = incidentRecord(input.object)
    const object = input.name ?? input.pod ?? input.workload ?? nested.name
    if (typeof nested.namespace === 'string' && nested.namespace !== scope.namespace) {
      return { kind: 'deny', reason: '本次查询的对象命名空间与已确认的范围不符。' }
    }
    if (exec.name === 'mcp__ack__ack_list_workload_events' || exec.name === 'mcp__ack__ack_read_pod_logs') {
      const until = Date.parse(String(scope.windowEnd))
      const from = Date.parse(String(scope.windowStart))
      const end = Date.parse(String(input.window_end ?? scope.windowEnd))
      const seconds = input.lookback_seconds
      if (typeof input.window_end !== 'string' || typeof seconds !== 'number'
        || !Number.isFinite(end) || end > until || end - seconds * 1000 < from) {
        return { kind: 'deny', reason: '请显式填写 window_end 和 lookback_seconds，查询须落在已确认的任务时间窗内。' }
      }
    }
    if ((selected.scenario === 'pod_restart' || selected.scenario === 'release_failed')
      && typeof object === 'string' && object !== scope.service) {
      return { kind: 'deny', reason: '本次查询的对象与任务已确认的对象不符。' }
    }
    return next()
  })

  ctx.on('tools/execute', async (exec, next) => {
    const selected = exec.agent && active.get(exec.agent)
    const started = performance.now()
    const result = await next()
    const elapsedMs = Math.round(performance.now() - started)
    if (!selected || exec.signal.aborted) return result
    const direct = captureScenarioEvidence(selected.scenario, exec.name, exec.arguments, result, selected.target)
      ?? captureIncidentEvidence(exec.name, result, selected.target)
      ?? (selected.scenario === 'http_5xx' ? captureIncidentMetric(exec.name, exec.arguments, result, selected.target, selected.metricProfile) : undefined)
    const diagnosis = exec.name === 'mcp__ack__diagnose_resource' || exec.name === 'mcp__ack__get_diagnose_resource_result'
    if (!direct && !diagnosis) return result
    try {
      const previous = diagnosis
        ? await incidentHistory(after => client.resume(selected.taskId, after, exec.signal))
        : undefined
      const evidence = direct ?? captureIncidentDiagnosis(exec.name, exec.arguments, result, selected.target, previous?.events ?? [])
      if (!evidence) return result
      await persistFirstResponse(selected.taskId, exec.signal)
      const snapshot = incidentRecord(await client.resume(selected.taskId, 0, exec.signal))
      const current = incidentRecord(snapshot.task)
      if (typeof current.revision !== 'number' || current.phase === 'finished') return result
      const eventId = randomUUID()
      const metric = selected.metricProfile
      const key = metric && (evidence.kind === 'error_rate' || evidence.kind === 'version_comparison')
        ? `${profileKey(metric)}:` : ''
      const reference = `${evidence.kind}:${key}${eventId}`
      const traceId = activeTurnTraceState()?.rootSpan?.spanContext().traceId
      const event = { kind: 'evidence' as const, reference, outcome: evidence.status, ...(traceId === undefined ? {} : { traceId }),
        ...('diagnosisId' in evidence && typeof evidence.diagnosisId === 'string' ? { diagnosisId: evidence.diagnosisId } : {}), elapsedMs }
      try {
        await client.append(selected.taskId, eventId, current.revision, event, exec.signal)
      } catch (error) {
        if (!(error instanceof IncidentRequestError) || error.status !== 409) throw error
        const latest = incidentRecord(incidentRecord(await client.resume(selected.taskId, 0, exec.signal)).task)
        if (typeof latest.revision !== 'number' || latest.phase === 'finished') throw error
        await client.append(selected.taskId, eventId, latest.revision, event, exec.signal)
      }
      return { ...result, content: [...result.content, { type: 'text', text: `任务证据引用：${reference}` }] }
    } catch {
      return {
        ...result,
        content: [...result.content, { type: 'text', text: '本次工具结果已返回，任务证据关联未保存。' }],
      }
    }
  })
  ctx.tools.register({
    name: 'dsh_incident_start',
    description: 'Start an incident at the user’s request. For release_failed, service is the Deployment name and expectedRevision is the target Git SHA. For pod_restart, service is the exact Pod name. Keep the taskId for explicit continuation.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        scenario: { type: 'string', enum: ['http_5xx', 'release_failed', 'pod_restart', 'unclassified'] },
        clusterId: string, namespace: string, service: string, windowStart: string, windowEnd: string, expectedRevision: string, metrics: metricConfig,
      },
      required: ['clusterId', 'namespace', 'service', 'windowStart', 'windowEnd'],
    },
    output,
    async execute(args, exec) {
      const { scenario = 'http_5xx', metrics, ...target } = args as Parameters<IncidentClient['create']>[0]
        & { scenario?: IncidentScenario; metrics?: object }
      const result = await request(() => client.create(target, 'req031-v1', exec.signal, scenario))
      const taskId = incidentRecord(result).taskId
      if (exec.agent && typeof taskId === 'string') {
        const supplied = metrics && parseIncidentMetricProfile({ profile: { ...metrics, ...target } })
        const profile = scenario === 'http_5xx' ? supplied ?? await metricProfile(exec.signal) : undefined
        active.set(exec.agent, { taskId, target, scenario, ...(profile ? { metricProfile: profile } : {}) })
        return { taskId, scenario, metricQueries: metricQueries(target, profile) ?? null }
      }
      return result
    },
  })
  ctx.tools.register({
    name: 'dsh_incident_resume',
    description: 'Read the incident and its events using its exact taskId. Respect its confirmed scope. For 5xx, supply service-scoped metrics here if the user provides them or you have discovered reliable queries.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { taskId: identifier, after: revision, metrics: metricConfig }, required: ['taskId'],
    },
    output,
    async execute(args, exec) {
      const { taskId, after, metrics } = args as { taskId: string; after?: number; metrics?: object }
      const result = await request(() => client.resume(taskId, after, exec.signal))
      const task = incidentRecord(incidentRecord(result).task)
      const supplied = metrics && parseIncidentMetricProfile({ profile: { ...metrics, ...incidentRecord(task.target) } })
      const previous = exec.agent && active.get(exec.agent)
      const profile = task.scenario === 'http_5xx' && task.phase !== 'finished'
        ? supplied ?? (previous?.taskId === taskId ? previous.metricProfile : undefined) ?? await metricProfile(exec.signal)
        : undefined
      if (exec.agent && previous?.taskId === taskId && task.taskId === taskId && task.phase === 'finished') active.delete(exec.agent)
      if (exec.agent && task.taskId === taskId && task.phase !== 'finished') {
        active.set(exec.agent, { taskId, target: task.target, scenario: task.scenario,
          ...(profile ? { metricProfile: profile } : {}) })
      }
      const snapshot = incidentRecord(result)
      if ((after ?? 0) === 0 && Array.isArray(snapshot.events)) {
        return { ...snapshot, timings: incidentTimes(task, snapshot.events.map(incidentRecord)),
          metricQueries: metricQueries(task.target, profile) ?? null }
      }
      return result
    },
  })
  ctx.tools.register({
    name: 'dsh_incident_record',
    description: 'Record an event on the explicitly active incident. Use the actual task revision and a unique eventId, reuse it on retry. Only record sanitized summaries and evidence references from this task. Do not include prompts, raw logs or credentials. Sufficient requires evidence appropriate to the incident scenario. Unclassified incidents can be partial or handed to a human.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: identifier, eventId: identifier, revision,
        event: {
          type: 'object', additionalProperties: false, required: ['kind'],
          properties: {
            kind: { type: 'string', enum: ['phase', 'decision', 'finish'] },
            phase: { type: 'string', enum: ['scope', 'collecting', 'waiting_diagnosis', 'evaluating'] },
            outcome: { type: 'string', enum: ['sufficient', 'partial', 'needs_human', 'cancelled'] },
            source: { type: 'string', enum: ['model', 'user'] },
            summary: { type: 'string', minLength: 1, maxLength: 500, pattern: '^[^\\r\\n]+$' },
            evidenceRefs: { type: 'array', items: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$' }, maxItems: 20 },
          },
          allOf: [
            { if: { properties: { kind: { const: 'phase' } } }, then: { required: ['phase'] } },
            { if: { properties: { kind: { const: 'decision' } } }, then: { required: ['source', 'summary', 'evidenceRefs'] } },
            { if: { properties: { kind: { const: 'finish' } } }, then: { required: ['outcome', 'summary', 'evidenceRefs'] } },
          ],
        },
      },
      required: ['taskId', 'eventId', 'revision', 'event'],
    },
    output,
    async execute(args, exec) {
      const { taskId, eventId, revision: expected, event } = args as {
        taskId: string
        eventId: string
        revision: number
        event: Parameters<IncidentClient['append']>[3]
      }
      return request(async () => {
        if (event.kind === 'finish' || event.kind === 'decision') {
          if (!Array.isArray(event.evidenceRefs)) {
            return { status: 'invalid', field: 'evidenceRefs', message: '缺少 evidenceRefs。没有证据时传空数组。' }
          }
          if (event.kind === 'finish' && !['sufficient', 'partial', 'needs_human', 'cancelled'].includes(event.outcome)) {
            return { status: 'invalid', field: 'outcome', message: '非法 outcome。可选 sufficient、partial、needs_human 或 cancelled。' }
          }
        }
        if (event.kind === 'finish') {
          const history = await incidentHistory(after => client.resume(taskId, after, exec.signal))
          if (history?.events.some(row => row.eventId === eventId)) {
            return client.append(taskId, eventId, expected, event, exec.signal)
          }
          if (!history || history.task.revision !== expected) {
            return { status: 'conflict', message: '任务证据已更新，请续办后重新提交结论。' }
          }
          const saved = history.events.map(row => incidentRecord(row.payload))
            .filter(item => item.kind === 'evidence' && typeof item.reference === 'string')
          if (event.evidenceRefs.some(reference => !saved.some(item => item.reference === reference))) {
            return { status: 'invalid_evidence', message: '结论包含不属于本任务的证据引用。' }
          }
          if (event.outcome === 'sufficient') {
            const relevant = saved.filter(item => typeof item.reference === 'string' && event.evidenceRefs.includes(item.reference))
            const selected = exec.agent && active.get(exec.agent)
            const metrics = selected?.taskId === taskId ? selected.metricProfile : undefined
            const key = metrics ? profileKey(metrics) : undefined
            const verified = history.task.scenario === 'http_5xx' && key
              ? relevant.filter(item => typeof item.reference === 'string' && item.reference.split(':')[1] === key)
              : relevant
            const assessment = assessIncident(history.task.scenario ?? 'http_5xx', verified)
            if (assessment.outcome !== 'sufficient') {
              return { status: 'insufficient_evidence', ...assessment,
                message: '尚缺少当前场景所需的证据。' }
            }
          }
        }
        return client.append(taskId, eventId, expected, event, exec.signal)
      })
    },
  })
}
