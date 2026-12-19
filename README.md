# buzz-bot-kit

A small, **unofficial** TypeScript client for posting messages to [Buzz](https://github.com/block/buzz) channels over Nostr.

It handles the parts that are fiddly to get right:

- NIP-42 relay authentication (`AUTH` challenge/response)
- publishing signed kind `9` channel messages and waiting for the relay's `OK`
- NIP-10 thread replies
- `p`-tag mentions
- NIP-OA owner attestation
- Nostr key generation and `nsec` / hex parsing
- typed errors with retry hints and timeouts

It has one runtime dependency (`nostr-tools`) and uses the standard global `WebSocket` (Node 22+, Bun, Deno, browsers).

Tested against Buzz relay `0.3.0`, Buzz Desktop/CLI `1.0.15`, and `nostr-tools` `2.26.1`. Buzz is still moving; see [docs/protocol.md](docs/protocol.md) for the wire-level findings and known quirks.

## Install

```sh
pnpm add buzz-bot-kit
```

## Quick start

```ts
import { generateBuzzKeyPair, sendBuzzMessage } from "buzz-bot-kit"

// 1. Create a bot key. Add its public key to your Buzz relay and channel first.
const keys = generateBuzzKeyPair()
console.log("public key:", keys.publicKey)
console.log("npub:", keys.npub)
console.log("nsec (keep secret):", keys.nsec)

// 2. Send a message.
const result = await sendBuzzMessage(
  {
    relayUrl: "wss://relay.example",
    channelId: "11111111-2222-4333-8444-555555555555",
    secretKey: keys.secretKey, // hex or nsec
  },
  {
    content: "Hello from my bot",
  },
)

console.log("sent event:", result.eventId)
```

`sendBuzzMessage` opens one WebSocket, authenticates with NIP-42, publishes the message, waits for the relay to accept it, and closes the connection.

## Adding the bot to Buzz

On a **closed relay**, the bot key must first be a relay member, then a member of the channel:

1. **Relay membership**: claim a relay invite (for example with NIP-98 `POST /api/invites/claim` and `{"code":"<invite-code>"}`), or have a relay admin add the pubkey (`kind 9030`, NIP-43). Buzz CLI `1.0.15` has no invite-claim command.
2. **Channel membership**: open channels may allow self-join with NIP-29 `kind 9021` and `["h", channelId]`. Otherwise an owner adds the bot in Buzz Desktop or with the owner key:

   ```sh
   buzz channels add-member --channel <uuid> --pubkey <hex> --role bot
   ```

   Use role `bot` when the bot needs threads, mentions, commands, or canvas access. A `writer` role is write-only and cannot read.

When the `buzz` CLI is paired with Buzz Desktop, channel management events such as `kind 9000` and `9007` may be refused by the desktop signer. Add the bot in Buzz Desktop, or run the command with the owner key.

## Messages

```ts
import { createBuzzSender } from "buzz-bot-kit"

const send = createBuzzSender({
  connectTimeoutMs: 10_000,
  okTimeoutMs: 10_000,
})

// Reply in a thread (NIP-10)
await send(target, {
  content: "Recovered after 4m",
  replyTo: rootEventId,
})

// Mention a user and attach custom tags
await send(
  { ...target, mention: ["<user-hex-pubkey>"] },
  {
    content: "@alice the deploy is done",
    tags: [
      ["myapp", "event", "deploy.finished"],
      ["myapp", "env", "production"],
    ],
  },
)
```

Custom tags are preserved by the relay. The client always adds `["h", channelId]` and any reply/mention/attestation tags.

### Owner attestation

Pass an NIP-OA `["auth", owner, conditions, sig]` tag as a JSON string or array. It is attached to both the NIP-42 `AUTH` event and the published message:

```ts
await send(
  {
    ...target,
    ownerAttestation: JSON.stringify(["auth", ownerPubkey, "", signature]),
  },
  { content: "Hello from an attested agent" },
)
```

## Errors

All send failures reject with a `BuzzError` subclass. Check `error instanceof ...` or `error.code`.

| Class | `code` | Retryable | Meaning |
| --- | --- | --- | --- |
| `BuzzRelayUnreachable` | `BUZZ_RELAY_UNREACHABLE` | yes | Couldn't connect, timed out, or the socket closed before `OK`. |
| `BuzzAuthFailed` | `BUZZ_AUTH_FAILED` | no | Invalid key or the relay rejected NIP-42 `AUTH`. |
| `BuzzNotChannelMember` | `BUZZ_NOT_CHANNEL_MEMBER` | no | The bot isn't allowed to post in the channel. Includes `channelId`. |
| `BuzzRejected` | `BUZZ_REJECTED` | depends | Any other relay `OK false` reason; `retryable` is set for rate limits/internal errors. |

A relay `duplicate:` rejection is treated as delivered, because the event is already stored.

```ts
import { BuzzError } from "buzz-bot-kit"

try {
  await sendBuzzMessage(target, { content: "hello" })
} catch (error) {
  if (error instanceof BuzzError) {
    console.error(error.code, error.retryable, error.message)
  } else {
    throw error
  }
}
```

## API

- `generateBuzzKeyPair()` → `{ secretKey, nsec, publicKey, npub }`
- `keyPairFromSecret(secret)` → same shape; throws on an invalid key
- `parseSecretKey(secret)` → `Uint8Array | undefined`
- `sendBuzzMessage(target, message)` → `Promise<{ eventId: string }>`
- `createBuzzSender(options)` / `sendBuzzMessageWith(options)` → reusable sender
- `relayAuthUrl(relayUrl)` → scheme + host used in the NIP-42 `relay` tag

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Tests run against an in-process fake relay (`test/FakeBuzzRelay.ts`) with real WebSocket frames, NIP-42 challenges, signature verification, and channel membership checks. No external network is needed.

## License

[MIT](LICENSE). This project is unofficial and is not affiliated with Buzz or Block.
