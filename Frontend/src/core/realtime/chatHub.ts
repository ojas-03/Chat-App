import {
  HubConnection,
  HubConnectionBuilder,
  HubConnectionState,
  LogLevel,
  type IRetryPolicy,
} from '@microsoft/signalr'
import type { MessageDto } from '../api/types'
import { Emitter } from '../events'

export type ChatHubEvents = {
  message: [MessageDto]
  userOnline: [string]
  userOffline: [string]
  identityKeyChanged: [string]
  /** A partner uploaded a new bundle (new device or identity): waiting sends can go now. */
  bundlePublished: [userId: string]
  resendRequested: []
  reconnecting: []
  reconnected: []
  closed: []
}

export interface ChatHub {
  start(): Promise<void>
  stop(): Promise<void>
  /** `imageUrl`: an image uploaded with `api.messages.uploadImage`. */
  sendMessage(receiverId: string, text: string, imageUrl?: string): Promise<MessageDto>
  getOnlineUsers(ids: string[]): Promise<string[]>
  on<K extends keyof ChatHubEvents>(event: K, fn: (...args: ChatHubEvents[K]) => void): () => void
}

const RETRY_DELAYS_MS = [0, 2000, 5000, 10000]
const MAX_RETRY_DELAY_MS = 30000

/** Never gives up (the default policy stops after 4 attempts): 0, 2 s, 5 s, 10 s, then 30 s forever. */
const retryPolicy: IRetryPolicy = {
  nextRetryDelayInMilliseconds: (ctx) =>
    RETRY_DELAYS_MS[ctx.previousRetryCount] ?? MAX_RETRY_DELAY_MS,
}

export function createChatHub(baseUrl: string, tokenProvider: () => Promise<string>): ChatHub {
  const connection: HubConnection = new HubConnectionBuilder()
    .withUrl(`${baseUrl}/hubs/chat`, { accessTokenFactory: tokenProvider })
    .withAutomaticReconnect(retryPolicy)
    .configureLogging(LogLevel.Warning)
    .build()
  const events = new Emitter<ChatHubEvents>()
  let starting: Promise<void> | null = null

  connection.on('ReceiveMessage', (m: MessageDto) => events.emit('message', m))
  connection.on('UserOnline', (id: string) => events.emit('userOnline', id))
  connection.on('UserOffline', (id: string) => events.emit('userOffline', id))
  connection.on('IdentityKeyChanged', (id: string) => events.emit('identityKeyChanged', id))
  connection.on('BundlePublished', (id: string) => events.emit('bundlePublished', id))
  connection.on('ResendRequested', () => events.emit('resendRequested'))
  connection.onreconnecting(() => events.emit('reconnecting'))
  connection.onreconnected(() => events.emit('reconnected'))
  connection.onclose(() => events.emit('closed'))

  return {
    start() {
      if (connection.state !== HubConnectionState.Disconnected) return starting ?? Promise.resolve()
      if (starting) return starting
      starting = connection.start().finally(() => {
        starting = null
      })
      return starting
    },
    stop: () => connection.stop(),
    // The hub method takes all three arguments.
    sendMessage: (receiverId, text, imageUrl) =>
      connection.invoke<MessageDto>('SendMessage', receiverId, text, imageUrl ?? null),
    getOnlineUsers: (ids) => connection.invoke<string[]>('GetOnlineUsers', ids),
    on: (event, fn) => events.on(event, fn),
  }
}
