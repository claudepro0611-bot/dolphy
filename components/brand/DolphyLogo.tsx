import Image from 'next/image'
import { cn } from '@/lib/utils'

// Dolphy brand: the "D" mark (a dolphin leaping out of a wave inside the
// letter D) and the wordmark where that mark is the D of "Dolphy".
// Files in public/brand: *-dark.png = white D / white text for dark
// backgrounds (the navy sidebar, dark mode).
// onDark: always the light-on-dark version (the sidebar is navy in both themes).

export function DolphyMark({ className, onDark }: { className?: string; onDark?: boolean }) {
  const cls = cn('h-7 w-auto select-none', className)
  if (onDark) return <Image src="/brand/dolphy-mark-dark.png" alt="" width={512} height={434} aria-hidden="true" className={cls} />
  return (
    <>
      <Image src="/brand/dolphy-mark.png" alt="" width={512} height={434} aria-hidden="true" className={cn(cls, 'dark:hidden')} />
      <Image src="/brand/dolphy-mark-dark.png" alt="" width={512} height={434} aria-hidden="true" className={cn(cls, 'hidden dark:block')} />
    </>
  )
}

export function DolphyLogo({ className, onDark }: { className?: string; onDark?: boolean }) {
  const img = 'h-8 w-auto select-none'
  return (
    <span className={cn('inline-flex items-center', className)}>
      {onDark ? (
        <Image src="/brand/dolphy-wordmark-dark.png" alt="Dolphy" width={900} height={254} priority className={img} />
      ) : (
        <>
          <Image src="/brand/dolphy-wordmark.png" alt="Dolphy" width={900} height={254} priority className={cn(img, 'dark:hidden')} />
          <Image src="/brand/dolphy-wordmark-dark.png" alt="Dolphy" width={900} height={254} priority className={cn(img, 'hidden dark:block')} />
        </>
      )}
    </span>
  )
}
