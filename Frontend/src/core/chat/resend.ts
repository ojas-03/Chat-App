import type { Api } from '../api/endpoints'
import { ApiError } from '../api/http'
import type { PreparedWrite, Stores } from '../storage/stores'
import type { MessagePipeline } from './pipeline'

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
          if (check) {
            const { unavailable } = await this.api.list()
            await this.applyUnavailable(unavailable)
          }
          await this.sendRequests()
        } catch {
          // Offline or stopped. Unfinished work stays on disk or on the server for next time.
        }
      }
    } finally {
      this.running = null
    }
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
