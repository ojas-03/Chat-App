import { describe, expect, test } from 'vitest'
import { withLock } from '@/core/locks'
import { Emitter } from '@/core/events'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('withLock', () => {
  test('runs same-name callbacks one at a time', async () => {
    const order: string[] = []
    await Promise.all([
      withLock('x', async () => {
        order.push('a1')
        await sleep(20)
        order.push('a2')
      }),
      withLock('x', async () => {
        order.push('b1')
      }),
    ])
    expect(order).toEqual(['a1', 'a2', 'b1'])
  })
  test('continues after a failing callback', async () => {
    await expect(
      withLock('y', async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    await expect(withLock('y', async () => 7)).resolves.toBe(7)
  })
})

describe('Emitter', () => {
  test('delivers events and supports unsubscribe', () => {
    const e = new Emitter<{ msg: [string, number] }>()
    const got: Array<[string, number]> = []
    const off = e.on('msg', (a, b) => got.push([a, b]))
    e.emit('msg', 'a', 1)
    off()
    e.emit('msg', 'b', 2)
    expect(got).toEqual([['a', 1]])
  })
})
