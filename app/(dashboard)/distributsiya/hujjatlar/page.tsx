import { redirect } from 'next/navigation'

// The generic document list was split into the Sklad pages (Kirim, Ko'chirish, ...).
export default function Page() {
  redirect('/distributsiya/kirim')
}
