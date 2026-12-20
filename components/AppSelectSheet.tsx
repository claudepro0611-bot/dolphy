'use client'

import { useEffect } from 'react'
import { installAppSelect } from '@/lib/app-select'

/** Bottom-sheet selects inside the mobile app only. */
export function AppSelectSheet() {
  useEffect(() => (document.documentElement.classList.contains('dolphy-app') ? installAppSelect() : undefined), [])
  return null
}
