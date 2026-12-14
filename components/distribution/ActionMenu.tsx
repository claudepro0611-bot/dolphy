'use client'

// SD-style toolbar button with a drop-down menu ("Добавить ▾", "Накладные ▾",
// "Групповая обработка ▾").

import type { ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'

export interface ActionMenuItem { key: string; label: string; icon?: ReactNode; onClick: () => void; disabled?: boolean; separatorBefore?: boolean; danger?: boolean }

export function ActionMenu({ label, icon, items, primary, badge, disabled }: {
  label: string
  icon?: ReactNode
  items: ActionMenuItem[]
  primary?: boolean
  badge?: number
  disabled?: boolean
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        className={cn(
          'inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors disabled:opacity-40',
          primary
            ? 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white'
            : 'border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800',
        )}
      >
        {icon}
        {label}
        {badge ? <span className="rounded-full bg-blue-600 px-1.5 text-[11px] font-semibold leading-5 text-white">{badge}</span> : null}
        <ChevronDown className="h-3.5 w-3.5 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56">
        <DropdownMenuGroup>
          {items.map(it => (
            <div key={it.key}>
              {it.separatorBefore && <DropdownMenuSeparator />}
              <DropdownMenuItem disabled={it.disabled} onClick={it.onClick} className={cn('gap-2', it.danger && 'text-red-600 dark:text-red-400')}>
                {it.icon}
                {it.label}
              </DropdownMenuItem>
            </div>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
