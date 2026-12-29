import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'
import { IconButton } from '../ui/button'

/** A toolbar button. Pressing it keeps the focus in the editor. */
export function Tool(props: {
  label: string
  shortcut?: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <IconButton
      label={props.label}
      shortcut={props.shortcut}
      disabled={props.disabled}
      aria-pressed={props.active}
      onMouseDown={(e) => e.preventDefault()}
      onClick={props.onClick}
      className={cn(props.active && 'bg-accent-soft text-accent hover:bg-accent-soft hover:text-accent')}
    >
      {props.children}
    </IconButton>
  )
}

export function Divider() {
  return <span className="mx-1.5 h-4 w-px shrink-0 bg-line" />
}
