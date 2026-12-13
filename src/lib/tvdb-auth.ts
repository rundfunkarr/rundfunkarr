export interface TvdbLoginPayload {
  apikey: string;
  pin?: string;
}

export const TVDB_CREDENTIAL_SETTING_KEYS = ["api.tvdb.key", "api.tvdb.pin"] as const;

const TVDB_CREDENTIAL_SETTING_KEY_SET = new Set<string>(TVDB_CREDENTIAL_SETTING_KEYS);

export function isTvdbCredentialSettingKey(key: string): boolean {
  return TVDB_CREDENTIAL_SETTING_KEY_SET.has(key);
}

export function buildTvdbLoginPayload(
  apiKey: string | null | undefined,
  pin?: string | null
): TvdbLoginPayload | null {
  const trimmedApiKey = apiKey?.trim();
  if (!trimmedApiKey) {
    return null;
  }

  const trimmedPin = pin?.trim();
  if (!trimmedPin) {
    return { apikey: trimmedApiKey };
  }

  return { apikey: trimmedApiKey, pin: trimmedPin };
}

const TVDB_V4_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * TheTVDB v4 keys are UUIDs. Legacy v2/v3 keys look different and the v4 login rejects
 * them as InvalidAPIKey, so a rejected key in another format is most likely a legacy key.
 */
export function isTvdbV4KeyFormat(apiKey: string): boolean {
  return TVDB_V4_KEY_PATTERN.test(apiKey.trim());
}

export const TVDB_LEGACY_KEY_HINT =
  "Der Key hat nicht das Format eines TVDB-v4-API-Keys. RundfunkArr nutzt die TVDB-v4-API; " +
  "Legacy-Keys (v2/v3) werden dort nicht akzeptiert. Einen v4-Key gibt es unter " +
  "thetvdb.com/api-information.";
