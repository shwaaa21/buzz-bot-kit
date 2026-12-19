import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { verifyEvent, type Event } from "nostr-tools"
import { WebSocketServer, type WebSocket } from "ws"

export interface FakeBuzzRelayOptions {
  /** Channel UUID → pubkeys allowed to post. Missing channel = everyone may post. */
  readonly channels?: Readonly<Record<string, ReadonlyArray<string>>>
  /** Reject every NIP-42 AUTH with this reason. */
  readonly authFailure?: string | undefined
  /** Allow posting without a successful NIP-42 AUTH (default false). */
  readonly allowAnonymous?: boolean | undefined
  /** Delay before answering OK (to exercise timeouts). */
  readonly okDelayMs?: number | undefined
}

export interface FakeBuzzRelay {
  readonly url: string
  readonly events: Array<Event>
  readonly authEvents: Array<Event>
  readonly connections: number
  /** Next EVENT gets this OK false reason (one shot). */
  rejectNext(reason: string): void
  /** Next EVENT closes the socket without an OK (one shot). */
  dropNext(): void
  /** Change channel membership at runtime. */
  setMembers(channelId: string, pubkeys: ReadonlyArray<string>): void
  close(): Promise<void>
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

/** In-process NIP-01/NIP-29 relay with NIP-42 AUTH, signature and member checks. */
export const startFakeBuzzRelay = async (options: FakeBuzzRelayOptions = {}): Promise<FakeBuzzRelay> => {
  const channels = new Map<string, Set<string>>()
  for (const [id, pubkeys] of Object.entries(options.channels ?? {})) channels.set(id, new Set(pubkeys))
  const events: Array<Event> = []
  const authEvents: Array<Event> = []
  let connections = 0
  let rejectReason: string | undefined
  let dropNext = false
  let server: Server | undefined
  let wss: WebSocketServer | undefined
  let url = ""

  const expectedRelayUrl = () => url.replace(/\/$/, "")

  const matches = (event: Event, filter: Record<string, unknown>): boolean => {
    const kinds = filter["kinds"]
    if (Array.isArray(kinds) && !(kinds as Array<number>).includes(event.kind)) return false
    const ids = filter["ids"]
    if (Array.isArray(ids) && !(ids as Array<string>).includes(event.id)) return false
    for (const [key, value] of Object.entries(filter)) {
      if (!key.startsWith("#") || !Array.isArray(value)) continue
      const tagName = key.slice(1)
      const wanted = value as Array<string>
      const has = event.tags.some((tag) => tag[0] === tagName && wanted.includes(tag[1] ?? ""))
      if (!has) return false
    }
    return true
  }

  const handle = (socket: WebSocket) => {
    connections += 1
    const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")
    let authedPubkey: string | undefined
    const subscriptions = new Map<string, Array<Record<string, unknown>>>()

    socket.send(JSON.stringify(["AUTH", challenge]))

    socket.on("message", (raw) => {
      let frame: unknown
      try {
        frame = JSON.parse(String(raw))
      } catch {
        return
      }
      if (!Array.isArray(frame) || typeof frame[0] !== "string") return
      if (frame[0] === "AUTH") {
        const event = frame[1] as Event
        authEvents.push(event)
        const valid =
          verifyEvent(event) &&
          event.kind === 22242 &&
          event.tags.some((tag) => tag[0] === "challenge" && tag[1] === challenge) &&
          event.tags.some((tag) => tag[0] === "relay" && tag[1] === expectedRelayUrl()) &&
          Math.abs(nowSeconds() - event.created_at) <= 120
        if (!valid) {
          socket.send(JSON.stringify(["OK", event.id, false, "auth-required: verification failed"]))
          return
        }
        if (options.authFailure !== undefined) {
          socket.send(JSON.stringify(["OK", event.id, false, options.authFailure]))
          return
        }
        authedPubkey = event.pubkey
        socket.send(JSON.stringify(["OK", event.id, true, ""]))
        return
      }
      if (frame[0] === "EVENT") {
        const event = frame[1] as Event
        if (!verifyEvent(event)) {
          socket.send(JSON.stringify(["OK", event.id, false, "invalid: bad signature"]))
          return
        }
        if (!options.allowAnonymous && authedPubkey === undefined) {
          socket.send(JSON.stringify(["OK", event.id, false, "auth-required: not authenticated"]))
          return
        }
        if (dropNext) {
          dropNext = false
          socket.close()
          return
        }
        if (rejectReason !== undefined) {
          const reason = rejectReason
          rejectReason = undefined
          socket.send(JSON.stringify(["OK", event.id, false, reason]))
          return
        }
        const channelTag = event.tags.find((tag) => tag[0] === "h")
        const channelId = channelTag?.[1]
        const members = channelId === undefined ? undefined : channels.get(channelId)
        if (members !== undefined && !members.has(event.pubkey)) {
          socket.send(JSON.stringify(["OK", event.id, false, "restricted: only members can post in this channel"]))
          return
        }
        events.push(event)
        const reply = () => socket.send(JSON.stringify(["OK", event.id, true, ""]))
        if (options.okDelayMs !== undefined && options.okDelayMs > 0) setTimeout(reply, options.okDelayMs)
        else reply()
        for (const [sub, filters] of subscriptions) {
          if (filters.some((filter) => matches(event, filter))) socket.send(JSON.stringify(["EVENT", sub, event]))
        }
        return
      }
      if (frame[0] === "REQ") {
        const sub = String(frame[1])
        const filters = frame.slice(2) as Array<Record<string, unknown>>
        subscriptions.set(sub, filters)
        for (const event of events) {
          if (filters.some((filter) => matches(event, filter))) socket.send(JSON.stringify(["EVENT", sub, event]))
        }
        socket.send(JSON.stringify(["EOSE", sub]))
        return
      }
      if (frame[0] === "CLOSE") subscriptions.delete(String(frame[1]))
    })
    socket.on("error", () => {})
  }

  server = createServer()
  wss = new WebSocketServer({ noServer: true })
  server.on("upgrade", (request, socket, head) => {
    wss?.handleUpgrade(request, socket, head, (ws) => handle(ws))
  })
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()))
  const port = (server.address() as AddressInfo).port
  url = `ws://127.0.0.1:${port}`

  return {
    get url() {
      return url
    },
    events,
    authEvents,
    get connections() {
      return connections
    },
    rejectNext: (reason) => {
      rejectReason = reason
    },
    dropNext: () => {
      dropNext = true
    },
    setMembers: (channelId, pubkeys) => {
      channels.set(channelId, new Set(pubkeys))
    },
    close: async () => {
      for (const socket of wss?.clients ?? []) socket.close()
      await new Promise<void>((resolve) => (wss ? wss.close(() => resolve()) : resolve()))
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
    },
  }
}
