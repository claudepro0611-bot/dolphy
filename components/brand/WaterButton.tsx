import { cn } from '@/lib/utils'

/**
 * White button with a gentle water wave rolling along the bottom.
 */
export function WaterButton({
  className,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      className={cn(
        'group relative isolate h-12 w-full overflow-hidden rounded-lg bg-gray-300 p-[1.5px] dark:bg-gray-600',
        'shadow-sm transition-shadow duration-200 hover:shadow-md disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
    >
      <span className="relative flex h-full w-full items-center justify-center gap-2 overflow-hidden rounded-[7px] bg-white text-[15px] font-semibold tracking-wide text-gray-900">
        {/* rolling water */}
        <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-3 overflow-hidden">
          <svg
            className="dolphy-wave absolute bottom-0 left-0 h-full w-[200%] text-[#60C1E5]/30"
            viewBox="0 0 400 12"
            preserveAspectRatio="none"
          >
            <path
              d="M0 6c25 -6 25 -6 50 0s25 6 50 0 25 -6 50 0 25 6 50 0 25 -6 50 0 25 6 50 0 25 -6 50 0 25 6 50 0V12H0z"
              fill="currentColor"
            />
          </svg>
          <svg
            className="dolphy-wave-slow absolute bottom-0 left-0 h-2/3 w-[200%] text-[#60C1E5]/50"
            viewBox="0 0 400 12"
            preserveAspectRatio="none"
          >
            <path
              d="M0 6c25 6 25 6 50 0s25 -6 50 0 25 6 50 0 25 -6 50 0 25 6 50 0 25 -6 50 0 25 6 50 0 25 -6 50 0V12H0z"
              fill="currentColor"
            />
          </svg>
        </span>

        <span className="relative z-10 flex items-center gap-2">{children}</span>
      </span>
    </button>
  )
}
