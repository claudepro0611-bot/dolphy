import { cn } from '@/lib/utils'

// One line of the settings page: what it is on the left, the control on the right.
export function SettingRow({ title, description, children, bare = false }: {
  title: string
  description?: string
  children: React.ReactNode
  /** The child brings its own card. */
  bare?: boolean
}) {
  return (
    <section className="grid grid-cols-1 gap-3 border-b border-gray-200/70 dark:border-gray-800 py-5 first:pt-0 last:border-b-0 md:grid-cols-[minmax(0,260px)_minmax(0,1fr)] md:gap-8">
      <div>
        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{title}</h3>
        {description && <p className="mt-1 text-[12.5px] leading-relaxed text-gray-500 dark:text-gray-400">{description}</p>}
      </div>
      <div className={cn('min-w-0', !bare && 'rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 shadow-sm space-y-3')}>
        {children}
      </div>
    </section>
  )
}
