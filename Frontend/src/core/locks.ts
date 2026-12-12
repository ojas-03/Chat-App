interface LockApi {
  request<T>(name: string, fn: () => Promise<T>): Promise<T>
}

const chains = new Map<string, Promise<unknown>>()

/** Runs fn exclusively among callers using the same name (across tabs when Web Locks exist). */
export function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockApi } }).navigator?.locks
  if (locks) return locks.request(name, fn)

  const prev = chains.get(name) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.catch(() => undefined)
  chains.set(name, tail)
  void tail.then(() => {
    if (chains.get(name) === tail) chains.delete(name)
  })
  return run
}
