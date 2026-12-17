import type { Api } from '../api/endpoints'
import { ApiError } from '../api/http'
import type { ResendRequestDto } from '../api/types'
import { NoBundleError } from '../crypto/sessionManager'
import type { PreparedWrite, Stores } from '../storage/stores'
import { RecipientKeysChangedError, type MessagePipeline } from './pipeline'

const MAX_OPEN = 500
const BATCH = 100

/** One worker per ChatClient; no network calls under a receive lock or on the sync path. */
export class ResendCoordinator {
  private running: Promise<void> | null = null
  private again = false
  private checkRequests = false
  private blocked = false

  constructor(
    private readonly api: Api['resendRequests'],
    private readonly stores: Stores,
    private readonly pipeline: MessagePipeline,
    private readonly active: () => boolean,
  ) {}

  /** Store the placeholder and request together. A crash must not strand a known message. */
  async queue(
    serverId: string,
    partnerId: string,
    createdAt?: string,
    writes: PreparedWrite[] = [],
  ): Promise<void> {
    const at = createdAt ?? (await this.stores.messages.getByServerId(serverId))?.createdAt
    await this.stores.commit([
      ...writes,
      {
        table: 'resendQueue',
        put: { serverId, partnerId, state: 'queued', createdAt: at ? Date.parse(at) : 0 },
      },
    ])
  }

  /** A live receive queued a request or freed a slot. */
  pump(): Promise<void> {
    if (!this.active()) return Promise.resolve()
    this.again = true
    return (this.running ??= this.run())
  }

  /** In addition to local requests, retry failed server checks and answers waiting on keys. */
  async pending(): Promise<boolean> {
    const queue = this.stores.resendQueue
    return (
      this.checkRequests ||
      this.blocked ||
      (await queue.count('requested')) > 0 ||
      (await queue.count('queued')) > 0
    )
  }

  /** Sync and ResendRequested also check the server. A burst during a pass needs one more pass. */
  fulfil(): Promise<void> {
    this.checkRequests = true
    return this.pump()
  }

  private async run(): Promise<void> {
    try {
      while (this.again && this.active()) {
        this.again = false
        const check = this.checkRequests
        this.checkRequests = false
        try {
          if (check) await this.drain()
          else await this.sendRequests()
        } catch {
          // Retry a failed server check on the next trigger, not immediately in a tight loop.
          if (check) this.checkRequests = true
        }
      }
    } finally {
      this.running = null
    }
  }

  private async drain(): Promise<void> {
    // A requester only needs one fresh session (or one failed attempt) across all pages.
    const restarted = new Set<string>()
    const waiting = new Set<string>()
    let canPost = true
    while (this.active()) {
      const { toFulfil, unavailable } = await this.api.list()
      await this.applyUnavailable(unavailable)
      if (canPost) canPost = await this.sendRequests()
      const progress = await this.answer(toFulfil, restarted, waiting)
      this.blocked = waiting.size > 0
      // GET has no cursor. Removing even one answer can uncover the next request. The
      // unavailable list is capped independently, even if every requester is blocked.
      if (unavailable.length < MAX_OPEN && (toFulfil.length < MAX_OPEN || !progress)) return
    }
  }

  private async answer(
    requests: ResendRequestDto[],
    restarted: Set<string>,
    waiting: Set<string>,
  ): Promise<boolean> {
    let progress = false
    for (const { messageId, requesterId } of requests) {
      if (!this.active()) return false
      if (waiting.has(requesterId)) continue
      try {
        const sent = await this.pipeline.resendOriginal(
          messageId,
          requesterId,
          !restarted.has(requesterId),
        )
        if (!this.active()) return false
        if (sent) {
          restarted.add(requesterId)
          await this.remove(messageId)
        } else {
          await this.api.unavailable(messageId)
        }
        progress = true
      } catch (e) {
        // No current keys: keep the server's requests, not a second local waiting message.
        if (e instanceof RecipientKeysChangedError || e instanceof NoBundleError) {
          waiting.add(requesterId)
        } else if (!(e instanceof ApiError && e.status === 404)) {
          throw e
        }
      }
    }
    return progress
  }

  /** False stops POSTs for this pass, even if there are more GET pages to process. */
  private async sendRequests(): Promise<boolean> {
    const queue = this.stores.resendQueue
    while (this.active()) {
      const room = MAX_OPEN - (await queue.count('requested'))
      if (room <= 0) return true
      const batch = await queue.byState('queued', Math.min(BATCH, room))
      if (!batch.length) return true
      const ids = batch.map((r) => r.serverId)
      if (!(await this.postBatch(ids))) return false
    }
    return false
  }

  /** POST rejects the whole batch for one deleted message. Only a singleton 400 proves loss. */
  private async postBatch(ids: string[]): Promise<boolean> {
    if (!this.active()) return false
    try {
      await this.api.request(ids)
    } catch (e) {
      if (!this.active()) return false
      if (!(e instanceof ApiError)) throw e
      // Server cap or concurrent insert: stop here, including any untried half of a split.
      if (e.status === 409) return false
      if (e.status !== 400) throw e
      if (ids.length === 1) {
        const id = ids[0]!
        await this.pipeline.markLost(id)
        if (!this.active()) return false
        await this.stores.resendQueue.delete(id)
        return true
      }
      const middle = Math.floor(ids.length / 2)
      if (!(await this.postBatch(ids.slice(0, middle)))) return false
      return this.postBatch(ids.slice(middle))
    }
    if (!this.active()) return false
    await this.stores.resendQueue.markRequested(ids)
    return true
  }

  async applyUnavailable(ids: string[]): Promise<void> {
    for (const id of ids) {
      if (!this.active()) return
      await this.pipeline.markLost(id)
      if (!this.active()) return
      await this.remove(id)
      if (!this.active()) return
      await this.stores.resendQueue.delete(id)
    }
  }

  private async remove(id: string): Promise<void> {
    try {
      await this.api.delete(id)
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e
    }
  }
}
