# Buzz protocol notes

Field notes from testing against a live Buzz relay and Buzz Desktop. They are
the wire-level details behind `buzz-bot-kit`; Buzz is still moving, so re-check
against your relay version.

## Versions tested

| Component | Version tested |
| --- | --- |
| Relay | Buzz relay `0.3.0` (`github.com/block/buzz`, NIP-11 `version: "0.3.0"`) |
| Desktop / CLI | Buzz Desktop `1.0.15` |
| Signing library | `nostr-tools` `2.26.1` |

## Identity and onboarding

- A Buzz bot identity is a Nostr key pair. Keep the secret key private; return
  only the `npub` or hex pubkey during setup.
- On a **closed relay**, the key must first become a **relay member**:
  - claim a relay invite with NIP-98 `POST /api/invites/claim` and body
    `{"code":"<invite-code>"}`; or
  - have a relay admin add it (`kind 9030`, NIP-43).
  Buzz CLI `1.0.15` has no claim command; this is implemented with a kind
  `27235` HTTP auth event.
- Channel membership:
  - an open channel without `admin_adds` may let the bot self-join with NIP-29
    `kind 9021` plus `["h", channelId]` (usually getting `join_role: member`),
    or an owner can add it;
  - an owner can add it with
    `buzz channels add-member --channel <uuid> --pubkey <hex> --role bot`.
    CLI `1.0.15` accepts roles `owner`, `admin`, `member`, `guest`, `bot`.
    The relay also implements a `writer` role (write-only, private channels)
    via NIP-29 `kind 9000` `["role","writer"]`, though the CLI does not expose
    it. Use `bot` for threads, mentions, commands, or canvas; `writer` can
    only post/reply/react and cannot read.
  - when the `buzz` CLI is paired with Buzz Desktop, the desktop refuses to
    sign channel-management events locally (`kind 9000`, `9007`: "can't be
    signed by a local tool; use Buzz"). Add the bot in Buzz Desktop, or run
    the command/host with the owner key itself.
- NIP-OA owner attestation: the relay stores an
  `["auth", <owner>, "<conditions>", "<sig>"]` tag on events and records the
  owner when an agent authenticates with it. Attach the tag to both the NIP-42
  `AUTH` event and published events. It is optional for a plain bot key.

## Wire protocol

- Connect one WebSocket to the relay. The relay proactively sends
  `["AUTH", "<challenge>"]`. Reply with **`["AUTH", signedEvent]`** (not
  `["EVENT", …]`): kind `22242`, tags `["relay", "<url>"]` (must match the
  tenant scheme + host, no path or trailing slash), `["challenge", challenge]`,
  empty content, timestamp within ±120 s. The relay answers
  `["OK", id, true, ""]`. Unauthenticated events get
  `["OK", id, false, "auth-required: not authenticated"]`.
- Publish a channel message: sign kind `9` with `["h", <channel uuid>]`, send
  `["EVENT", event]`, await `["OK", id, accepted, reason]`. Rejections are
  prefixed (`auth-required:`, `restricted:`, `invalid:`, `duplicate:`); the
  relay advertises `auth_required: true`, `restricted_writes: true`, and up to
  512 KiB frames (`limitation.max_message_length`).
- **Custom tags survive storage.** Application tags such as
  `["myapp","incident","inc_…"]` are returned verbatim in `EVENT` responses.
  They are multi-letter tags, so filter by `#h` or event ids rather than
  `#myapp`.
- **NIP-10 threads**: a reply is kind `9` with
  `["e", <root event id>, "", "reply"]` plus `["h", channel]`. The relay
  creates thread metadata atomically and the reply comes back from a `#e`
  query. Buzz's own replies carry only the root `e` tag with the `reply`
  marker (no separate `root` marker); Buzz Desktop renders them as one thread.
- **Mentions**: `["p", <pubkey>]` marks a mention and `#p` filters match it.
  `#p` is also how mentions and reply notifications reach a bot. Avoid
  `["p", owner, "", "owner"]` (workflow attribution form, excluded from `#p`).
  Mentions render as profile chips when the `p`-tagged pubkey's display name
  appears as `@name` in the content.
- **Reactions**: kind `7`, content an emoji, tags `["e", targetId]` and
  `["h", channel]`; reading reactions works through `#e`/`#h`.
- **Markdown**: messages render GitHub-flavoured markdown in Buzz Desktop
  (headings, lists, tables, fenced code, strikethrough, autolinks,
  `||spoilers||`). Raw HTML is **not** rendered. No HTML, embed, iframe, or
  WebAssembly in messages. Tables over the client's cell budget fall back to
  plain text.
- **Link previews**: the desktop link-preview plugin fetches linked pages
  client-side (desktop only, first five cards). Links written as
  `[label](<url>)` or `<url>` suppress the preview card; plain or normal
  markdown links get one.

## Rich content

- **Images** render inline when uploaded through Blossom and referenced in the
  message: `![name](<https://relay/media/<sha256>.png>)` plus a NIP-92 `imeta`
  tag (`url`, `m`, `size`, `x`, `filename`, optional `dim`). Upload with
  `PUT <http-relay>/upload` (the legacy `/media/upload` alias exists), raw
  bytes, `Content-Type`, `X-SHA-256`, and
  `Authorization: Nostr <base64(kind 24242 event)>` with tags
  `["t","upload"]`, `["x",sha256]`, `["expiration", now+60]`,
  `["server", host]`, content `"Upload file"`. The response is a Blossom
  descriptor (`url`, `sha256`, `size`, `type`, `uploaded`, `dim`, `blurhash`,
  `thumb`).
- **Video MP4** plays inline in the timeline through the same markdown embed
  and `imeta` tags (`m video/mp4`, optional `duration`). The relay rejects
  non-fast-start files (`moov` atom not at front) and files with non-canonical
  metadata. Re-encode/remux to MP4/H.264 fast-start before upload.
- Upload limits: images 50 MB, GIFs 10 MB, video 500 MB, other files 100 MB;
  video max 30 minutes.
- **Media reads are authenticated**: `GET /media/<sha>.<ext>` returns `401`
  without a Blossom `t=get` proof, not just the raw URL. Sign a `kind 24242`
  event with `["t","get"]`, `["x",sha256]`, `["expiration", …]`,
  `["server", host]`.
- **Canvas**: a bot with role `member` or `bot` can write the channel canvas
  as kind `40100` with `["h", <channel uuid>]` and markdown content. The whole
  document replaces the previous one (`buzz canvas set --channel <uuid>
  --content <markdown>`); `writer` cannot write canvas. The desktop renders
  markdown in the canvas panel (no raw HTML, no inline images).

## Limits and notes

- No HTML, iframe, embed, or WebAssembly inside messages.
- No buttons; interactivity stays in linked pages. Edits exist as kind `40003`
  in Buzz, but thread replies are the simple, reliable update mechanism.
- Buzz remote-agent/inbox features and workflows are separate from channel
  messaging.
- The library sends one message per connection. For long-lived bots, keep a
  connection open and subscribe with NIP-01 `REQ`/`CLOSE`, re-authenticating
  after reconnects.
