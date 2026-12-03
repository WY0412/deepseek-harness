import { describe, expect, it } from 'vitest'
import { runAckEvidence } from '../src/ack-evidence.ts'

describe('ACK evidence', () => {
  it('retries a transient failure once within the same window', async () => {
    const calls: Record<string, unknown>[] = []
    const result = await runAckEvidence('ack_list_workload_events', {}, new AbortController().signal,
      performance.now() + 25_000, 60_000, async (args) => {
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

it('restricts evidence behavior to the cloud ACK tools', async () => {
  const { isAckEvidence } = await import('../src/ack-evidence.ts')
  expect(isAckEvidence('ack', 'ack_read_pod_logs')).toBe(true)
  expect(isAckEvidence('ack', 'list_clusters')).toBe(false)
  expect(isAckEvidence('other', 'ack_read_pod_logs')).toBe(false)
})

function failure(overrides: Record<string, unknown> = {}) {
  return { content: [], structuredContent: { schema_version: 1, status: 'failed',
    retryable: true, error_code: 'BUSY', ...overrides } }
}

it.each([
  { content: [] },
  { content: ['bad block'] },
  { content: [{}] },
  { content: [{ text: 3 }] },
  { content: [{ text: 'invalid json' }] },
  { content: [{ text: 'null' }] },
  { content: [{ text: '3' }] },
  { content: [{ text: '{"status":"failed"}' }] },
  { content: [{ text: '{"schema_version":2}' }] },
  failure({ retryable: false }),
  failure({ error_code: 429 }),
  failure({ error_code: 'FORBIDDEN' }),
  failure({ retry_after_ms: 11_000 }),
])('keeps the original result when no valid retry is permitted', async (response) => {
  let calls = 0
  const result = await runAckEvidence('ack_read_pod_logs', {}, new AbortController().signal,
    performance.now() + 25_000, 60_000, async () => { calls += 1; return response })
  expect(result).toBe(response)
  expect(calls).toBe(1)
})

it('handles the v1 result inside a text block and retries once', async () => {
  const response = { content: [{ text: JSON.stringify(failure().structuredContent) }] }
  let calls = 0
  await runAckEvidence('ack_read_pod_logs', {}, new AbortController().signal,
    performance.now() + 25_000, 60_000, async () => { calls += 1; return response })
  expect(calls).toBe(2)
})

it.each(['preflight', 'transport', 'backoff', 'after-backoff'])('honors cancellation at %s', async (stage) => {
  const controller = new AbortController()
  if (stage === 'preflight') controller.abort()
  const result = await runAckEvidence('ack_read_pod_logs', {}, controller.signal,
    performance.now() + 25_000, 60_000, async () => {
      if (stage === 'transport') {
        controller.abort()
        throw new Error('cancelled transport')
      }
      return failure()
    }, async () => {
      controller.abort()
      if (stage === 'backoff') throw new Error('cancelled backoff')
    })
  expect(result.structuredContent?.error_code).toBe('CANCELLED')
})

it('returns the first result when backoff drains the budget', async () => {
  const response = failure()
  const result = await runAckEvidence('ack_read_pod_logs', {}, new AbortController().signal,
    performance.now() + 25_000, 550, async () => response,
    async () => { await new Promise(resolve => setTimeout(resolve, 560)) })
  expect(result).toBe(response)
})

it.each([true, false])('classifies transport failure with timeout=%s', async (timeout) => {
  const result = await runAckEvidence('ack_read_pod_logs', {}, new AbortController().signal,
    performance.now() + 25_000, 25, async (_args, signal) => {
      if (timeout) await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }) })
      throw new Error('transport failure')
    })
  expect(result.structuredContent?.error_code).toBe(timeout ? 'DEADLINE_EXCEEDED' : 'MCP_TRANSPORT')
})

it('shares one deadline in a turn and allocates a fresh deadline in a new turn', async () => {
  const { ackPhaseDeadline } = await import('../src/ack-evidence.ts')
  let turn!: (payload: unknown, next: () => Promise<boolean>) => Promise<boolean>
  const deadline = ackPhaseDeadline({ on: (_event: string, handler: typeof turn) => { turn = handler } } as never)
  expect(deadline()).toBeGreaterThan(performance.now())
  let first = 0
  await turn({}, async () => {
    first = deadline()
    await Promise.resolve()
    expect(deadline()).toBe(first)
    return true
  })
  await turn({}, async () => {
    expect(deadline()).toBeGreaterThan(first)
    return true
  })
})
