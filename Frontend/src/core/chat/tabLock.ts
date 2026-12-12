const LOCK_NAME = 'chatapp-active-tab'

/**
 * Takes the single-active-tab Web Lock and holds it until the tab closes.
 * Resolves 'busy' if another tab holds it (unless `steal`, which takes it over).
 * `onLost` is called once if another tab later steals the lock.
 */
export async function acquireActiveTab(
  onLost: () => void,
  steal = false,
): Promise<'acquired' | 'busy'> {
  if (typeof navigator === 'undefined' || !navigator.locks) return 'acquired'

  return new Promise((resolve, reject) => {
    let granted = false
    // ifAvailable and steal are mutually exclusive.
    const options = steal ? { steal: true } : { ifAvailable: true }

    navigator.locks
      .request(LOCK_NAME, options, (lock) => {
        if (!lock) {
          resolve('busy')
          return
        }
        granted = true
        resolve('acquired')
        // Never settles: the lock is held until the tab closes or it is stolen.
        return new Promise<void>(() => {})
      })
      .catch((err: unknown) => {
        if (granted && err instanceof DOMException && err.name === 'AbortError') onLost()
        else if (!granted) reject(err)
      })
  })
}
