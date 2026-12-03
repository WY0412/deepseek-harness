import { CredentialForm } from './CredentialForm.tsx'
import { IncidentProfileForm } from './IncidentProfileForm.tsx'
import { readControlOrigin } from './credentials.ts'
import css from './CredentialForm.module.css'

export function AckSettings() {
  const doc = (globalThis as { document?: Document }).document
  const origin = readControlOrigin(doc)
  if (!doc || !origin) return null
  return (
    <>
      <CredentialForm />
      <div className={css.root}>
        <IncidentProfileForm origin={origin} lang={doc.documentElement.lang || 'zh'} />
      </div>
    </>
  )
}
