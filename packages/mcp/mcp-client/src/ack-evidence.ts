import { setTimeout as delay } from 'node:timers/promises'

const TOOLS = new Set(['ack_get_workload_status', 'ack_list_workload_events', 'ack_read_pod_logs'])
const RETRY_CODES = new Set(['BUSY', 'RATE_LIMITED', 'DEADLINE_EXCEEDED', 'UPSTREAM_ERROR'])

export function isAckEvidence(serverName: string, toolName: string): boolean {
  return serverName === 'ack' && TOOLS.has(toolName)
}

interface EvidenceResult {
  content: unknown[]
  structuredContent?: unknown
}

function clientFailure(errorCode: string) {
  const structuredContent = {
    schema_version: 1, status: errorCode === 'CANCELLED' ? 'cancelled' : 'failed',
    error_code: errorCode, failure_stage: 'mcp_client', retryable: false, scope: null,
    coverage: { complete: false, pages: 0, truncated: false, truncation_reasons: [] },
    data: [],
  }
  return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] }
}

function evidenceContent(result: EvidenceResult): Record<string, unknown> | undefined {
  const structured = result.structuredContent
  if (typeof structured === 'object' && structured !== null
    && 'schema_version' in structured && structured.schema_version === 1) {
    return structured as Record<string, unknown>
  }
  const block = result.content[0]
  if (typeof block !== 'object' || block === null || !('text' in block) || typeof block.text !== 'string') return
  try {
    const value: unknown = JSON.parse(block.text)
    if (typeof value === 'object' && value !== null && 'schema_version' in value && value.schema_version === 1) {
      return value as Record<string, unknown>
    }
  } catch {
    return
  }
}

export async function runAckEvidence<T extends EvidenceResult>(
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  phaseDeadline: number,
  configuredTimeout: number,
  send: (args: Record<string, unknown>, signal: AbortSignal, timeout: number) => Promise<T>,
  pause = async (ms: number, signal: AbortSignal) => { await delay(ms, undefined, { signal }) },
): Promise<T | ReturnType<typeof clientFailure>> {
  const deadline = Math.min(phaseDeadline, performance.now() + Math.min(10_000, configuredTimeout))
  const target = tool === 'ack_get_workload_status' ? args : { ...args, window_end: new Date().toISOString() }
  let last: T | undefined
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal.aborted) return clientFailure('CANCELLED')
    const timeout = Math.floor(deadline - performance.now())
    if (timeout <= 0) return last ?? clientFailure('DEADLINE_EXCEEDED')
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
    try {
      last = await send({ ...target, remaining_ms: timeout }, attemptSignal, timeout)
    } catch {
      if (signal.aborted) return clientFailure('CANCELLED')
      return clientFailure(attemptSignal.aborted ? 'DEADLINE_EXCEEDED' : 'MCP_TRANSPORT')
    }
    const outcome = evidenceContent(last)
    if (attempt === 1 || outcome?.status !== 'failed' || outcome.retryable !== true
      || typeof outcome.error_code !== 'string' || !RETRY_CODES.has(outcome.error_code)) return last
    const retryAfter = typeof outcome.retry_after_ms === 'number' ? outcome.retry_after_ms : 0
    const wait = Math.max(500, retryAfter)
    if (deadline - performance.now() <= wait) return last
    try {
      await pause(wait, signal)
    } catch {
      return clientFailure('CANCELLED')
    }
  }
  return last ?? clientFailure('DEADLINE_EXCEEDED')
}
