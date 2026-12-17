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
    this.again = true
    return (this.running ??= this.run())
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
    while (this.active()) {
      const { toFulfil, unavailable } = await this.api.list()
      await this.applyUnavailable(unavailable)
      await this.sendRequests()
      const progress = await this.answer(toFulfil, restarted, waiting)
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

  private async sendRequests(): Promise<void> {
    const queue = this.stores.resendQueue
    while (this.active()) {
      const room = MAX_OPEN - (await queue.count('requested'))
      if (room <= 0) return
      const batch = await queue.byState('queued', Math.min(BATCH, room))
      if (!batch.length || !this.active()) return
      const ids = batch.map((r) => r.serverId)
      try {
        await this.api.request(ids)
      } catch (e) {
        // Server cap, or a concurrent insert (untyped 409): leave the batch for the next pump.
        if (e instanceof ApiError && e.status === 409) return
        throw e
      }
      await queue.markRequested(ids)
    }
  }

  async applyUnavailable(ids: string[]): Promise<void> {
    for (const id of ids) {
      if (!this.active()) return
      await this.pipeline.markLost(id)
      await this.remove(id)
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
