import { SessionSuspendedError } from '../api/auth'
import type { Api } from '../api/endpoints'
import type { ConversationDto, MessageDto } from '../api/types'
import type { Stores } from '../storage/stores'
import { ClientStoppedError, type MessagePipeline } from './pipeline'

const CONVERSATION_PAGE = 100
const MESSAGE_PAGE = 50

export type SyncDeps = {
  api: {
    conversations: Pick<Api['conversations'], 'list'>
    messages: Pick<Api['messages'], 'list'>
  }
  stores: Pick<Stores, 'messages' | 'sync'>
  pipeline: Pick<MessagePipeline, 'receive' | 'cutoff'>
}

/**
 * Fetches what arrived while this device was away: every conversation whose last activity
 * differs from its sync marker is paged newest first down to the marker (or, without one, the key
 * creation cutoff), then received oldest first, as the ratchet needs. Known messages above the
 * marker are skipped, not a stopping point: a live message stored before sync reaches the
 * conversation must not hide older ones. Conversations run one at a time; one that fails keeps
 * its marker and is retried by the next sync. Rejects if the conversation list cannot be loaded,
 * or as soon as the client is stopping or auth is suspended: no later conversation can succeed.
 * Returns the conversations.
 */
export async function syncAll(deps: SyncDeps): Promise<ConversationDto[]> {
  const conversations = await loadConversations(deps)
  for (const c of conversations) {
    const partnerId = c.user.id
    // lastMessageAt only grows, so any change means newer messages. Comparing the exact string
    // keeps the server's sub-millisecond precision.
    const marker = await deps.stores.sync.get(partnerId)
    if (marker === c.lastMessageAt) continue
    try {
      for (const m of await collectNew(deps, partnerId, marker)) await deps.pipeline.receive(m)
      await deps.stores.sync.set(partnerId, c.lastMessageAt)
    } catch (e) {
      if (e instanceof ClientStoppedError || e instanceof SessionSuspendedError) throw e
      // Marker unchanged: this conversation is fetched again next time.
    }
  }
  return conversations
}

async function loadConversations(deps: SyncDeps): Promise<ConversationDto[]> {
  const all: ConversationDto[] = []
  let cursor: string | undefined
  do {
    const page = await deps.api.conversations.list(cursor, CONVERSATION_PAGE)
    all.push(...page.items)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return all
}

/** Unknown messages from the marker (inclusive, for ties) and the cutoff on, oldest first. */
async function collectNew(
  deps: SyncDeps,
  partnerId: string,
  marker: string | undefined,
): Promise<MessageDto[]> {
  const floor = Math.max(
    deps.pipeline.cutoff,
    marker === undefined ? -Infinity : Date.parse(marker),
  )
  const found: MessageDto[] = []
  let cursor: string | undefined
  do {
    const page = await deps.api.messages.list(partnerId, cursor, MESSAGE_PAGE)
    for (const m of page.items) {
      if (Date.parse(m.createdAt) < floor) return found.reverse()
      if (!(await deps.stores.messages.getByServerId(m.id))) found.push(m)
    }
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return found.reverse()
}
