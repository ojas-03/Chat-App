export interface UserProfile {
  id: string
  email: string
  fullName: string
  profilePic: string | null
  createdAt: string
}

export interface UserSummary {
  id: string
  fullName: string
  profilePic: string | null
}

export interface AuthResponse {
  user: UserProfile
  accessToken: string
  accessTokenExpiresAt: string
}

export interface MessageDto {
  id: string
  senderId: string
  receiverId: string
  text: string | null
  imageUrl: string | null
  createdAt: string
}

export interface ResendRequestDto {
  messageId: string
  requesterId: string
}

export interface ResendRequestsResponse {
  toFulfil: ResendRequestDto[]
  unavailable: string[]
}

export interface BackupResponse {
  keyCheck: string
  recordCount: number
}

export interface BackupRecordDto {
  id: number
  ciphertext: string
}

export interface BackupRecordsPage {
  items: BackupRecordDto[]
  nextAfter: number | null
}

/** `POST /api/messages/images`: where the uploaded image is, to send by URL. */
export interface UploadImageResponse {
  url: string
}

export interface ConversationDto {
  user: UserSummary
  lastMessageAt: string
}

export interface Paged<T> {
  items: T[]
  nextCursor: string | null
}

export interface OneTimePrekeyDto {
  keyId: number
  publicKey: string
}

export interface UploadBundleRequest {
  identityPublicKey: string
  signedPrekey: string
  signedPrekeySignature: string
  signedPrekeyId: number
  oneTimePrekeys: OneTimePrekeyDto[]
}

export interface PrekeyBundleDto {
  identityPublicKey: string
  signedPrekey: string
  signedPrekeySignature: string
  signedPrekeyId: number
  oneTimePrekey: OneTimePrekeyDto | null
}

export interface PrekeyCountDto {
  remainingCount: number
}

export interface ProblemDetails {
  type?: string
  title?: string
  status?: number
  detail?: string
  errors?: Record<string, string[]>
}
