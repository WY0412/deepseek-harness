import { createElement } from 'react'
/** Browser entries for ACK credentials and the cloud incident workspace. */
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { ACK_BUNDLE, readControlOrigin, readJson } from './credentials.ts'
import { CredentialForm } from './CredentialForm.tsx'
import { IncidentWorkspace, type IncidentRequest } from './IncidentWorkspace.tsx'

export const inject = { required: ['slots'], optional: ['uiWorkspace'] }
const PANEL = 'ops-incidents' as MainPanelId

function IncidentIcon({ size }: { size: number }) {
  return createElement('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.7, 'aria-hidden': true,
  }, createElement('rect', { x: 4, y: 5, width: 16, height: 16, rx: 3 }),
  createElement('path', { d: 'M9 5V3h6v2M7 13h3l2-4 2 7 2-3h2' }))
}

export function apply(ctx: Context): void {
  const doc = (globalThis as { document?: Document }).document
  const origin = readControlOrigin(doc)
  if (!origin) return
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config', key: ACK_BUNDLE,
  }, CredentialForm))

  const request: IncidentRequest = async (query, form, signal) => {
    const url = new URL('/user-incidents', origin)
    url.search = query.toString()
    const response = await fetch(url, {
      credentials: 'include', ...(signal ? { signal } : {}), ...(form ? { method: 'POST', body: form } : {}),
    })
    const body = await readJson(response)
    if (!response.ok) throw new Error(response.status === 409 ? 'conflict' : 'incident_request_failed')
    return body as Awaited<ReturnType<IncidentRequest>>
  }
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL, order: 11, label: () => '运维任务',
  }, IncidentIcon))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: PANEL,
    inject: () => ({
      request,
      onResume: (taskId: string, pending?: boolean) => {
        ctx.uiWorkspace?.startSession(undefined, {
          prompt: pending
            ? `请调用 dsh_incident_resume 读取待确认的运维任务 ${taskId}，帮我确认集群、命名空间、具体对象和时间窗。可以列出有权访问的 ACK 集群，目标确认前先不要取证。`
            : `请调用 dsh_incident_resume 续办运维任务 ${taskId}。沿用已确认的目标与时间窗，继续补齐缺失证据。`,
          clearPreviousDraft: false,
        })
      },
    }),
  }, IncidentWorkspace))
}
