import { describe, expect, it } from "vitest"
import { generateSecretKey } from "nostr-tools"
import { generateBuzzKeyPair, keyPairFromSecret, parseSecretKey } from "../src/index.js"

describe("keys", () => {
  it("generates a hex/nsec key pair", () => {
    const keys = generateBuzzKeyPair()
    expect(keys.secretKey).toMatch(/^[0-9a-f]{64}$/)
    expect(keys.publicKey).toMatch(/^[0-9a-f]{64}$/)
    expect(keys.nsec).toMatch(/^nsec1/)
    expect(keys.npub).toMatch(/^npub1/)
    expect(keyPairFromSecret(keys.secretKey)).toEqual(keys)
    expect(keyPairFromSecret(keys.nsec)).toEqual(keys)
  })

  it("parses 32-byte secrets and rejects invalid input", () => {
    const secret = generateSecretKey()
    expect(parseSecretKey(secret)).toBe(secret)
    expect(parseSecretKey("nsec1invalid")).toBeUndefined()
    expect(parseSecretKey("not-a-key")).toBeUndefined()
    expect(parseSecretKey("a".repeat(64))).toHaveLength(32)
  })

  it("throws for an invalid key when building a key pair from it", () => {
    expect(() => keyPairFromSecret("")).toThrow(/Invalid Buzz secret key/)
  })
})
