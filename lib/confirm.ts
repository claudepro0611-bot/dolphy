// In-app replacement for window.confirm(). The native dialog blocks the whole
// renderer (it froze browser automation for 30 s during the zavod audit) and
// ignores the design system. Usage: `if (!(await confirmAction(msg))) return`.
// Rendered by <ConfirmHost /> (mounted once in components/Providers.tsx).

export interface ConfirmRequest {
  id: number
  message: string
  destructive: boolean
  resolve: (ok: boolean) => void
}

type Listener = (req: ConfirmRequest | null) => void

let current: ConfirmRequest | null = null
let nextId = 1
const listeners = new Set<Listener>()

function emit() {
  listeners.forEach(l => l(current))
}

export function subscribeConfirm(listener: Listener): () => void {
  listeners.add(listener)
  listener(current)
  return () => { listeners.delete(listener) }
}

export function confirmAction(message: string, opts: { destructive?: boolean } = {}): Promise<boolean> {
  // A new request supersedes an unanswered one (treated as "cancel").
  current?.resolve(false)
  return new Promise<boolean>(resolve => {
    current = { id: nextId++, message, destructive: opts.destructive ?? true, resolve }
    emit()
  })
}

export function settleConfirm(id: number, ok: boolean) {
  if (!current || current.id !== id) return
  const req = current
  current = null
  emit()
  req.resolve(ok)
}
