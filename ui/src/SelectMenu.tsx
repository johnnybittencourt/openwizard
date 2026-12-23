// Styled keyboard-operable select dropdown built on the native Popover API (Pop).
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { Pop } from './App.js'
import { CheckIcon, ChevronDownIcon } from './icons.js'

export type SelectOption<T extends string = string> = {
  value: T
  label: string
  mark?: ReactNode /* drawn before the label */
}

/** Arrow keys, Home and End move the focus between a menu's items. */
export function moveFocus(e: KeyboardEvent<HTMLElement>, selector: string): void {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)]
  const idx = items.indexOf(document.activeElement as HTMLElement)
  const next = e.key === 'ArrowDown' ? (idx + 1) % items.length
    : e.key === 'ArrowUp' ? (idx <= 0 ? items.length : idx) - 1
    : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : -1
  if (next < 0 || !items[next]) return
  e.preventDefault()
  items[next]?.focus()
}

export function SelectMenu<T extends string = string>({
  value,
  options,
  onChange,
  label,
  title,
  testid,
  className,
  align = 'left',
  width = 200,
  disabled = false,
}: {
  value: T
  options: readonly SelectOption<T>[]
  onChange(value: T): void
  label: string
  title?: string
  testid?: string
  className?: string
  align?: 'left' | 'right'
  width?: number
  disabled?: boolean
}) {
  const current = options.find((o) => o.value === value) ?? options[0]
  return (
    <Pop
      className={className ? `select-chip ${className}` : 'select-chip'}
      testid={testid}
      label={label}
      title={title ?? current?.label ?? label}
      align={align}
      width={width}
      disabled={disabled}
      button={
        <>
          {current?.mark}
          <span className="select-chip-label">{current?.label ?? ''}</span>
          <ChevronDownIcon size={13} />
        </>
      }
    >
      {(close) => (
        <SelectList
          value={value}
          options={options}
          label={label}
          onPick={(next) => {
            onChange(next)
            close()
          }}
        />
      )}
    </Pop>
  )
}

function SelectList<T extends string>({
  value,
  options,
  label,
  onPick,
}: {
  value: T
  options: readonly SelectOption<T>[]
  label: string
  onPick(value: T): void
}) {
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const active = el.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? el.querySelector<HTMLButtonElement>('[role="option"]')
    active?.focus()
  }, [])

  return (
    <div ref={listRef} className="menu select-menu" role="listbox" aria-label={label} onKeyDown={(e) => moveFocus(e, '[role="option"]')}>
      {options.map((opt) => {
        const selected = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role="option"
            aria-selected={selected}
            className="menu-item select-menu-opt"
            onClick={() => onPick(opt.value)}
          >
            {opt.mark}
            <span className="select-menu-text">{opt.label}</span>
            <span className="menu-check" aria-hidden="true">
              {selected && <CheckIcon size={13} />}
            </span>
          </button>
        )
      })}
    </div>
  )
}
