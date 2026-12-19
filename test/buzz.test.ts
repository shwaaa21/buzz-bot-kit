import { afterEach, describe, expect, it } from "vitest"
import { verifyEvent, getPublicKey, type Event } from "nostr-tools"
import {
  BuzzAuthFailed,
  BuzzNotChannelMember,
  BuzzRejected,
  BuzzRelayUnreachable,
  createBuzzSender,
  generateBuzzKeyPair,
  parseSecretKey,
  sendBuzzMessage,
  sendBuzzMessageWith,
  type BuzzError,
  type BuzzMessage,
  type BuzzTarget,
} from "../src/index.js"
import { startFakeBuzzRelay, type FakeBuzzRelay } from "./FakeBuzzRelay.js"

const CHANNEL = "11111111-2222-4333-8444-555555555555"
const NOW = new Date("2026-12-18T12:00:00Z")

let relay: FakeBuzzRelay | undefined
afterEach(async () => {
  await relay?.close()
  relay = undefined
})

const makeTarget = (overrides: Partial<BuzzTarget> = {}): BuzzTarget => {
  const keys = generateBuzzKeyPair()
  return {
    relayUrl: relay?.url ?? "ws://127.0.0.1:1",
    channelId: CHANNEL,
    secretKey: keys.secretKey,
    ...overrides,
  }
}

const message = (
  overrides: {
    readonly content?: string
    readonly tags?: ReadonlyArray<ReadonlyArray<string>>
    readonly replyTo?: string
  } = {},
): BuzzMessage => ({
  content: overrides.content ?? "🔴 **api-health** is down",
  tags: overrides.tags ?? [
    ["demo", "incident", "inc_123"],
    ["demo", "state", "open"],
  ],
  replyTo: overrides.replyTo,
  createdAt: NOW,
})

const rejection = async (promise: Promise<unknown>): Promise<BuzzError> => {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(Error)
  return caught as BuzzError
}

describe("sendBuzzMessage", () => {
  it("authenticates with NIP-42 and publishes a signed kind 9 with h, custom and mention tags", async () => {
    relay = await startFakeBuzzRelay({ channels: { [CHANNEL]: [] } })
    const target = makeTarget({ mention: ["a".repeat(64)] })
    relay.setMembers(CHANNEL, [generateKeyPublicKey(target.secretKey)])
    const result = await sendBuzzMessage(target, message())
    expect(result.eventId).toMatch(/^[0-9a-f]{64}$/)
    expect(relay.authEvents).toHaveLength(1)
    expect(relay.authEvents[0]?.kind).toBe(22242)
    expect(relay.authEvents[0]?.tags).toEqual(
      expect.arrayContaining([
        ["relay", relay.url],
        ["challenge", expect.any(String)],
      ]),
    )
    const stored = relay.events[0] as Event
    expect(stored.id).toBe(result.eventId)
    expect(stored.kind).toBe(9)
    expect(verifyEvent(stored)).toBe(true)
    expect(stored.created_at).toBe(Math.floor(NOW.getTime() / 1000))
    expect(stored.tags).toEqual(
      expect.arrayContaining([
        ["h", CHANNEL],
        ["demo", "incident", "inc_123"],
        ["demo", "state", "open"],
        ["p", "a".repeat(64)],
      ]),
    )
  })

  it("accepts an nsec secret key", async () => {
    relay = await startFakeBuzzRelay()
    const keys = generateBuzzKeyPair()
    const target = makeTarget({ secretKey: keys.nsec })
    const result = await sendBuzzMessage(target, message())
    const stored = relay.events[0] as Event
    expect(stored.pubkey).toBe(keys.publicKey)
    expect(result.eventId).toBe(stored.id)
  })

  it("sends replies with an NIP-10 root reply tag", async () => {
    relay = await startFakeBuzzRelay()
    const rootId = "b".repeat(64)
    await sendBuzzMessage(makeTarget(), message({ replyTo: rootId }))
    const stored = relay.events[0] as Event
    expect(stored.tags).toContainEqual(["e", rootId, "", "reply"])
    expect(stored.tags.find((tag) => tag[0] === "e")?.[3]).toBe("reply")
  })

  it("attaches NIP-OA owner attestation to AUTH and published events", async () => {
    relay = await startFakeBuzzRelay()
    const attestation = ["auth", "b".repeat(64), "", "c".repeat(128)]
    const target = makeTarget({ ownerAttestation: JSON.stringify(attestation) })
    await sendBuzzMessage(target, message())
    expect(relay.authEvents[0]?.tags).toContainEqual(attestation)
    expect(relay.events[0]?.tags).toContainEqual(attestation)
  })

  it("reports BuzzNotChannelMember with the channel id when the bot isn't a member", async () => {
    relay = await startFakeBuzzRelay({ channels: { [CHANNEL]: [] } })
    const error = await rejection(sendBuzzMessage(makeTarget(), message()))
    expect(error).toBeInstanceOf(BuzzNotChannelMember)
    if (error instanceof BuzzNotChannelMember) {
      expect(error.channelId).toBe(CHANNEL)
      expect(error.message).toContain(CHANNEL)
      expect(error.retryable).toBe(false)
    }
    expect(relay.events).toEqual([])
  })

  it("reports BuzzAuthFailed when the relay rejects AUTH", async () => {
    relay = await startFakeBuzzRelay({ authFailure: "restricted: not a relay member" })
    const error = await rejection(sendBuzzMessage(makeTarget(), message()))
    expect(error).toBeInstanceOf(BuzzAuthFailed)
    expect(error.message).toContain("not a relay member")
    expect(relay.events).toEqual([])
  })

  it("reports BuzzAuthFailed for an invalid secret key", async () => {
    const error = await rejection(sendBuzzMessage(makeTarget({ secretKey: "not-a-key" }), message()))
    expect(error).toBeInstanceOf(BuzzAuthFailed)
  })

  it("reports BuzzRelayUnreachable when the relay can't be reached or drops the connection", async () => {
    relay = await startFakeBuzzRelay()
    const target = makeTarget()
    relay.dropNext()
    const dropped = await rejection(sendBuzzMessageWith({ okTimeoutMs: 500 })(target, message()))
    expect(dropped).toBeInstanceOf(BuzzRelayUnreachable)

    await relay.close()
    relay = undefined
    const unreachable = await rejection(
      createBuzzSender({ connectTimeoutMs: 300, okTimeoutMs: 300 })(
        { ...target, relayUrl: "ws://127.0.0.1:1" },
        message(),
      ),
    )
    expect(unreachable).toBeInstanceOf(BuzzRelayUnreachable)
    expect(unreachable.code).toBe("BUZZ_RELAY_UNREACHABLE")
  })

  it("reports BuzzRelayUnreachable when the relay does not answer OK in time", async () => {
    relay = await startFakeBuzzRelay({ okDelayMs: 250 })
    const error = await rejection(sendBuzzMessageWith({ okTimeoutMs: 50 })(makeTarget(), message()))
    expect(error).toBeInstanceOf(BuzzRelayUnreachable)
  })

  it("treats a duplicate OK from a retried event as delivered", async () => {
    relay = await startFakeBuzzRelay()
    relay.rejectNext("duplicate: already have this event")
    const result = await sendBuzzMessage(makeTarget(), message())
    expect(result.eventId).toMatch(/^[0-9a-f]{64}$/)
  })

  it("maps other rejections to BuzzRejected with retryability", async () => {
    relay = await startFakeBuzzRelay()
    relay.rejectNext("error: internal error")
    const retryable = await rejection(sendBuzzMessage(makeTarget(), message()))
    expect(retryable).toBeInstanceOf(BuzzRejected)
    expect(retryable.retryable).toBe(true)

    relay.rejectNext("invalid: message too long")
    const rejected = await rejection(sendBuzzMessage(makeTarget(), message()))
    expect(rejected).toBeInstanceOf(BuzzRejected)
    expect(rejected.retryable).toBe(false)
  })
})

const generateKeyPublicKey = (secret: string | Uint8Array): string => {
  const bytes = parseSecretKey(secret)
  if (bytes === undefined) throw new Error("test key was invalid")
  return getPublicKey(bytes)
}
