import { useEffect, useState, type FormEvent } from 'react'
import { readJson } from './credentials.ts'
import css from './CredentialForm.module.css'

const fields = [
  ['clusterId', 'ACK 集群 ID', 'ACK cluster ID'],
  ['namespace', '命名空间', 'Namespace'],
  ['service', '服务名', 'Service'],
  ['versionLabel', '版本标签名', 'Version label'],
  ['errorRateQuery', '整体 5xx 错误率 PromQL', 'Overall 5xx error rate PromQL'],
  ['versionComparisonQuery', '按版本对照 PromQL', 'Version comparison PromQL'],
] as const
type Profile = Record<(typeof fields)[number][0], string>
const empty: Profile = { clusterId: '', namespace: '', service: '', versionLabel: '', errorRateQuery: '', versionComparisonQuery: '' }

function profileFrom(value: unknown): Profile | null {
  if (!value || typeof value !== 'object' || !('profile' in value)) return null
  const row = value.profile
  if (row === null) return empty
  if (typeof row !== 'object') return null
  const entries = row as Record<string, unknown>
  if (!fields.every(([key]) => typeof entries[key] === 'string')) return null
  return Object.fromEntries(fields.map(([key]) => [key, entries[key]])) as Profile
}

export function IncidentProfileForm({ origin, lang }: { origin: string; lang: string }) {
  const zh = !lang.toLowerCase().startsWith('en')
  const label = (chinese: string, english: string) => zh ? chinese : english
  const [profile, setProfile] = useState<Profile>(empty)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [saved, setSaved] = useState(false)
  const endpoint = `${origin}/user-incident-profile`
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch(endpoint, { credentials: 'include', signal: controller.signal })
        const next = profileFrom(await readJson(response))
        if (!response.ok || !next) throw new Error('profile unavailable')
        if (controller.signal.aborted) return
        setProfile(next)
        setSaved(next.service !== '')
        setLoaded(true)
      } catch {
        if (!controller.signal.aborted) {
          setMessage(zh ? '暂时无法读取配置。请确认当前会话有效后重新打开此页。'
            : 'Could not load settings. Confirm your session and reopen this page.')
        }
      }
    }
    void load()
    return () => { controller.abort() }
  }, [endpoint, zh])

  async function save() {
    setSaving(true)
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(profile),
      })
      const next = profileFrom(await readJson(response))
      if (response.ok && next) {
        setProfile(next)
        setSaved(true)
        setMessage(label('已保存。下次开始或续办排障时会读取这份配置。', 'Saved. The next start or resume will use these settings.'))
      } else {
        setMessage(response.status === 400
          ? label('请检查必填项、版本标签和两条不同的查询表达式。', 'Check required fields, the version label and both distinct queries.')
          : label('保存失败，已保留输入。请稍后重试。', 'Could not save. Your edits are still here. Try again.'))
      }
    } catch {
      setMessage(label('保存失败，已保留输入。请稍后重试。', 'Could not save. Your edits are still here. Try again.'))
    } finally {
      setSaving(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (loaded && !saving) void save()
  }

  return (
    <form className={css.card} onSubmit={submit} aria-labelledby="ack-incident-profile" aria-busy={saving}>
      <div className={css.header}>
        <span className={css.icon} aria-hidden="true">5xx</span>
        <div className={css.heading}>
          <h2 className={css.title} id="ack-incident-profile">{label('5xx 排障指标', '5xx incident metrics')}</h2>
          <p className={css.note}>{label('选择一个试运行服务。两条查询应限定到同一个服务，版本对照查询需返回版本标签。',
            'Configure one trial service. Scope both queries to that service and include the version label in the comparison.')}</p>
        </div>
      </div>
      <fieldset className={css.profileFields} disabled={!loaded || saving}>
        <legend className={css.profileLegend}>{label('目标与查询', 'Target and queries')}</legend>
        {fields.map(([key, chinese, english]) => {
          const query = key === 'errorRateQuery' || key === 'versionComparisonQuery'
          const update = (value: string) => {
            setProfile(previous => ({ ...previous, [key]: value }))
            setSaved(false)
            setMessage('')
          }
          return (
            <label key={key} className={`${css.field} ${query ? css.profileQuery : ''}`}>
              <span className={css.fieldLabel}>{label(chinese, english)}</span>
              {query
                ? <textarea className={`${css.input} ${css.queryArea}`} rows={3} required maxLength={4096}
                  spellCheck={false} value={profile[key]} onChange={(event) => { update(event.currentTarget.value) }} />
                : <input className={css.input} required maxLength={key === 'versionLabel' ? 128 : 253}
                  spellCheck={false} value={profile[key]} onChange={(event) => { update(event.currentTarget.value) }} />}
            </label>
          )
        })}
      </fieldset>
      <p className={css.note} role="status">
        {message || (loaded ? saved ? label('已保存', 'Saved') : label('配置尚未保存', 'Settings are not saved')
          : label('正在读取已保存的配置…', 'Loading saved settings…'))}
      </p>
      <div className={css.actions}>
        <button className={css.button} type="submit" disabled={!loaded || saving || saved}>
          {saving ? label('保存中…', 'Saving…') : label('保存指标配置', 'Save metric settings')}
        </button>
      </div>
    </form>
  )
}
