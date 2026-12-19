import { finalizeEvent, getPublicKey, type Event } from "nostr-tools"
import {
  BuzzAuthFailed,
  BuzzNotChannelMember,
  BuzzRejected,
  BuzzRelayUnreachable,
  type BuzzError,
} from "./errors.js"
import { parseSecretKey } from "./keys.js"

export interface BuzzTarget {
  /** Relay WebSocket URL, e.g. `wss://relay.example`. */
  readonly relayUrl: string
  /** Channel UUID the bot should post in. */
  readonly channelId: string
  /** Bot secret key as 64-character hex or `nsec1…`. */
  readonly secretKey: string | Uint8Array
  /** Optional NIP-OA owner attestation: a JSON string or the parsed tag array. */
  readonly ownerAttestation?: string | ReadonlyArray<string> | undefined
  /** Optional pubkeys to mention (`p` tags). Use with an `@name` in the content. */
  readonly mention?: ReadonlyArray<string> | undefined
}

export interface BuzzMessage {
  readonly content: string
  /** Extra Nostr tags. The client adds the `h` channel tag and thread/mention tags. */
  readonly tags?: ReadonlyArray<ReadonlyArray<string>> | undefined
  /** Root event id to reply to as an NIP-10 thread reply. */
  readonly replyTo?: string | undefined
  /** Message time as a Date or Unix seconds. Defaults to now. */
  readonly createdAt?: Date | number | undefined
}

export interface BuzzSendResult {
  /** The published Nostr event id. */
  readonly eventId: string
}

export interface BuzzClientOptions {
  readonly connectTimeoutMs?: number | undefined
  readonly okTimeoutMs?: number | undefined
  /** Injectable WebSocket constructor for tests or custom runtimes. */
  readonly WebSocketImpl?: typeof WebSocket | undefined
}

export type BuzzSendFailure = BuzzRelayUnreachable | BuzzAuthFailed | BuzzNotChannelMember | BuzzRejected

export type BuzzSender = (target: BuzzTarget, message: BuzzMessage) => Promise<BuzzSendResult>

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const DEFAULT_OK_TIMEOUT_MS = 10_000

type Outcome =
  | { readonly ok: true; readonly value: BuzzSendResult }
  | { readonly ok: false; readonly error: BuzzSendFailure }

const fail = (error: BuzzSendFailure): Outcome => ({ ok: false, error })

/** The `relay` tag value NIP-42 expects: scheme + host (no path, no trailing slash). */
export const relayAuthUrl = (relayUrl: string): string => {
  const url = new URL(relayUrl)
  return `${url.protocol}//${url.host}`
}

const parseAttestation = (
  raw: string | ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined => {
  if (raw === undefined) return undefined
  if (Array.isArray(raw)) {
    return raw.every((value) => typeof value === "string") ? raw : undefined
  }
  if (typeof raw !== "string") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.every((value) => typeof value === "string") ? parsed : undefined
  } catch {
    return undefined
  }
}

const classifyRejection = (reason: string, channelId: string): BuzzSendFailure => {
  const lower = reason.toLowerCase()
  if (
    lower.startsWith("auth-required") ||
    lower.includes("not authenticated") ||
    lower.includes("verification failed")
  ) {
    return new BuzzAuthFailed(`The relay rejected the bot's key: ${reason}`)
  }
  if (lower.includes("not a channel member") || lower.startsWith("restricted:")) {
    return new BuzzNotChannelMember(
      channelId,
      `The bot isn't a member of channel ${channelId} (${reason}). Add it in Buzz with role bot or member.`,
    )
  }
  const retryable =
    lower.startsWith("error:") ||
    lower.includes("rate") ||
    lower.includes("slow down") ||
    lower.includes("internal")
  return new BuzzRejected(`The relay refused the message: ${reason}`, retryable)
}

const createdAtSeconds = (createdAt: Date | number | undefined): number => {
  if (createdAt === undefined) return Math.floor(Date.now() / 1000)
  if (createdAt instanceof Date) return Math.floor(createdAt.getTime() / 1000)
  return Math.floor(createdAt)
}

export const createBuzzSender = (options: BuzzClientOptions = {}): BuzzSender => {
  return (target, message) => sendWithTimeout(options, target, message)
}

/** Sends one message to a channel with default options. */
export const sendBuzzMessage: BuzzSender = createBuzzSender()

/** Creates a reusable sender with custom timeouts or WebSocket implementation. */
export const sendBuzzMessageWith = createBuzzSender

const sendWithTimeout = async (
  options: BuzzClientOptions,
  target: BuzzTarget,
  message: BuzzMessage,
): Promise<BuzzSendResult> => {
  const secret = parseSecretKey(target.secretKey)
  if (secret === undefined) {
    return reject(
      new BuzzAuthFailed("The stored key isn't a valid Nostr secret key (hex or nsec). Rotate its key."),
    )
  }
  try {
    getPublicKey(secret)
  } catch {
    return reject(new BuzzAuthFailed("The stored key isn't a valid Nostr secret key (hex or nsec). Rotate its key."))
  }

  let relayOrigin: string
  try {
    relayOrigin = relayAuthUrl(target.relayUrl)
  } catch {
    return reject(new BuzzRelayUnreachable(`The relay URL "${target.relayUrl}" isn't a valid URL.`))
  }

  const attestation = parseAttestation(target.ownerAttestation)
  const attestationTag: Array<Array<string>> = attestation === undefined ? [] : [[...attestation]]
  const tags: string[][] = [
    ["h", target.channelId],
    ...(message.replyTo === undefined ? [] : [["e", message.replyTo, "", "reply"]]),
    ...(target.mention ?? []).map((pubkey) => ["p", pubkey]),
    ...(message.tags ?? []).map((tag) => [...tag]),
    ...attestationTag,
  ]

  let event: Event
  try {
    event = finalizeEvent(
      {
        kind: 9,
        created_at: createdAtSeconds(message.createdAt),
        tags,
        content: message.content,
      },
      secret,
    )
  } catch (cause) {
    return reject(new BuzzAuthFailed("Couldn't sign the message with the bot's key.", { cause }))
  }

  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket
  if (WebSocketImpl === undefined) {
    return reject(
      new BuzzRelayUnreachable("No WebSocket implementation is available in this runtime."),
    )
  }

  return await new Promise<BuzzSendResult>((resolve, rejectPromise) => {
    let settled = false
    let socket: WebSocket | undefined
    let connectTimer: ReturnType<typeof setTimeout> | undefined
    let okTimer: ReturnType<typeof setTimeout> | undefined
    let authEventId: string | undefined

    const finish = (outcome: Outcome) => {
      if (settled) return
      settled = true
      if (connectTimer !== undefined) clearTimeout(connectTimer)
      if (okTimer !== undefined) clearTimeout(okTimer)
      try {
        socket?.close()
      } catch {
        // already closed
      }
      if (outcome.ok) resolve(outcome.value)
      else rejectPromise(outcome.error)
    }

    const armConnectTimer = () => {
      if (connectTimer !== undefined) clearTimeout(connectTimer)
      connectTimer = setTimeout(
        () => finish(fail(new BuzzRelayUnreachable("The Buzz relay didn't answer in time."))),
        options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      )
    }

    const armOkTimer = (label: string) => {
      if (okTimer !== undefined) clearTimeout(okTimer)
      okTimer = setTimeout(
        () => finish(fail(new BuzzRelayUnreachable(`The Buzz relay didn't confirm ${label} in time.`))),
        options.okTimeoutMs ?? DEFAULT_OK_TIMEOUT_MS,
      )
    }

    try {
      socket = new WebSocketImpl(target.relayUrl)
    } catch (cause) {
      finish(
        fail(
          new BuzzRelayUnreachable(`Couldn't connect to the Buzz relay at ${target.relayUrl}.`, {
            cause,
          }),
        ),
      )
      return
    }
    armConnectTimer()

    socket.addEventListener("open", () => {
      if (connectTimer !== undefined) clearTimeout(connectTimer)
      // The relay sends the AUTH challenge proactively; wait for it.
      armConnectTimer()
    })
    socket.addEventListener("error", () => {
      finish(fail(new BuzzRelayUnreachable(`Couldn't connect to the Buzz relay at ${target.relayUrl}.`)))
    })
    socket.addEventListener("close", () => {
      finish(
        fail(
          new BuzzRelayUnreachable(
            "The Buzz relay closed the connection before confirming the message.",
          ),
        ),
      )
    })
    socket.addEventListener("message", (raw) => {
      let frame: unknown
      try {
        frame = JSON.parse(String(raw.data))
      } catch {
        return
      }
      if (!Array.isArray(frame) || typeof frame[0] !== "string") return
      if (frame[0] === "AUTH" && typeof frame[1] === "string") {
        let auth: Event
        try {
          auth = finalizeEvent(
            {
              kind: 22242,
              created_at: Math.floor(Date.now() / 1000),
              tags: [
                ["relay", relayOrigin],
                ["challenge", frame[1]],
                ...attestationTag,
              ],
              content: "",
            },
            secret,
          )
        } catch (cause) {
          finish(fail(new BuzzAuthFailed("Couldn't sign the NIP-42 AUTH event.", { cause })))
          return
        }
        authEventId = auth.id
        armOkTimer("authentication")
        try {
          socket?.send(JSON.stringify(["AUTH", auth]))
        } catch (cause) {
          finish(fail(new BuzzRelayUnreachable("Couldn't send AUTH to the Buzz relay.", { cause })))
        }
        return
      }
      if (frame[0] !== "OK" || typeof frame[1] !== "string") return
      const id = frame[1]
      const accepted = frame[2] === true
      const reason = typeof frame[3] === "string" ? frame[3] : ""
      if (id === authEventId) {
        if (!accepted) {
          finish(
            fail(
              new BuzzAuthFailed(
                `The Buzz relay rejected the bot's key: ${reason || "authentication failed"}`,
              ),
            ),
          )
          return
        }
        armOkTimer("the message")
        try {
          socket?.send(JSON.stringify(["EVENT", event]))
        } catch (cause) {
          finish(
            fail(new BuzzRelayUnreachable("Couldn't send the message to the Buzz relay.", { cause })),
          )
        }
        return
      }
      if (id === event.id) {
        if (accepted || reason.toLowerCase().startsWith("duplicate")) {
          finish({ ok: true, value: { eventId: event.id } })
        } else {
          finish(fail(classifyRejection(reason, target.channelId)))
        }
      }
    })
  })
}

const reject = (error: BuzzError): Promise<never> => Promise.reject(error)
