import { describe, expect, it } from 'vitest'
import { runAckEvidence } from '../src/ack-evidence.ts'

describe('ACK evidence', () => {
  it('retries a transient failure once within the same window', async () => {
    const calls: Record<string, unknown>[] = []
    const result = await runAckEvidence('ack_list_workload_events', {}, new AbortController().signal,
      performance.now() + 25_000, 60_000, async args => {
        calls.push(args)
        return { content: [], structuredContent: { schema_version: 1,
          status: calls.length === 1 ? 'failed' : 'success', retryable: true, error_code: 'BUSY' } }
      }, async () => {})
    expect(result.structuredContent?.status).toBe('success')
    expect(calls).toHaveLength(2)
    expect(calls[0]?.window_end).toEqual(calls[1]?.window_end)
  })

  it('preserves partial evidence and never retries it', async () => {
    const partial = { content: [], structuredContent: { schema_version: 1,
      status: 'partial', retryable: true, error_code: 'UPSTREAM_ERROR' } }
    let calls = 0
    const result = await runAckEvidence('ack_get_workload_status', {}, new AbortController().signal,
      performance.now() + 25_000, 60_000, async () => {
        calls += 1
        return partial
      }, async () => {})
    expect(calls).toBe(1)
    expect(result).toBe(partial)
  })

  it('stops before transport when the shared budget is exhausted', async () => {
    const result = await runAckEvidence('ack_get_workload_status', {}, new AbortController().signal,
      performance.now() - 1, 60_000, async () => {
        throw new Error('unexpected MCP call')
      })
    expect(result.structuredContent?.error_code).toBe('DEADLINE_EXCEEDED')
  })
})
