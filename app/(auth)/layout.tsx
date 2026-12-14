export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen bg-gray-50 p-3 transition-colors duration-200 dark:bg-gray-950 sm:p-6">
      <div className="flex w-full flex-col rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
        {children}
      </div>
    </div>
  )
}
