// Scrollable Markdown table with Copy as Markdown and Copy as CSV actions.
import { useRef, type ComponentProps } from 'react'
import { CopyBtn } from './MarkdownCodeBlock.js'

function csvCell(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  return /[",\r\n]/.test(normalized) ? `"${normalized.replaceAll('"', '""')}"` : normalized
}

function serializeTableToCsv(table: HTMLTableElement): string {
  const rows = [...table.querySelectorAll(':scope > thead > tr, :scope > tbody > tr, :scope > tr')]
  const lines: string[] = []
  for (const row of rows) {
    const cells = [...row.children].filter((c) => c.tagName === 'TH' || c.tagName === 'TD')
    if (!cells.length) continue
    lines.push(cells.map((c) => csvCell(c.textContent ?? '')).join(','))
  }
  return lines.join('\r\n')
}

function serializeTableToMarkdown(table: HTMLTableElement): string {
  const rows = [...table.querySelectorAll(':scope > thead > tr, :scope > tbody > tr, :scope > tr')]
  const lines: string[] = []
  let emittedSep = false
  for (const row of rows) {
    const cells = [...row.children].filter((c) => c.tagName === 'TH' || c.tagName === 'TD')
    if (!cells.length) continue
    lines.push(`| ${cells.map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim().replaceAll('|', '\\|')).join(' | ')} |`)
    if (!emittedSep) {
      const markers = cells.map((cell) => {
        const align = (cell as HTMLElement).style?.textAlign || cell.getAttribute('align') || ''
        if (align === 'center') return ':-:'
        if (align === 'right') return '--:'
        if (align === 'left') return ':--'
        return '---'
      })
      lines.push(`|${markers.join('|')}|`)
      emittedSep = true
    }
  }
  return lines.join('\n')
}

export function MarkdownTable({
  tableSrc,
  children,
  ...props
}: ComponentProps<'table'> & { tableSrc?: string }) {
  const containerRef = useRef<HTMLDivElement>(null)

  const getMd = (): string => {
    if (tableSrc) return tableSrc
    const table = containerRef.current?.querySelector('table')
    return table ? serializeTableToMarkdown(table) : ''
  }

  const getCsv = (): string => {
    const table = containerRef.current?.querySelector('table')
    return table ? serializeTableToCsv(table) : ''
  }

  return (
    <div className="md-table" ref={containerRef}>
      <div className="md-table-scroll">
        <table {...props}>{children}</table>
      </div>
      <div className="md-table-actions" data-find-skip="">
        <CopyBtn key="md" get={getMd} label="md.copyMd" testid="table-copy-md" />
        <span aria-hidden="true">·</span>
        <CopyBtn key="csv" get={getCsv} label="md.copyCsv" testid="table-copy-csv" />
      </div>
    </div>
  )
}
