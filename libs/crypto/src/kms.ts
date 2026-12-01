import type { KeyWrapper } from "./secret-box.js";

type Bytes = Uint8Array | string | null | undefined;

/**
 * The two calls used from `@google-cloud/kms`'s KeyManagementServiceClient, so
 * tests can pass a fake. Both resolve to `[response, ...]`, as the real client does.
 */
export interface KmsClient {
  encrypt(request: { name: string; plaintext: Buffer; additionalAuthenticatedData: Buffer }): Promise<[{ ciphertext?: Bytes }, ...unknown[]]>;
  decrypt(request: { name: string; ciphertext: Buffer; additionalAuthenticatedData: Buffer }): Promise<[{ plaintext?: Bytes }, ...unknown[]]>;
}

/** A crypto key, not a key version: KMS picks the version from the ciphertext on decrypt. */
const KEY_NAME = /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/;

function toBuffer(value: Bytes, field: string): Buffer {
  if (value === null || value === undefined || value.length === 0) throw new Error(`KMS returned no ${field}`);
  return typeof value === "string" ? Buffer.from(value, "base64") : Buffer.from(value);
}

/**
 * Data keys wrapped by Cloud KMS, so the master key never leaves Google. The
 * context goes in as additional authenticated data, so a wrapped key copied to
 * another account or kind won't unwrap there, as with LocalKeyWrapper.
 *
 * On a GCE VM the client authenticates as the VM's service account through the
 * metadata server, so no credential file is needed. The library is loaded on the
 * first call, so development without KMS never pays for it.
 */
export class KmsKeyWrapper implements KeyWrapper {
  private client: Promise<KmsClient> | undefined;

  constructor(
    private readonly keyName: string,
    client?: KmsClient,
  ) {
    if (!KEY_NAME.test(keyName)) {
      throw new Error("KMS_KEY_NAME must look like projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>");
    }
    if (client) this.client = Promise.resolve(client);
  }

  private connect(): Promise<KmsClient> {
    this.client ??= import("@google-cloud/kms").then(
      ({ KeyManagementServiceClient }) => new KeyManagementServiceClient() as unknown as KmsClient,
    );
    return this.client;
  }

  async wrap(dataKey: Buffer, context: string): Promise<Buffer> {
    const client = await this.connect();
    const [response] = await client.encrypt({
      name: this.keyName,
      plaintext: dataKey,
      additionalAuthenticatedData: Buffer.from(context),
    });
    return toBuffer(response.ciphertext, "ciphertext");
  }

  async unwrap(wrapped: Buffer, context: string): Promise<Buffer> {
    const client = await this.connect();
    const [response] = await client.decrypt({
      name: this.keyName,
      ciphertext: wrapped,
      additionalAuthenticatedData: Buffer.from(context),
    });
    return toBuffer(response.plaintext, "plaintext");
  }
}
