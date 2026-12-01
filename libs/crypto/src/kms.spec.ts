import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { createKeyWrapper, keyWrapperSettings } from "./key-wrapper.js";
import { KmsKeyWrapper, type KmsClient } from "./kms.js";
import { LocalKeyWrapper, SecretBox } from "./secret-box.js";

const KEY = "projects/p/locations/europe-central2/keyRings/zdrofibot/cryptoKeys/secrets";

/**
 * Behaves like Cloud KMS: AES-GCM under a key it never reveals, with the
 * additional authenticated data bound in, so a wrong context fails to decrypt.
 */
class FakeKms implements KmsClient {
  readonly calls: Array<{ method: string; name: string; aad: string }> = [];
  private readonly key = crypto.randomBytes(32);

  async encrypt(request: { name: string; plaintext: Buffer; additionalAuthenticatedData: Buffer }) {
    this.calls.push({ method: "encrypt", name: request.name, aad: request.additionalAuthenticatedData.toString() });
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(request.additionalAuthenticatedData);
    const body = Buffer.concat([cipher.update(request.plaintext), cipher.final()]);
    // The real client returns bytes as a Uint8Array.
    return [{ ciphertext: new Uint8Array(Buffer.concat([nonce, cipher.getAuthTag(), body])) }] as [{ ciphertext: Uint8Array }];
  }

  async decrypt(request: { name: string; ciphertext: Buffer; additionalAuthenticatedData: Buffer }) {
    this.calls.push({ method: "decrypt", name: request.name, aad: request.additionalAuthenticatedData.toString() });
    const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, request.ciphertext.subarray(0, 12));
    decipher.setAAD(request.additionalAuthenticatedData);
    decipher.setAuthTag(request.ciphertext.subarray(12, 28));
    return [{ plaintext: Buffer.concat([decipher.update(request.ciphertext.subarray(28)), decipher.final()]) }] as [{ plaintext: Buffer }];
  }
}

describe("KmsKeyWrapper", () => {
  it("wraps data keys through KMS, with the secret's context as authenticated data", async () => {
    const kms = new FakeKms();
    const box = new SecretBox(new KmsKeyWrapper(KEY, kms));
    const sealed = await box.seal(Buffer.from("session"), "account-1:storage_state");

    expect((await box.open(sealed, "account-1:storage_state")).toString()).toBe("session");
    expect(kms.calls).toEqual([
      { method: "encrypt", name: KEY, aad: "account-1:storage_state" },
      { method: "decrypt", name: KEY, aad: "account-1:storage_state" },
    ]);
    // KMS only ever sees the 32-byte data key, never the secret.
    expect(sealed.wrappedDek.includes(Buffer.from("session"))).toBe(false);
  });

  it("refuses a secret moved to another account or kind", async () => {
    const box = new SecretBox(new KmsKeyWrapper(KEY, new FakeKms()));
    const sealed = await box.seal(Buffer.from("hasło"), "account-1:password");
    await expect(box.open(sealed, "account-2:password")).rejects.toThrow();
    await expect(box.open(sealed, "account-1:storage_state")).rejects.toThrow();
  });

  it("can't open what the local key sealed, so the two can't be mixed up silently", async () => {
    const sealed = await new SecretBox(new LocalKeyWrapper(LocalKeyWrapper.generateKey())).seal(Buffer.from("x"), "c");
    await expect(new SecretBox(new KmsKeyWrapper(KEY, new FakeKms())).open(sealed, "c")).rejects.toThrow();
  });

  it("rejects an empty reply instead of using an empty key", async () => {
    const empty: KmsClient = {
      encrypt: async () => [{ ciphertext: new Uint8Array() }],
      decrypt: async () => [{ plaintext: null }],
    };
    const wrapper = new KmsKeyWrapper(KEY, empty);
    await expect(wrapper.wrap(crypto.randomBytes(32), "c")).rejects.toThrow("KMS returned no ciphertext");
    await expect(wrapper.unwrap(Buffer.from("x"), "c")).rejects.toThrow("KMS returned no plaintext");
  });

  it("loads the real client library, which offers both calls", async () => {
    // Constructing the client doesn't connect or authenticate; only a call would.
    const { KeyManagementServiceClient } = await import("@google-cloud/kms");
    const client = new KeyManagementServiceClient();
    expect([typeof client.encrypt, typeof client.decrypt]).toEqual(["function", "function"]);
    await client.close();
  });

  it("takes a crypto key, not a key version or a typo", () => {
    expect(() => new KmsKeyWrapper(`${KEY}/cryptoKeyVersions/1`, new FakeKms())).toThrow("KMS_KEY_NAME must look like");
    expect(() => new KmsKeyWrapper("secrets", new FakeKms())).toThrow("KMS_KEY_NAME must look like");
  });
});

describe("createKeyWrapper", () => {
  const localKek = LocalKeyWrapper.generateKey();

  it("uses KMS when it's configured, even with a local key present", () => {
    const { wrapper, description } = createKeyWrapper({ kmsKeyName: KEY, localKek, production: true });
    expect(wrapper).toBeInstanceOf(KmsKeyWrapper);
    expect(description).toContain("Cloud KMS");
  });

  it("uses the local key in development", () => {
    expect(createKeyWrapper({ kmsKeyName: null, localKek, production: false }).wrapper).toBeInstanceOf(LocalKeyWrapper);
  });

  it("refuses the local key in production", () => {
    expect(() => createKeyWrapper({ kmsKeyName: null, localKek, production: true })).toThrow("KMS_KEY_NAME must be set in production");
  });

  it("explains what to set when neither is", () => {
    expect(() => createKeyWrapper({ kmsKeyName: null, localKek: null, production: false })).toThrow("SECRETS_LOCAL_KEK");
  });

  it("reads the settings from the environment, treating empty values as unset", () => {
    expect(keyWrapperSettings({ KMS_KEY_NAME: "", SECRETS_LOCAL_KEK: localKek, NODE_ENV: "production" })).toEqual({
      kmsKeyName: null,
      localKek,
      production: true,
    });
  });
});
