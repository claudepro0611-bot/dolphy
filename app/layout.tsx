import type { Metadata } from 'next'
import { Inter } from 'next/font/google'
import './globals.css'
import { Providers } from '@/components/Providers'
import { ToastProvider } from '@/components/ui/toast'

const inter = Inter({ subsets: ['latin'], variable: '--font-sans' })

export const metadata: Metadata = {
  title: 'Dolphy — Savdo va ombor nazorati',
  description: "Do'konlar va ishlab chiqarish uchun savdo, ombor va moliya nazorati tizimi",
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="uz" className={`${inter.variable} h-full`} suppressHydrationWarning>
      <head>
        {/* Dolphy mobile app (WebView, user agent "DolphyApp/x"): mark <html>
            before first paint so the compact app chrome applies without a
            flash (rules: html.dolphy-app in globals.css). */}
        <script dangerouslySetInnerHTML={{ __html: "if(/DolphyApp\\//.test(navigator.userAgent))document.documentElement.classList.add('dolphy-app')" }} />
      </head>
      <body className="min-h-full antialiased bg-background text-foreground">
        <Providers>
          {children}
          <ToastProvider position="top-right" />
        </Providers>
      </body>
    </html>
  )
}
