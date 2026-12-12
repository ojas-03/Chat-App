type Listener = (...args: unknown[]) => void

export class Emitter<E extends Record<string, unknown[]>> {
  private listeners = new Map<keyof E, Set<Listener>>()

  on<K extends keyof E>(k: K, fn: (...args: E[K]) => void): () => void {
    let set = this.listeners.get(k)
    if (!set) this.listeners.set(k, (set = new Set()))
    const listener = fn as unknown as Listener
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  emit<K extends keyof E>(k: K, ...args: E[K]): void {
    for (const fn of Array.from(this.listeners.get(k) ?? [])) fn(...args)
  }
}
