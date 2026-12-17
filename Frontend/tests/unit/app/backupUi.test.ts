/// <reference lib="dom" />
// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeAll, expect, test, vi } from 'vitest'
import App from '../../../src/app/App.vue'
import { useChatStore } from '../../../src/app/stores/chat'
import { useSessionStore } from '../../../src/app/stores/session'
import MainView from '../../../src/app/views/MainView.vue'
import { WrongRecoveryKeyError, type BackupService } from '../../../src/core/backup/backupService'
import { InvalidRecoveryKeyError, parseRecoveryKey } from '../../../src/core/backup/recoveryKey'
import { UnsyncedBackupError, type ChatClient } from '../../../src/core/chat/chatClient'

// jsdom has no native dialog lifecycle. Simulate returning focus, but not initial focus.
beforeAll(() => {
  const openers = new WeakMap<HTMLDialogElement, HTMLElement>()
  HTMLDialogElement.prototype.showModal = function () {
    if (document.activeElement instanceof HTMLElement) openers.set(this, document.activeElement)
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
    openers.get(this)?.focus()
  }
})
enableAutoUnmount(afterEach)
afterEach(() => vi.restoreAllMocks())

async function setup(status: 'off' | 'on' | 'available' | 'offline' = 'off', prompt = false) {
  const pinia = createPinia()
  const session = useSessionStore(pinia)
  const backup = {
    status: vi.fn<BackupService['status']>(async () => {
      if (status === 'offline') throw new Error('offline')
      return status
    }),
    cardDismissed: vi.fn<BackupService['cardDismissed']>().mockResolvedValue(false),
    dismissCard: vi.fn<BackupService['dismissCard']>().mockResolvedValue(undefined),
    skipRestore: vi.fn<BackupService['skipRestore']>().mockResolvedValue(undefined),
    enable: vi.fn<BackupService['enable']>(),
    reset: vi.fn<BackupService['reset']>(),
    turnOff: vi.fn<BackupService['turnOff']>(),
    restore: vi.fn<BackupService['restore']>(),
  }
  vi.spyOn(session.api!.conversations, 'list').mockResolvedValue({ items: [], nextCursor: null })
  session.status = 'ready'
  session.client = {
    backup,
    stores: { messages: { latestPerConversation: async () => [] } },
    on: () => () => {},
  } as unknown as ChatClient
  session.restorePrompt = prompt
  const view = mount(App, {
    attachTo: document.body,
    global: { plugins: [pinia], stubs: { RouterView: MainView } },
  })
  await flushPromises()
  function button(name: string) {
    const selector = view.find('dialog[open]').exists() ? 'dialog[open] button' : 'button'
    const match = view
      .findAll<HTMLButtonElement>(selector)
      .find((b) => !b.element.closest('dialog:not([open])') && b.text() === name)
    if (!match) throw new Error(`Missing button: ${name}`)
    return match
  }
  async function click(name: string) {
    await button(name).trigger('click')
    await flushPromises()
  }
  async function settings() {
    await click('Settings')
    await click('Backup')
  }
  return { session, chat: useChatStore(pinia), backup, view, button, click, settings }
}

test('closing Verify while the local write is pending still updates the chat badge', async () => {
  const { session, chat, view, click } = await setup()
  let verified = false
  const write = Promise.withResolvers<void>()
  const client = session.client!
  client.safetyNumber = async () => '12345'.repeat(12)
  client.stores.identities = {
    ...client.stores.identities,
    get: async () => ({ identityKey: 'bob', verified }),
  }
  client.setVerified = async (_, checked) => {
    await write.promise
    verified = checked
  }
  chat.activePartnerId = 'bob'
  await flushPromises()
  await click('Verify')
  await view.get('dialog[open] input[type=checkbox]').setValue(true)
  await view.get('dialog[open]').trigger('cancel')
  expect(view.find('dialog[open]').exists()).toBe(false)
  write.resolve()
  await flushPromises()
  expect(view.text()).toContain('Verified')
})

test('earlier-session links open Backup outside the sidebar without leaving the chat', async () => {
  const { chat, click, view } = await setup('available')
  chat.activePartnerId = 'bob'
  chat.activeMessages = [
    {
      localId: 'old',
      conversationId: 'bob',
      direction: 'out',
      kind: 'unavailable',
      status: 'sent',
      createdAt: '2026-12-14T10:00:00Z',
    },
  ]
  await flushPromises()
  await click('turn on backup')
  expect(view.get('dialog[open]').text()).toContain('Restore history')
  await view.get('dialog[open]').trigger('cancel')
  expect(chat.activePartnerId).toBe('bob')
})

test('the card can be dismissed without enabling backup, then Settings can enable it', async () => {
  const { backup, view, click, settings, button } = await setup()
  await click('Not now')
  expect(backup.dismissCard).toHaveBeenCalledOnce()
  expect(view.text()).not.toContain('Turn on backup')
  await settings()
  const key = view.get('[data-testid="recovery-key"]').text()
  expect(key.split('-')).toHaveLength(13)
  expect(button('Turn on backup').element.disabled).toBe(true)
  await view.get('dialog[open] input').setValue(key.slice(-4))
  await click('Turn on backup')
  expect(backup.enable).toHaveBeenCalledWith(parseRecoveryKey(key))
  expect(view.find('dialog[open]').exists()).toBe(false)
  expect(document.activeElement).toBe(button('Settings').element)
})

test('the card opens setup but a backup that appears before confirmation is not overwritten', async () => {
  const { view, click, backup } = await setup()
  await click('Turn on backup')
  const key = view.get('[data-testid="recovery-key"]').text()
  await view.get('dialog[open] input').setValue(key.slice(-4))
  backup.status.mockResolvedValue('available')
  await click('Turn on backup')
  expect(backup.enable).not.toHaveBeenCalled()
  expect(view.get('dialog[open]').text()).toContain('Restore history')
})

test('a failed status lookup never offers to overwrite a possibly existing backup', async () => {
  const { view, settings, backup, click } = await setup('offline')
  expect(view.text()).not.toContain('Turn on backup')
  await settings()
  expect(view.get('dialog[open] [role=alert]').text()).toContain('Could not check')
  expect(view.find('[data-testid="recovery-key"]').exists()).toBe(false)
  backup.status.mockResolvedValue('available')
  await click('Retry')
  expect(view.text()).toContain('Restore history')
})

test.each(['on', 'available'] as const)(
  '%s: reset requires confirming the displayed new key',
  async (status) => {
    const { view, settings, backup, click, button } = await setup(status)
    await settings()
    await click('Reset backup')
    expect(view.get('dialog[open]').text()).toMatch(/erase/i)
    const key = view.get('[data-testid="recovery-key"]').text()
    await view.get('dialog[open] input').setValue('----')
    expect(button('Reset backup').element.disabled).toBe(true)
    await view.get('dialog[open] form').trigger('submit')
    expect(backup.reset).not.toHaveBeenCalled()
    await view.get('dialog[open] input').setValue(key.slice(-4))
    await click('Reset backup')
    expect(backup.reset).toHaveBeenCalledWith(parseRecoveryKey(key))
    expect(backup.enable).not.toHaveBeenCalled()
  },
)

test('turning off a skipped backup needs a second explicit action', async () => {
  const { settings, click, backup } = await setup('available')
  await settings()
  await click('Turn off')
  expect(backup.turnOff).not.toHaveBeenCalled()
  await click('Turn off')
  expect(backup.turnOff).toHaveBeenCalledOnce()
})

test('skip releases the prompt and Settings still offers a merge', async () => {
  const { session, backup, view, click, settings } = await setup('available', true)
  await click('Skip')
  expect(backup.skipRestore).toHaveBeenCalledOnce()
  expect(session.restorePrompt).toBe(false)
  await settings()
  await click('Restore history')
  backup.restore.mockResolvedValue({ restored: 1, failed: 0 })
  await view.get('dialog[open] input').setValue('pasted key')
  await click('Restore')
  expect(backup.restore).toHaveBeenCalledWith('pasted key', expect.any(Function))
  expect(view.find('dialog[open]').exists()).toBe(false)
})

test('restore errors stay retryable, progress blocks Skip and failed counts survive close', async () => {
  const { session, backup, view, click, button } = await setup('available', true)
  expect(view.text()).toContain('Restore your history?')
  await view.get('dialog[open] input').setValue('key')
  backup.restore.mockRejectedValueOnce(new InvalidRecoveryKeyError())
  await click('Restore')
  expect(view.get('[role=alert]').text()).toMatch(/invalid/i)
  backup.restore.mockRejectedValueOnce(new WrongRecoveryKeyError())
  await click('Restore')
  expect(view.get('[role=alert]').text()).toBe("That key doesn't match this backup.")
  let finish!: () => void
  backup.restore.mockImplementationOnce((_key, progress) => {
    progress?.(27)
    return new Promise((resolve) => (finish = () => resolve({ restored: 25, failed: 2 })))
  })
  await click('Restore')
  const dialog = view.get('dialog[open]')
  expect(dialog.text()).toContain('27')
  expect(button('Skip').element.disabled).toBe(true)
  await dialog.trigger('cancel')
  await dialog.trigger('click')
  expect(session.restorePrompt).toBe(true)
  finish()
  await flushPromises()
  expect(session.restorePrompt).toBe(false)
  expect(view.find('dialog[open]').exists()).toBe(false)
  expect(view.text()).toContain("2 messages couldn't be restored")
})

test.each(['ready', 'staleDevice'] as const)(
  '%s: sign-out defaults to Cancel and forces only on confirmation',
  async (status) => {
    const { session, click, view, button } = await setup('on')
    session.status = status
    await flushPromises()
    const signOut = vi
      .spyOn(session, 'signOut')
      .mockRejectedValueOnce(new UnsyncedBackupError())
      .mockRejectedValueOnce(new UnsyncedBackupError())
      .mockResolvedValue(undefined)
    async function request() {
      if (status === 'ready') await click('Settings')
      await click('Sign out')
    }
    await request()
    expect(view.get('dialog[open]').text()).toContain(
      "Some messages aren't backed up yet. Sign out anyway?",
    )
    expect(document.activeElement).toBe(button('Cancel').element)
    await click('Cancel')
    expect(signOut).toHaveBeenCalledOnce()
    expect(signOut).not.toHaveBeenCalledWith(true)
    await request()
    await click('Sign out')
    expect(signOut).toHaveBeenCalledTimes(3)
    expect(signOut).toHaveBeenLastCalledWith(true)
  },
)
