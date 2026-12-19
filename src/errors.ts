export type BuzzErrorCode =
  | "BUZZ_RELAY_UNREACHABLE"
  | "BUZZ_AUTH_FAILED"
  | "BUZZ_NOT_CHANNEL_MEMBER"
  | "BUZZ_REJECTED"

export interface BuzzErrorOptions {
  readonly retryable?: boolean
  readonly cause?: unknown
}

/** Base class for every error thrown by the client. */
export class BuzzError extends Error {
  readonly code: BuzzErrorCode
  readonly retryable: boolean

  constructor(code: BuzzErrorCode, message: string, options: BuzzErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = new.target.name
    this.code = code
    this.retryable = options.retryable ?? false
  }
}

/** The relay couldn't be reached, timed out, or closed the socket. Safe to retry. */
export class BuzzRelayUnreachable extends BuzzError {
  constructor(message: string, options: Omit<BuzzErrorOptions, "retryable"> = {}) {
    super("BUZZ_RELAY_UNREACHABLE", message, { ...options, retryable: true })
  }
}

/** The relay rejected NIP-42 AUTH, or the secret key isn't a valid Nostr key. */
export class BuzzAuthFailed extends BuzzError {
  constructor(message: string, options: Omit<BuzzErrorOptions, "retryable"> = {}) {
    super("BUZZ_AUTH_FAILED", message, { ...options, retryable: false })
  }
}

/** The bot key isn't a member of the channel (or the relay refused the write). */
export class BuzzNotChannelMember extends BuzzError {
  readonly channelId: string

  constructor(channelId: string, message: string) {
    super("BUZZ_NOT_CHANNEL_MEMBER", message, { retryable: false })
    this.channelId = channelId
  }
}

/** Any other rejection from the relay's `["OK", id, false, reason]` frame. */
export class BuzzRejected extends BuzzError {
  constructor(message: string, retryable: boolean) {
    super("BUZZ_REJECTED", message, { retryable })
  }
}
