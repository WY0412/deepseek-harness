import { setTimeout as delay } from 'node:timers/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'

const TOOLS = new Set(['ack_get_workload_status', 'ack_list_workload_events', 'ack_read_pod_logs'])
const RETRY_CODES = new Set(['BUSY', 'RATE_LIMITED', 'DEADLINE_EXCEEDED', 'UPSTREAM_ERROR'])

export function isAckEvidence(serverName: string, toolName: string): boolean {
  return serverName === 'ack' && TOOLS.has(toolName)
}

export function ackPhaseDeadline(ctx: Context): () => number {
  const phases = new AsyncLocalStorage<{ deadline?: number }>()
  ctx.on('agent/turn', (_turn, next) => phases.run({}, next))
  return () => {
    const phase = phases.getStore()
    return phase === undefined ? performance.now() + 25_000 : phase.deadline ??= performance.now() + 25_000
  }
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
  async function attempt(timeout: number): Promise<T | ReturnType<typeof clientFailure>> {
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
    try {
      return await send({ ...target, remaining_ms: timeout }, attemptSignal, timeout)
    } catch {
      if (signal.aborted) return clientFailure('CANCELLED')
      return clientFailure(attemptSignal.aborted ? 'DEADLINE_EXCEEDED' : 'MCP_TRANSPORT')
    }
  }
  if (signal.aborted) return clientFailure('CANCELLED')
  const initial = Math.floor(deadline - performance.now())
  if (initial <= 0) return clientFailure('DEADLINE_EXCEEDED')
  const result = await attempt(initial)
  const outcome = evidenceContent(result)
  if (outcome?.status !== 'failed' || outcome.retryable !== true
    || typeof outcome.error_code !== 'string' || !RETRY_CODES.has(outcome.error_code)) return result
  const retryAfter = typeof outcome.retry_after_ms === 'number' ? outcome.retry_after_ms : 0
  const wait = Math.max(500, retryAfter)
  if (deadline - performance.now() <= wait) return result
  try {
    await pause(wait, signal)
  } catch {
    return clientFailure('CANCELLED')
  }
  if (signal.aborted) return clientFailure('CANCELLED')
  const retryTimeout = Math.floor(deadline - performance.now())
  return retryTimeout > 0 ? attempt(retryTimeout) : result
}
