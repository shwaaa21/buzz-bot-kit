import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools"

export interface BuzzKeyPair {
  /** 64-character lowercase hex secret key. Keep this private. */
  readonly secretKey: string
  /** Bech32 `nsec1…` form of the same secret key. Keep this private. */
  readonly nsec: string
  /** 64-character lowercase hex public key. */
  readonly publicKey: string
  /** Bech32 `npub1…` form of the public key. Safe to share. */
  readonly npub: string
}

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

/** Parses a 64-character hex key or an `nsec1…` key. Returns undefined when invalid. */
export const parseSecretKey = (secret: string | Uint8Array): Uint8Array | undefined => {
  if (secret instanceof Uint8Array) return secret.length === 32 ? secret : undefined
  const value = secret.trim()
  if (value.startsWith("nsec")) {
    try {
      const decoded = nip19.decode(value)
      return decoded.type === "nsec" ? decoded.data : undefined
    } catch {
      return undefined
    }
  }
  if (!/^[0-9a-f]{64}$/i.test(value)) return undefined
  const bytes = new Uint8Array(32)
  for (let index = 0; index < 32; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
  }
  return bytes
}

/** Builds a key pair from a hex or `nsec` secret key. Throws on an invalid key. */
export const keyPairFromSecret = (secret: string | Uint8Array): BuzzKeyPair => {
  const bytes = parseSecretKey(secret)
  if (bytes === undefined) {
    throw new Error("Invalid Buzz secret key: expected a 64-character hex key or an nsec.")
  }
  try {
    const publicKey = getPublicKey(bytes)
    return {
      secretKey: toHex(bytes),
      nsec: nip19.nsecEncode(bytes),
      publicKey,
      npub: nip19.npubEncode(publicKey),
    }
  } catch (cause) {
    throw new Error("Invalid Buzz secret key: not a valid secp256k1 key.", { cause })
  }
}

/** Generates a fresh Nostr key pair for a Buzz bot. */
export const generateBuzzKeyPair = (): BuzzKeyPair => keyPairFromSecret(generateSecretKey())
