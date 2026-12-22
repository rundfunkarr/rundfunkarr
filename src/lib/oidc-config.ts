import { rememberLogSecret } from "@/lib/logger";

export const OIDC_CALLBACK_PATH = "/api/auth/oidc/callback";
export const OIDC_LOGIN_PATH = "/api/auth/oidc/login";
const DEFAULT_SCOPES = "openid profile email groups";

const TOKEN_AUTH_METHODS = ["client_secret_basic", "client_secret_post"] as const;
export type TokenAuthMethod = (typeof TOKEN_AUTH_METHODS)[number];

export interface OidcSettings {
  issuer: URL;
  clientId: string;
  /** Empty for public clients that rely on PKCE alone. Never persisted or logged. */
  clientSecret: string;
  redirectUrl: URL;
  /** Undefined: chosen from the methods the provider advertises. */
  tokenAuthMethod?: TokenAuthMethod;
  scopes: string;
  allowedGroups: string[];
  autoRedirect: boolean;
  disablePasswordLogin: boolean;
}

export class OidcConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** OIDC is switched on by OIDC_ISSUER. Incomplete settings then fail closed. */
export function isOidcEnabled(env: Env = process.env) {
  return !!env.OIDC_ISSUER?.trim();
}

function flag(value: string | undefined, fallback: boolean) {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new OidcConfigError(`Ungültiger Wahrheitswert: ${value}`);
}

function tokenAuthMethod(value: string | undefined): TokenAuthMethod | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  const method = TOKEN_AUTH_METHODS.find((candidate) => candidate === normalized);
  if (!method)
    throw new OidcConfigError(
      `OIDC_TOKEN_AUTH_METHOD muss ${TOKEN_AUTH_METHODS.join(" oder ")} sein.`
    );
  return method;
}

function httpUrl(name: string, value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OidcConfigError(`${name} ist keine gültige Adresse.`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new OidcConfigError(`${name} muss eine http(s)-Adresse ohne Zugangsdaten sein.`);
  return url;
}

/**
 * OIDC_DISABLE_PASSWORD_LOGIN on its own: the password form stays available as a
 * fallback when other OIDC settings are broken. An unreadable value fails closed.
 */
export function isPasswordLoginDisabled(env: Env = process.env) {
  if (!isOidcEnabled(env)) return false;
  try {
    return flag(env.OIDC_DISABLE_PASSWORD_LOGIN, false);
  } catch {
    return true;
  }
}

/**
 * Reads the OIDC configuration from the environment. Returns null when OIDC is
 * not configured and throws OidcConfigError when it is configured incompletely.
 */
export function getOidcSettings(env: Env = process.env): OidcSettings | null {
  if (!isOidcEnabled(env)) return null;
  const clientSecret = env.OIDC_CLIENT_SECRET?.trim() || "";
  rememberLogSecret(clientSecret);
  const issuer = httpUrl("OIDC_ISSUER", env.OIDC_ISSUER!.trim());
  const clientId = env.OIDC_CLIENT_ID?.trim();
  if (!clientId) throw new OidcConfigError("OIDC_CLIENT_ID fehlt.");

  const explicitRedirect = env.OIDC_REDIRECT_URL?.trim();
  const publicUrl = env.AUTH_PUBLIC_URL?.trim();
  if (!explicitRedirect && !publicUrl)
    throw new OidcConfigError("OIDC_REDIRECT_URL oder AUTH_PUBLIC_URL setzen.");
  const redirectUrl = explicitRedirect
    ? httpUrl("OIDC_REDIRECT_URL", explicitRedirect)
    : new URL(OIDC_CALLBACK_PATH, httpUrl("AUTH_PUBLIC_URL", publicUrl!).origin);
  // After the login the browser stays on the redirect URL's origin, while the
  // origin check for settings and logout only accepts AUTH_PUBLIC_URL.
  if (publicUrl && httpUrl("AUTH_PUBLIC_URL", publicUrl).origin !== redirectUrl.origin)
    throw new OidcConfigError(
      "OIDC_REDIRECT_URL und AUTH_PUBLIC_URL müssen dieselbe Adresse verwenden."
    );
  if (redirectUrl.pathname !== OIDC_CALLBACK_PATH || redirectUrl.search || redirectUrl.hash)
    throw new OidcConfigError(`OIDC_REDIRECT_URL muss auf ${OIDC_CALLBACK_PATH} zeigen.`);

  const scopes = (env.OIDC_SCOPES?.trim() || DEFAULT_SCOPES).split(/\s+/);
  if (!scopes.includes("openid")) scopes.unshift("openid");

  return {
    issuer,
    clientId,
    clientSecret,
    redirectUrl,
    tokenAuthMethod: tokenAuthMethod(env.OIDC_TOKEN_AUTH_METHOD),
    scopes: scopes.join(" "),
    allowedGroups: (env.OIDC_ALLOWED_GROUPS || "")
      .split(",")
      .map((group) => group.trim())
      .filter(Boolean),
    autoRedirect: flag(env.OIDC_AUTO_REDIRECT, true),
    disablePasswordLogin: flag(env.OIDC_DISABLE_PASSWORD_LOGIN, false),
  };
}

/** Read-only summary for the security settings. Contains no client credentials. */
export function describeOidc(env: Env = process.env) {
  if (!isOidcEnabled(env)) return { configured: false as const };
  try {
    const settings = getOidcSettings(env)!;
    return {
      configured: true as const,
      issuer: settings.issuer.href,
      redirectUrl: settings.redirectUrl.href,
      scopes: settings.scopes,
      allowedGroups: settings.allowedGroups,
      autoRedirect: settings.autoRedirect,
      passwordLoginDisabled: settings.disablePasswordLogin,
    };
  } catch (error) {
    return {
      configured: true as const,
      error: error instanceof OidcConfigError ? error.message : "OIDC-Konfiguration prüfen.",
    };
  }
}

/** The groups claim may be an array (Pocket ID, Keycloak, Authentik) or a single string. */
export function readGroups(claims: Record<string, unknown> | undefined): string[] | undefined {
  const value = claims?.groups;
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return undefined;
}

export function hasAllowedGroup(groups: string[] | undefined, allowedGroups: string[]) {
  if (allowedGroups.length === 0) return true;
  return !!groups?.some((group) => allowedGroups.includes(group));
}
