import type { ToolCallOwnerProps } from '../../contract/slots.ts'
import styles from './incident-task-card.module.css'

const scenarios = {
  http_5xx: '服务 5xx 排障', release_failed: '发布失败排障',
  pod_restart: 'Pod 重启排障', unclassified: '未分类事故排障',
} as const

const phases = {
  scope: '确定范围', collecting: '收集证据', waiting_diagnosis: '等待诊断', evaluating: '评估', finished: '结束',
} as const

const outcomes = {
  sufficient: '证据充分', partial: '部分完成', needs_human: '需人工介入', cancelled: '已取消',
} as const

const outcomesNext = {
  sufficient: '查看已引用证据与处置建议。',
  partial: '核对已有证据，补齐仍无法验证的假设。',
  needs_human: '交接已有证据和待确认问题。',
  cancelled: '如需继续，请开始新的排障任务。',
} as const

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function label(value: unknown) {
  return typeof value === 'string' ? value : undefined
}

function lookup<T extends string>(dictionary: Readonly<Record<T, string>>, value: unknown) {
  return typeof value === 'string' && Object.hasOwn(dictionary, value) ? dictionary[value as T] : undefined
}

export function IncidentTaskCard({ block }: Pick<ToolCallOwnerProps, 'block'>) {
  if (!('content' in block)) return null
  const content = block.content[0]
  if (content?.type !== 'text') return null
  let response: Record<string, unknown>
  try {
    response = record(JSON.parse(content.text))
  } catch {
    return null
  }

  const task = record(response.task)
  const target = record(task.target)
  const taskId = label(task.taskId ?? response.taskId)
  const error = label(response.message)
  if (!taskId && !error) return null
  const timings = record(response.timings)
  const timingRows = [
    ['模型首响应', timings.firstModelResponseMs],
    ['首条有效证据', timings.firstEffectiveEvidenceMs],
    ['任务总耗时', timings.taskDurationMs],
  ] as const
  const phase = lookup(phases, task.phase) ?? '确定范围'
  const outcome = lookup(outcomes, task.outcome)
  const next = error ? undefined : lookup(outcomesNext, task.outcome)
    ?? (task.phase === 'waiting_diagnosis' ? '诊断报告就绪后，续办同一个任务。' : '继续收集与当前假设相关的证据。')
  const events = Array.isArray(response.events) ? response.events.map(record).slice(-12) : []
  const evidence = events.map(event => record(event.payload)).filter(event => event.kind === 'evidence')
  const summary = events.map(event => record(event.payload)).findLast(event => event.kind === 'finish' || event.kind === 'decision')
  return (
    <section className={styles.card} aria-label="排障任务">
      <header className={styles.header}>
        <div><h3>{lookup(scenarios, task.scenario ?? response.scenario) ?? '排障任务'}</h3><p>{[label(target.namespace), label(target.service)].filter(Boolean).join(' / ')}</p></div>
        <span className={styles.phase}>{error ? '暂不可用' : phase}</span>
      </header>
      <div className={styles.callout} role={error ? 'status' : undefined}>
        <strong>{error ? '任务读取或保存失败' : outcome ?? '正在核对证据'}</strong>
        <p>{error ?? label(summary?.summary) ?? '已记录排障范围。任务结论会引用本次证据。'}</p>
      </div>
      {next && <div className={styles.next}><strong>下一步</strong><p>{next}</p></div>}
      {(taskId || evidence.length > 0) && (
        <details className={styles.details}>
          <summary>排障范围与证据 {evidence.length > 0 ? `· ${evidence.length}` : ''}</summary>
          {timingRows.some(([, ms]) => typeof ms === 'number') && (
            <dl className={styles.timings}>
              {timingRows.map(([name, ms]) => typeof ms === 'number' && Number.isFinite(ms)
                ? <div key={name}><dt>{name}</dt><dd>{(ms / 1_000).toFixed(2)} 秒</dd></div> : null)}
            </dl>
          )}
          {taskId && <p>任务 ID <code>{taskId}</code></p>}
          {label(target.clusterId) && <p>集群 <code>{label(target.clusterId)}</code></p>}
          {label(target.windowStart) && <p>{label(target.windowStart)} 至 {label(target.windowEnd)}</p>}
          {evidence.length > 0
            ? <ul>{evidence.map((item, index) => (
              <li key={`${label(item.reference) ?? 'evidence'}:${index}`}>
                <code>{label(item.reference)}</code><span>{label(item.outcome)}</span>
              </li>
            ))}</ul>
            : <p>当前页没有已保存的证据。</p>}
        </details>
      )}
    </section>
  )
}
