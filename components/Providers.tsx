'use client'

import { ThemeProvider } from 'next-themes'
import { LanguageProvider } from '@/lib/i18n/LanguageContext'
import { CurrencyProvider } from '@/lib/currency/CurrencyContext'
import { ConfirmHost } from '@/components/ConfirmHost'
import { DatePickerOnClick } from '@/components/DatePickerOnClick'

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider attribute="class" defaultTheme="light" themes={['dark', 'light']} enableSystem={false} storageKey="stylepro-theme">
      <LanguageProvider>
        <CurrencyProvider>
          {children}
          <ConfirmHost />
          <DatePickerOnClick />
        </CurrencyProvider>
      </LanguageProvider>
    </ThemeProvider>
  )
}
