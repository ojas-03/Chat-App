// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { expect, test } from 'vitest'
import MessageBubble from '../../../src/app/components/MessageBubble.vue'
import type { StoredMessage } from '../../../src/core/storage/stores'

const waiting = {
  localId: 'l1',
  kind: 'text',
  body: 'hello',
  status: 'waiting',
  direction: 'out',
  createdAt: '2026-12-14T10:00:00.000Z',
} as StoredMessage

test('a waiting message is a button naming the partner; clicking asks for a resend', async () => {
  const w = mount(MessageBubble, { props: { message: waiting, partnerName: 'Bob' } })
  const button = w.get('button')
  expect(button.text()).toContain('Waiting for Bob to come online')
  await button.trigger('click')
  expect(w.emitted('retryWaiting')).toHaveLength(1)
})

test('a sent message is not a button', () => {
  const w = mount(MessageBubble, {
    props: { message: { ...waiting, status: 'sent' } as StoredMessage, partnerName: 'Bob' },
  })
  expect(w.find('button').exists()).toBe(false)
  expect(w.text()).not.toContain('Waiting for')
})
