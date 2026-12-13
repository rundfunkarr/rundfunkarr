export interface ApiCredentialResult {
  valid: boolean;
  /** Set when TheTVDB rejected a key that does not look like a v4 key. */
  reason?: "tvdb-legacy-key";
}

/** Use the server to validate both newly entered and masked saved credentials. */
export async function validateApiCredentials(
  provider: "tvdb" | "tmdb",
  key: string,
  pin?: string
): Promise<ApiCredentialResult> {
  const response = await fetch("/api/settings/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, key, pin }),
  });
  if (!response.ok) return { valid: false };
  const result = await response.json();
  if (result.valid === true) return { valid: true };
  return result.reason === "tvdb-legacy-key"
    ? { valid: false, reason: "tvdb-legacy-key" }
    : { valid: false };
}
