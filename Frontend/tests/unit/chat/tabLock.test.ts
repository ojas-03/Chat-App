import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { acquireActiveTab } from '../../../src/core/chat/tabLock'

interface Holder {
  reject: (e: unknown) => void
}

/** In-memory Web Locks stand-in covering exclusive locks with ifAvailable and steal. */
function createLocks() {
  let holder: Holder | null = null
  return {
    request(
      _name: string,
      opts: { ifAvailable?: boolean; steal?: boolean },
      cb: (lock: object | null) => Promise<unknown>,
    ): Promise<unknown> {
      if (holder && opts.ifAvailable) return Promise.resolve(cb(null))
      return new Promise((resolve, reject) => {
        if (holder && opts.steal) {
          holder.reject(new DOMException('Lock was stolen', 'AbortError'))
        }
        const me: Holder = { reject }
        holder = me
        cb({}).then(resolve, reject)
      })
    },
  }
}

beforeEach(() => {
  vi.stubGlobal('navigator', { locks: createLocks() })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

test('second tab reports busy', async () => {
  const onLost = vi.fn<() => void>()
  expect(await acquireActiveTab(onLost)).toBe('acquired')
  const onLost2 = vi.fn<() => void>()
  expect(await acquireActiveTab(onLost2)).toBe('busy')
  expect(onLost).not.toHaveBeenCalled()
  expect(onLost2).not.toHaveBeenCalled()
})

test('stealing calls onLost in the first tab and acquires in the second', async () => {
  const onLost1 = vi.fn<() => void>()
  await acquireActiveTab(onLost1)
  const onLost2 = vi.fn<() => void>()
  expect(await acquireActiveTab(onLost2, true)).toBe('acquired')
  await vi.waitFor(() => expect(onLost1).toHaveBeenCalledTimes(1))
  expect(onLost2).not.toHaveBeenCalled()
})

test('steal when nobody holds the lock acquires without calling anything', async () => {
  const onLost = vi.fn<() => void>()
  expect(await acquireActiveTab(onLost, true)).toBe('acquired')
  expect(onLost).not.toHaveBeenCalled()
})

test('onLost is called once', async () => {
  const onLost = vi.fn<() => void>()
  await acquireActiveTab(onLost)
  await acquireActiveTab(vi.fn<() => void>(), true)
  await acquireActiveTab(vi.fn<() => void>(), true)
  await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1))
  await new Promise((r) => setTimeout(r, 10))
  expect(onLost).toHaveBeenCalledTimes(1)
})

test('without navigator.locks it returns acquired', async () => {
  vi.stubGlobal('navigator', {})
  const onLost = vi.fn<() => void>()
  expect(await acquireActiveTab(onLost)).toBe('acquired')
  expect(onLost).not.toHaveBeenCalled()
})
