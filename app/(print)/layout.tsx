// Print pages (Distributsiya documents): no sidebar / header, white sheet, so
// long documents print across pages instead of being clipped by the app shell.
export default function PrintLayout({ children }: { children: React.ReactNode }) {
  return <div className="min-h-screen bg-white text-black">{children}</div>
}
