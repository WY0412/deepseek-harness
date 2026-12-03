export function incidentRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

const evidenceTools = new Map([
  ['mcp__ack__ack_get_workload_status', 'workload_status'],
  ['mcp__ack__ack_list_workload_events', 'events'],
  ['mcp__ack__ack_read_pod_logs', 'pod_logs'],
])

export function captureIncidentEvidence(toolName: string, result: unknown, target: unknown) {
  const kind = evidenceTools.get(toolName)
  if (kind === undefined) return
  const envelope = incidentRecord(result)
  if (envelope.isError !== false) return
  const payload = incidentRecord(incidentRecord(envelope.value).structuredContent)
  const scope = incidentRecord(payload.scope)
  const expected = incidentRecord(target)
  if (payload.schema_version !== 1 || typeof expected.clusterId !== 'string'
    || scope.cluster_id !== expected.clusterId || scope.namespace !== expected.namespace) return
  const status = payload.status
  if (status !== 'success' && status !== 'empty' && status !== 'partial') return
  return { kind, status }
}

export interface IncidentMetricProfile {
  clusterId: string
  namespace: string
  service: string
  errorRateQuery: string
  versionComparisonQuery: string
  versionLabel: string
}

export function parseIncidentMetricProfile(response: unknown): IncidentMetricProfile | undefined {
  const value = incidentRecord(incidentRecord(response).profile)
  const { clusterId, namespace, service, errorRateQuery, versionComparisonQuery, versionLabel } = value
  if (typeof clusterId !== 'string' || typeof namespace !== 'string' || typeof service !== 'string'
    || typeof errorRateQuery !== 'string' || typeof versionComparisonQuery !== 'string' || typeof versionLabel !== 'string') return
  return { clusterId, namespace, service, errorRateQuery, versionComparisonQuery, versionLabel }
}

export function captureIncidentMetric(
  name: string, args: unknown, result: unknown, target: unknown, profile: IncidentMetricProfile | undefined,
) {
  if (name !== 'mcp__ack__query_prometheus' || profile === undefined) return
  const scope = incidentRecord(target)
  const query = incidentRecord(args)
  if (scope.clusterId !== profile.clusterId || scope.namespace !== profile.namespace || scope.service !== profile.service
    || query.cluster_id !== profile.clusterId || query.preset || typeof scope.windowStart !== 'string'
    || typeof scope.windowEnd !== 'string' || typeof query.start_time !== 'string' || typeof query.end_time !== 'string'
    || Date.parse(query.start_time) !== Date.parse(scope.windowStart)
    || Date.parse(query.end_time) !== Date.parse(scope.windowEnd)) return
  const kind = query.promql === profile.errorRateQuery ? 'error_rate'
    : query.promql === profile.versionComparisonQuery ? 'version_comparison' : undefined
  if (!kind) return

  const envelope = incidentRecord(result)
  const payload = incidentRecord(incidentRecord(envelope.value).structuredContent)
  if (envelope.isError !== false || payload.error || payload.truncated !== false
    || payload.resultType !== 'matrix' || !Array.isArray(payload.result)) return
  const valid = (entry: unknown) => {
    const samples = incidentRecord(entry).values
    return Array.isArray(samples) && samples.some((point: unknown) =>
      Array.isArray(point) && typeof point[1] === 'string' && point[1].trim() !== '' && Number.isFinite(Number(point[1])))
  }
  const series = payload.result.filter(valid)
  if (kind === 'error_rate' && series.length === 0) return
  if (kind === 'version_comparison') {
    const versions = new Set(series.map(entry => incidentRecord(incidentRecord(entry).metric)[profile.versionLabel])
      .filter((value): value is string => typeof value === 'string' && value.length > 0))
    if (versions.size < 2) return
  }
  return { kind, status: 'success' as const }
}

export async function incidentHistory(
  read: (after: number) => Promise<unknown>,
): Promise<{ task: Record<string, unknown>; events: Record<string, unknown>[] } | undefined> {
  const events: Record<string, unknown>[] = []
  let revision: number | undefined
  let after = 0
  for (let page = 0; page < 10; page += 1) {
    const snapshot = incidentRecord(await read(after))
    const task = incidentRecord(snapshot.task)
    if (typeof task.revision !== 'number' || !Array.isArray(snapshot.events)) return
    revision ??= task.revision
    if (revision !== task.revision) return
    for (const value of snapshot.events) {
      const row = incidentRecord(value)
      if (typeof row.revision !== 'number' || row.revision !== after + 1) return
      after = row.revision
      events.push(row)
    }
    if (after === revision) return { task, events }
    if (snapshot.events.length === 0) return
  }
}

export function captureIncidentDiagnosis(
  name: string, args: unknown, result: unknown, target: unknown, previous: readonly Record<string, unknown>[],
) {
  const input = incidentRecord(args)
  const scope = incidentRecord(target)
  const envelope = incidentRecord(result)
  const data = incidentRecord(incidentRecord(envelope.value).structuredContent)
  const id = data.diagnosis_id
  if (input.cluster_id !== scope.clusterId || envelope.isError !== false || data.error
    || typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(id)) return
  if (name === 'mcp__ack__diagnose_resource' && input.resource_type === 'service'
    && typeof input.resource_target === 'string' && data.status === '已创建') {
    try {
      const resource = incidentRecord(JSON.parse(input.resource_target))
      if (resource.namespace === scope.namespace && resource.name === scope.service) {
        return { kind: 'diagnosis', status: 'pending' as const, diagnosisId: id }
      }
    } catch {
      return
    }
  }
  if (name === 'mcp__ack__get_diagnose_resource_result' && input.diagnose_task_id === id
    && previous.some((row) => {
      const payload = incidentRecord(row.payload)
      return payload.kind === 'evidence' && payload.diagnosisId === id && payload.outcome === 'pending'
    })) {
    return { kind: 'diagnosis', status: data.status === 'COMPLETED' ? 'success' as const : 'pending' as const, diagnosisId: id }
  }
}

export function incidentTimes(task: Record<string, unknown>, events: readonly Record<string, unknown>[]) {
  const firstModel = events.map(row => incidentRecord(row.payload))
    .find(item => item.kind === 'timing' && item.point === 'first_model_response')
  const firstEvidence = events.find((row) => {
    const item = incidentRecord(row.payload)
    return item.kind === 'evidence' && item.outcome === 'success' && typeof item.reference === 'string'
      && /^(error_rate|version_comparison|release_progress|release_failure_event|pod_restart_count|pod_restart_event):/.test(item.reference)
  })
  const duration = (end: unknown) => {
    if (typeof end !== 'string' || typeof task.createdAt !== 'string') return null
    const elapsed = Date.parse(end) - Date.parse(task.createdAt)
    return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null
  }
  return {
    firstModelResponseMs: duration(firstModel?.observedAt),
    firstEffectiveEvidenceMs: duration(firstEvidence?.createdAt),
    taskDurationMs: duration(task.finishedAt),
  }
}

export function captureScenarioEvidence(scenario: unknown, name: string, args: unknown, result: unknown, target: unknown) {
  const input = incidentRecord(args)
  const scope = incidentRecord(target)
  const envelope = incidentRecord(result)
  const value = incidentRecord(envelope.value)
  const payload = incidentRecord(value.structuredContent)
  if (envelope.isError !== false || payload.error || input.cluster_id !== scope.clusterId || input.namespace !== scope.namespace) return
  if (scenario === 'release_failed' && name === 'mcp__ack__describe_release'
    && typeof scope.expectedRevision === 'string' && input.expected_revision === scope.expectedRevision
    && input.workload === scope.service && payload.focus === scope.service && Array.isArray(payload.workloads)) {
    const deployment = payload.workloads.map(incidentRecord).find(item => item.name === scope.service)
    if (deployment && typeof deployment.ready === 'number' && typeof deployment.desired === 'number'
      && (deployment.ready < deployment.desired || payload.helm_status === 'failed' || payload.stop === 'not_this_revision')) {
      return { kind: 'release_progress', status: 'success' as const }
    }
  }
  if (payload.schema_version !== 1 || payload.status !== 'success' || !Array.isArray(payload.data)
    || incidentRecord(payload.coverage).complete !== true || input.name !== scope.service) return
  if (scenario === 'pod_restart' && name === 'mcp__ack__ack_get_workload_status' && input.kind === 'Pod') {
    const restartCount = payload.data.map(incidentRecord).some(item => item.name === scope.service
      && Array.isArray(item.containers) && item.containers.map(incidentRecord)
      .some(container => typeof container.restarts === 'number' && container.restarts >= 2))
    if (restartCount) return { kind: 'pod_restart_count', status: 'success' as const }
  }
  if (name !== 'mcp__ack__ack_list_workload_events') return
  const actual = incidentRecord(payload.scope)
  if (typeof scope.windowStart !== 'string' || typeof scope.windowEnd !== 'string'
    || typeof actual.window_start !== 'string' || typeof actual.window_end !== 'string'
    || Date.parse(actual.window_start) !== Date.parse(scope.windowStart)
    || Date.parse(actual.window_end) !== Date.parse(scope.windowEnd)) return
  const reasons = payload.data.map(incidentRecord)
  if (scenario === 'release_failed' && input.kind === 'Deployment'
    && reasons.some(item => typeof item.reason === 'string' && /^(FailedCreate|ReplicaFailure|ProgressDeadlineExceeded|FailedScheduling)$/.test(item.reason))) {
    return { kind: 'release_failure_event', status: 'success' as const }
  }
  if (scenario === 'pod_restart' && input.kind === 'Pod'
    && reasons.some(item => typeof item.reason === 'string' && /^(BackOff|OOMKilling|OOMKilled|Unhealthy|Failed)$/.test(item.reason))) {
    return { kind: 'pod_restart_event', status: 'success' as const }
  }
}
