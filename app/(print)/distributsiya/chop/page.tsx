'use client'

// Distributsiya -> documents (SD "Накладные"): ?doc=invoice|warehouse|loading|ttn|registry&date=&ids=
import { PrintDocs } from '@/components/distribution/print/PrintDocs'

export default function DistPrintPage() {
  return <PrintDocs />
}
