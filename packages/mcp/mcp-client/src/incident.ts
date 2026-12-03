/** Transport and evidence rules for REQ-031 incident tasks. */
export type IncidentScenario = 'http_5xx' | 'release_failed' | 'pod_restart' | 'unclassified'

export interface IncidentTarget {
  clusterId: string
  namespace: string
  service: string
  windowStart: string
  windowEnd: string
  expectedRevision?: string
}

type Outcome = 'sufficient' | 'partial' | 'needs_human' | 'cancelled'
type Phase = 'scope' | 'collecting' | 'waiting_diagnosis' | 'evaluating'
type EvidenceKind = 'workload_status' | 'error_rate' | 'version_comparison' | 'affected_trace'
export interface IncidentEvidence {
  id: string
  kind: EvidenceKind
  complete: boolean
}

export type IncidentEvent =
  | { kind: 'phase'; phase: Phase }
  | { kind: 'timing'; point: 'first_model_response'; observedAt: string }
  | { kind: 'evidence'; reference: string; outcome: string; traceId?: string; diagnosisId?: string; elapsedMs?: number }
  | { kind: 'decision'; source: 'model' | 'user'; summary: string; evidenceRefs: string[] }
  | { kind: 'finish'; outcome: Outcome; summary: string; evidenceRefs: string[] }

const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class IncidentRequestError extends Error {
  constructor(readonly status: number) {
    super(`Incident service returned HTTP ${status}`)
  }
}

export class IncidentClient {
  constructor(private readonly origin: string, private readonly fetcher: typeof fetch = fetch) {}

  async create(target: IncidentTarget, releaseVersion: string, signal?: AbortSignal, scenario: IncidentScenario = 'http_5xx'): Promise<unknown> {
    return this.request('/_control/incidents', { target, releaseVersion, scenario }, signal)
  }

  async profile(signal?: AbortSignal): Promise<unknown> {
    return this.request('/_control/incidents/profile', undefined, signal)
  }

  async resume(taskId: string, after = 0, signal?: AbortSignal): Promise<unknown> {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid incident event cursor')
    return this.request(`${this.taskPath(taskId)}?after=${after}`, undefined, signal)
  }

  async append(taskId: string, eventId: string, revision: number, event: IncidentEvent, signal?: AbortSignal): Promise<unknown> {
    if (!TASK_ID.test(eventId)) throw new Error('Invalid incident event ID')
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid incident revision')
    return this.request(`${this.taskPath(taskId)}/events`, { eventId, revision, event }, signal)
  }

  private taskPath(taskId: string): string {
    if (!TASK_ID.test(taskId)) throw new Error('Invalid incident task ID')
    return `/_control/incidents/${taskId}`
  }

  private async request(path: string, body: object | undefined, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(5_000)
    const response = await this.fetcher(new URL(path, this.origin), {
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body === undefined ? {} : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    })
    if (!response.ok) throw new IncidentRequestError(response.status)
    return response.json() as Promise<unknown>
  }
}

/** Evidence supplied here has already been checked against the task's scope. */
export function evaluate5xx(evidence: readonly IncidentEvidence[]) {
  const rate = evidence.find(item => item.kind === 'error_rate' && item.complete)
  const differentiator = evidence.find(item => item.complete
    && (item.kind === 'version_comparison' || item.kind === 'affected_trace'))
  if (rate && differentiator) {
    return { outcome: 'sufficient' as const, evidenceRefs: [rate.id, differentiator.id], missing: [] }
  }
  return {
    outcome: 'partial' as const,
    evidenceRefs: evidence.filter(item => item.complete).map(item => item.id),
    missing: [
      ...(rate ? [] : ['error_rate']),
      ...(differentiator ? [] : ['version_comparison_or_affected_trace']),
    ],
  }
}

const requirements = {
  http_5xx: ['error_rate', 'version_comparison'],
  release_failed: ['release_progress', 'release_failure_event'],
  pod_restart: ['pod_restart_count', 'pod_restart_event'],
} as const

export function assessIncident(scenario: unknown, evidence: readonly Record<string, unknown>[]) {
  if (scenario !== 'http_5xx' && scenario !== 'release_failed' && scenario !== 'pod_restart') {
    return { outcome: 'partial', missing: ['classified_evidence_rule'] } as const
  }
  const missing = requirements[scenario].filter(kind => !evidence.some(item =>
    item.outcome === 'success' && typeof item.reference === 'string' && item.reference.startsWith(`${kind}:`),
  ))
  return { outcome: missing.length === 0 ? 'sufficient' as const : 'partial' as const, missing }
}
