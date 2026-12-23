// The file-surface pieces production's office viewers sit in (its fileSurfaceChrome), in this app's own look.
import type { ReactNode } from 'react'
import { useT } from '../i18n.js'

export const FILE_SURFACE_SUBHEADER_CLASS = 'ox-subheader'

export function FileSurfaceAction(props: { readonly label: string; readonly disabled?: boolean; readonly onPress: () => void; readonly children: ReactNode }) {
  return (
    <button type="button" className="icon-btn" aria-label={props.label} title={props.label} disabled={props.disabled ?? false} onClick={props.onPress}>
      {props.children}
    </button>
  )
}

export function FileSurfaceNotice(props: { readonly children: ReactNode }) {
  return <div role="status" className="ox-notice">{props.children}</div>
}

export function FileSurfaceLoading() {
  const t = useT()
  return <p className="dv-state" role="status" aria-label={t('preview.office.loading')}>…</p>
}
