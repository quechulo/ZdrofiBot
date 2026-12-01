import { KmsKeyWrapper } from "./kms.js";
import { LocalKeyWrapper, type KeyWrapper } from "./secret-box.js";

export interface KeyWrapperSettings {
  /** Cloud KMS crypto key. Takes precedence when set. */
  kmsKeyName: string | null;
  /** Development master key, base64. Refused in production. */
  localKek: string | null;
  production: boolean;
}

export function keyWrapperSettings(env: NodeJS.ProcessEnv): KeyWrapperSettings {
  return {
    kmsKeyName: env.KMS_KEY_NAME || null,
    localKek: env.SECRETS_LOCAL_KEK || null,
    production: env.NODE_ENV === "production",
  };
}

/**
 * KMS when it's configured, the local key otherwise. Production never falls back
 * to a key that sits in an environment variable.
 */
export function createKeyWrapper(settings: KeyWrapperSettings): { wrapper: KeyWrapper; description: string } {
  if (settings.kmsKeyName) {
    return { wrapper: new KmsKeyWrapper(settings.kmsKeyName), description: `Cloud KMS (${settings.kmsKeyName})` };
  }
  if (settings.production) throw new Error("KMS_KEY_NAME must be set in production");
  if (!settings.localKek) throw new Error("Set SECRETS_LOCAL_KEK for development, or KMS_KEY_NAME");
  return { wrapper: new LocalKeyWrapper(settings.localKek), description: "local development key" };
}
