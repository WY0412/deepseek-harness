import { IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useState, type FormEvent } from 'react'
import css from './IncidentWorkspace.module.css'

const scenarios = {
  http_5xx: { label: '服务 5xx', icon: '↗', description: '查错误率、异常时段和版本差异', target: '服务名' },
  release_failed: { label: '发布失败', icon: '↻', description: '查发布进度、目标版本和失败事件', target: 'Deployment 名' },
  pod_restart: { label: 'Pod 反复重启', icon: '◫', description: '查重启次数、退出原因和相关事件', target: '完整 Pod 名' },
  unclassified: { label: '未分类事故', icon: '⋯', description: '先按异常现象收集证据', target: '对象名称' },
} as const

type Scenario = keyof typeof scenarios
type Cursor = { beforeAt: string; beforeId: string }
type Target = {
  description?: string; pending?: boolean; clusterId?: string; namespace?: string; service?: string
  windowStart?: string; windowEnd?: string; expectedRevision?: string; sources?: { window?: string; clusterId?: string; namespace?: string; service?: string }
}
type Task = {
  taskId: string; scenario: Scenario; phase: string; outcome?: string | null
  target: Target; updatedAt: string; revision: number
}
type Event = {
  eventId: string; revision: number; createdAt: string
  payload: { kind: string; summary?: string; reference?: string; phase?: string; evidenceRefs?: string[] }
}
type Response = { tasks?: Task[]; next?: Cursor | null; task?: Task; events?: Event[] }
export type IncidentRequest = (query: URLSearchParams, form?: URLSearchParams, signal?: AbortSignal) => Promise<Response>
type Form = { description: string; clusterId: string; namespace: string; service: string; start: string; end: string; expectedRevision: string }
const blank: Form = { description: '', clusterId: '', namespace: '', service: '', start: '', end: '', expectedRevision: '' }
const statuses: Record<string, string> = {
  scope: '待执行', collecting: '采集中', evaluating: '评估中', waiting_diagnosis: '等待诊断',
  sufficient: '证据充分', partial: '部分完成', needs_human: '需人工介入', cancelled: '已取消',
}
const eventNames: Record<string, string> = { target: '目标已确认', phase: '阶段更新', evidence: '取证记录', timing: '首条模型响应', decision: '排查判断', finish: '结案' }
const title = (task: Task) => task.target.description || task.target.service || scenarios[task.scenario]?.label || task.scenario
const label = (task: Task) => task.phase === 'finished' ? statuses[task.outcome ?? ''] ?? '已结案'
  : task.target.pending ? '待确认目标' : statuses[task.phase] ?? '进行中'
const date = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
const query = (values: Record<string, string>) => new URLSearchParams(values)

function Scope({ target, scenario }: { target: Target; scenario: Scenario }) {
  const source = (field: 'clusterId' | 'namespace' | 'service') => target.sources?.[field] === 'user' || target.pending
    ? '用户填写' : '来源未记录'
  return <>{target.pending && <p className={css.muted}>目标待确认。请先确认集群、命名空间和对象，再开始取证。</p>}<dl className={css.scope}>
    <div><dt>ACK 集群 ID · {source('clusterId')}</dt><dd>{target.clusterId || '待确认'}</dd></div>
    <div><dt>命名空间 · {source('namespace')}</dt><dd>{target.namespace || '待确认'}</dd></div>
    <div><dt>{scenarios[scenario].target} · {source('service')}</dt><dd>{target.service || '待确认'}</dd></div>
    <div><dt>目标时间窗 · {target.sources?.window === 'default' ? '系统默认 · 最近 30 分钟' : target.sources?.window === 'user' ? '用户指定' : '来源未记录'}</dt><dd>{date(target.windowStart)} → {date(target.windowEnd)}</dd></div>
    {target.expectedRevision && <div><dt>版本 · 用户指定</dt><dd>{target.expectedRevision}</dd></div>}
  </dl></>
}

const statusOptions = [
  { id: '', label: '全部状态' }, { id: 'open', label: '待确认与进行中' }, { id: 'finished', label: '已结案' },
]
const scenarioOptions = [
  { id: '', label: '全部场景' },
  ...Object.entries(scenarios).map(([id, item]) => ({ id, label: item.label })),
]

function HistoryFilter({ label, value, options, onChange }: {
  label: string
  value: string
  options: readonly { id: string; label: string }[]
  onChange(value: string): void
}) {
  const [open, setOpen] = useState(false)
  const current = options.find(option => option.id === value)?.label
  return <Menu open={open} items={options} selectedId={value} align="end" portal autoFocus
    onClose={() => setOpen(false)} onSelect={id => { onChange(id); setOpen(false) }}
    anchor={<button type="button" className={css.filterTrigger} aria-label={`${label} · ${current}`}
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
      {current}<IconChevronDownOutlineRegular size={14} aria-hidden="true" />
    </button>} />
}

export function IncidentWorkspace({ request, onResume }: { request: IncidentRequest; onResume(taskId: string, pending?: boolean): void }) {
  const [tasks, setTasks] = useState<Task[]>([])
  const [next, setNext] = useState<Cursor | null>(null)
  const [status, setStatus] = useState('')
  const [filter, setFilter] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, refresh] = useState(0)
  const [creating, setCreating] = useState(false)
  const [scenario, setScenario] = useState<Scenario | undefined>()
  const [form, setForm] = useState<Form>(blank)
  const [preview, setPreview] = useState<Target>()
  const [requestId, setRequestId] = useState('')
  const [saving, setSaving] = useState(false)
  const [detail, setDetail] = useState<Task>()
  const [events, setEvents] = useState<Event[]>([])
  const [edit, setEdit] = useState<Task>()
  const makeQuery = (cursor?: Cursor | null) => query({
    ...(status ? { status } : {}), ...(filter ? { scenario: filter } : {}), ...(cursor ?? {}),
  })

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void request(makeQuery(), undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) { setTasks(result.tasks ?? []); setNext(result.next ?? null) }
    }).catch(() => {
      if (!controller.signal.aborted) setError('暂时无法读取任务，请刷新重试。')
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [request, status, filter, revision])

  function openCreate(task?: Task) {
    setCreating(true); setDetail(undefined); setEdit(task); setScenario(task?.scenario)
    setForm({
      ...blank, description: task?.target.description ?? '', clusterId: task?.target.clusterId ?? '',
      namespace: task?.target.namespace ?? '', service: task?.target.service ?? '',
      expectedRevision: task?.target.expectedRevision ?? '',
    }); setPreview(undefined)
    setRequestId(crypto.randomUUID()); setError('')
  }

  function review(event: FormEvent) {
    event.preventDefault()
    const now = new Date()
    if (Boolean(form.start) !== Boolean(form.end)) { setError('请同时填写开始和结束时间。'); return }
    const start = form.start ? new Date(form.start) : new Date(now.getTime() - 30 * 60_000)
    const end = form.end ? new Date(form.end) : now
    if (!(end > start)) { setError('结束时间必须晚于开始时间。'); return }
    setError('')
    setPreview({
      clusterId: form.clusterId.trim(), namespace: form.namespace.trim(), service: form.service.trim(),
      windowStart: start.toISOString(), windowEnd: end.toISOString(),
      expectedRevision: form.expectedRevision.trim(), sources: { window: form.start ? 'user' : 'default', clusterId: 'user', namespace: 'user', service: 'user' },
    })
  }

  async function save(draft: boolean) {
    if (!scenario || saving) return
    setSaving(true); setError('')
    try {
      const result = await request(query({}), query({
        action: edit ? 'confirm' : draft ? 'draft' : 'create', requestId, scenario,
        description: form.description.trim(),
        ...(edit ? { taskId: edit.taskId, revision: String(edit.revision) } : {}),
        ...(draft ? { clusterId: form.clusterId.trim(), namespace: form.namespace.trim(),
          service: form.service.trim(), expectedRevision: form.expectedRevision.trim() } : {}),
        ...(preview ? {
          clusterId: preview.clusterId ?? '', namespace: preview.namespace ?? '', service: preview.service ?? '',
          windowStart: preview.windowStart ?? '', windowEnd: preview.windowEnd ?? '',
          expectedRevision: preview.expectedRevision ?? '', windowSource: preview.sources?.window ?? 'user',
        } : {}),
      }))
      if (!result.task) throw new Error('missing task')
      setCreating(false); refresh(value => value + 1)
      await openDetail(result.task)
    } catch (err) {
      setError(err instanceof Error && err.message === 'conflict'
        ? '任务已更新，请关闭表单并重新打开任务。' : '保存失败，输入已保留。请检查目标后重试。')
    } finally { setSaving(false) }
  }

  async function openDetail(task: Task) {
    setCreating(false); setDetail(task); setEvents([]); setError('')
    try {
      const collected: Event[] = []
      let after = 0
      for (let page = 0; page < 10; page += 1) {
        const result = await request(query({ taskId: task.taskId, after: String(after) }))
        if (!result.task || !result.events) throw new Error('missing task')
        collected.push(...result.events)
        after = collected.at(-1)?.revision ?? 0
        if (after >= result.task.revision || !result.events.length) {
          setDetail(current => current?.taskId === task.taskId ? result.task : current)
          setEvents(collected)
          return
        }
      }
      setEvents(collected)
      setError('当前展示前 1000 条事件。')
    } catch { setError('无法更新任务记录，请重新打开后重试。') }
  }

  async function more() {
    try {
      const result = await request(makeQuery(next))
      setTasks(old => [...old, ...(result.tasks ?? []).filter(task => !old.some(item => item.taskId === task.taskId))])
      setNext(result.next ?? null)
    } catch { setError('读取下一页失败。') }
  }

  const taskScenario = scenario && scenarios[scenario]
  return <main className={css.workspace}>
    <div className={css.content}>
      <header className={css.header}>
        <div><h1>运维任务</h1><p>创建排障、跟进证据和查看结案记录。任务在最后更新后保留 30 天。</p></div>
        {!creating && <button className={css.primary} onClick={() => openCreate()}>新建任务</button>}
      </header>
      {error && <p role="alert" className={css.error}>{error}</p>}
      {creating ? <section className={css.surface} aria-label="新建任务">
        <div className={css.sectionHead}><div><h2>{edit ? '确认执行目标' : '新建运维任务'}</h2><p>{taskScenario ? taskScenario.description : '选择你要排查的异常类型。'}</p></div>
          <button className={css.ghost} onClick={() => setCreating(false)}>返回列表</button></div>
        {!edit && <div className={css.scenarios}>{Object.entries(scenarios).map(([key, item]) =>
          <button key={key} className={css.scenario} aria-pressed={scenario === key} onClick={() => {
            setScenario(key as Scenario); setPreview(undefined); setRequestId(crypto.randomUUID())
          }}><span className={css.glyph} aria-hidden="true">{item.icon}</span><strong>{item.label}</strong><small>{item.description}</small></button>)}</div>}
        {taskScenario && (preview ? <div className={css.preview}>
          <h3>确认查询范围</h3><p>实际取证将沿用以下目标。时间按当前设备时区展示。</p>
          <Scope target={preview} scenario={scenario} />
          <div className={css.actions}><button className={css.ghost} onClick={() => { setPreview(undefined); setRequestId(crypto.randomUUID()) }}>返回修改</button>
            <button className={css.primary} disabled={saving} onClick={() => void save(false)}>{edit ? '确认目标' : '确认并创建'}</button></div>
        </div> : <form className={css.form} onSubmit={review}>
          <label className={css.full}>异常描述<textarea maxLength={500} value={form.description} placeholder="例如，CSI 容器昨晚反复重启" onChange={event => setForm({ ...form, description: event.target.value })} /></label>
          <label>ACK 集群 ID<input required value={form.clusterId} onChange={event => setForm({ ...form, clusterId: event.target.value })} /></label>
          <label>命名空间<input required value={form.namespace} onChange={event => setForm({ ...form, namespace: event.target.value })} /></label>
          <label>{taskScenario.target}<input required value={form.service} onChange={event => setForm({ ...form, service: event.target.value })} /></label>
          {scenario === 'release_failed' && <label>目标 Git SHA<input required pattern="[a-f0-9]{40}" value={form.expectedRevision} onChange={event => setForm({ ...form, expectedRevision: event.target.value })} /></label>}
          <label>开始时间<input type="datetime-local" value={form.start} onChange={event => setForm({ ...form, start: event.target.value })} /></label>
          <label>结束时间<input type="datetime-local" value={form.end} onChange={event => setForm({ ...form, end: event.target.value })} /></label>
          <p className={css.full + ' ' + css.muted}>时间留空时使用最近 30 分钟。目标暂不明确时可先保存待确认任务。</p>
          <div className={css.full + ' ' + css.actions}>
            {!edit && <button type="button" className={css.ghost} disabled={saving || !form.description.trim()} onClick={() => void save(true)}>保存待确认任务</button>}
            <button className={css.primary}>预览执行范围</button>
          </div>
        </form>)}
      </section> : detail ? <section className={css.surface}>
        <div className={css.sectionHead}><div><span className={css.status}>{label(detail)}</span><h2>{title(detail)}</h2><p>{scenarios[detail.scenario]?.label} · {detail.taskId}</p></div>
          <button className={css.ghost} onClick={() => setDetail(undefined)}>返回列表</button></div>
        <Scope target={detail.target} scenario={detail.scenario} />
        <div className={css.actions}>{detail.phase !== 'finished' && (detail.target.pending
          ? <><button className={css.ghost} onClick={() => onResume(detail.taskId, true)}>请 Agent 协助确认</button>
            <button className={css.primary} onClick={() => openCreate(detail)}>确认目标</button></>
          : <button className={css.primary} onClick={() => onResume(detail.taskId)}>在对话中继续</button>)}</div>
        <h3 className={css.timelineTitle}>任务时间线</h3>
        {events.length ? <ol className={css.events}>{events.map(event => <li key={event.eventId}>
          <strong>{eventNames[event.payload.kind] ?? event.payload.kind}</strong><small>{date(event.createdAt)}</small>
          <p>{event.payload.summary ?? event.payload.reference ?? event.payload.phase}</p>
          {event.payload.evidenceRefs?.length ? <ul>{event.payload.evidenceRefs.map(ref => <li key={ref}>{ref}</li>)}</ul> : null}
        </li>)}</ol> : <p className={css.muted}>暂无事件</p>}
      </section> : <section className={css.surface}>
        <div className={css.sectionHead}><h2>任务历史</h2><div className={css.filters}>
          <HistoryFilter label="任务状态" value={status} options={statusOptions} onChange={setStatus} />
          <HistoryFilter label="排障场景" value={filter} options={scenarioOptions} onChange={setFilter} />
          <button className={css.ghost} onClick={() => refresh(value => value + 1)}>刷新</button>
        </div></div>
        {loading ? <p className={css.empty} role="status">正在读取任务…</p>
          : !tasks.length ? <p className={css.empty}>暂无任务</p>
          : <ul className={css.tasks}>{tasks.map(task => <li key={task.taskId}>
            <button className={css.row} onClick={() => void openDetail(task)}>
              <span className={css.glyph} aria-hidden="true">{scenarios[task.scenario]?.icon}</span>
              <span className={css.taskTitle}><strong>{title(task)}</strong><small>{scenarios[task.scenario]?.label} · {task.target.namespace ? task.target.namespace + '/' + task.target.service : '目标待确认'}</small></span>
              <span className={css.status} data-closed={task.phase === 'finished'}>{label(task)}</span>
              <time dateTime={task.updatedAt}>{date(task.updatedAt)}</time><span aria-hidden="true">›</span>
            </button>
          </li>)}</ul>}
        {next && <button className={css.ghost} onClick={() => void more()}>加载更多</button>}
      </section>}
    </div>
  </main>
}
