import { createHmac } from "node:crypto";
import * as client from "openid-client";
import { NextRequest, NextResponse } from "next/server";
import {
  createOidcSession,
  equalSecret,
  loadAuthConfig,
  safeReturnTo,
  setSessionCookie,
  tokenHash,
} from "@/lib/auth";
import { createLogger } from "@/lib/logger";
import {
  getOidcSettings,
  hasAllowedGroup,
  OIDC_CALLBACK_PATH,
  OIDC_LOGIN_PATH,
  OidcConfigError,
  readGroups,
  type OidcSettings,
} from "@/lib/oidc-config";

const log = createLogger("Auth");
const TRANSACTION_COOKIE = "rundfunkarr-oidc";
const TRANSACTION_TTL_MS = 10 * 60_000;
const DISCOVERY_TTL_MS = 60 * 60_000;
const HTTP_TIMEOUT_SECONDS = 10;

// ---------------------------------------------------------------------------
// Provider configuration (discovery)

let discovery: { key: string; expiresAt: number; config: Promise<client.Configuration> } | null =
  null;

/** For tests: forget the cached provider metadata. */
export function resetOidcDiscovery() {
  discovery = null;
}

async function discover(settings: OidcSettings) {
  // http issuers are only allowed when the operator configures one explicitly.
  const execute = settings.issuer.protocol === "http:" ? [client.allowInsecureRequests] : [];
  const discovered = await client.discovery(
    settings.issuer,
    settings.clientId,
    undefined,
    undefined,
    {
      execute,
      timeout: HTTP_TIMEOUT_SECONDS,
    }
  );
  const metadata = discovered.serverMetadata();
  const methods = metadata.token_endpoint_auth_methods_supported;
  // Prefer client_secret_post: client_secret_basic form-encodes the credentials
  // first (RFC 6749), which not every provider decodes. Basic is the OIDC default
  // when the provider lists no methods. The metadata describes the provider, not
  // this client: some providers (Authelia, Ory Hydra) only accept the method the
  // client is registered with, so the operator can pin it.
  const method =
    settings.tokenAuthMethod ??
    (!methods ||
    (!methods.includes("client_secret_post") && methods.includes("client_secret_basic"))
      ? "client_secret_basic"
      : "client_secret_post");
  const auth = !settings.clientSecret
    ? client.None()
    : method === "client_secret_basic"
      ? client.ClientSecretBasic(settings.clientSecret)
      : client.ClientSecretPost(settings.clientSecret);
  const config = new client.Configuration(metadata, settings.clientId, undefined, auth);
  for (const apply of execute) apply(config);
  // Also verify the ID token signature against the provider's JWKS.
  client.enableNonRepudiationChecks(config);
  config.timeout = HTTP_TIMEOUT_SECONDS;
  return config;
}

function getClientConfig(settings: OidcSettings) {
  const key = [
    settings.issuer.href,
    settings.clientId,
    tokenHash(settings.clientSecret),
    settings.tokenAuthMethod,
  ].join("\n");
  if (!discovery || discovery.key !== key || discovery.expiresAt <= Date.now()) {
    const config = discover(settings);
    discovery = { key, expiresAt: Date.now() + DISCOVERY_TTL_MS, config };
    // A failed discovery must be retried on the next request.
    config.catch(() => {
      if (discovery?.config === config) discovery = null;
    });
  }
  return discovery.config;
}

// ---------------------------------------------------------------------------
// Login transaction (state, nonce, PKCE verifier, return address)

interface Transaction {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  expiresAt: number;
}

// The key is AuthConfig.revision: random, server-side only and never shown. The
// integration key would not do, because it is readable in Sonarr, Radarr and the
// settings. Saving the security settings also invalidates pending logins this way.
function sign(payload: string, key: string) {
  return createHmac("sha256", key).update(`oidc-transaction\n${payload}`).digest("hex");
}

function transactionCookieOptions(request: NextRequest, maxAge: number) {
  return {
    httpOnly: true,
    // Lax: the provider returns with a cross-site top-level GET.
    sameSite: "lax" as const,
    path: OIDC_CALLBACK_PATH,
    maxAge,
    secure:
      process.env.AUTH_COOKIE_SECURE === "true" ||
      new URL(process.env.AUTH_PUBLIC_URL || request.url).protocol === "https:",
  };
}

function writeTransaction(
  response: NextResponse,
  request: NextRequest,
  transaction: Transaction,
  key: string
) {
  const payload = Buffer.from(JSON.stringify(transaction)).toString("base64url");
  response.cookies.set(
    TRANSACTION_COOKIE,
    `${payload}.${sign(payload, key)}`,
    transactionCookieOptions(request, TRANSACTION_TTL_MS / 1000)
  );
}

function readTransaction(request: NextRequest, key: string): Transaction | null {
  const [payload, signature, extra] = (request.cookies.get(TRANSACTION_COOKIE)?.value || "").split(
    "."
  );
  if (!payload || !signature || extra !== undefined || !equalSecret(signature, sign(payload, key)))
    return null;
  try {
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Transaction;
    return typeof value.state === "string" &&
      typeof value.nonce === "string" &&
      typeof value.verifier === "string" &&
      typeof value.expiresAt === "number" &&
      value.expiresAt > Date.now()
      ? { ...value, returnTo: safeReturnTo(value.returnTo) }
      : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Minimal HTML pages for the redirect hop and for errors

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!
  );

function page(
  status: number,
  title: string,
  message: string,
  options: { link?: { href: string; label: string }; refreshTo?: string } = {}
) {
  const link = options.link
    ? `<p><a href="${escapeHtml(options.link.href)}">${escapeHtml(options.link.label)}</a></p>`
    : "";
  const refresh = options.refreshTo
    ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(options.refreshTo)}">`
    : "";
  const html = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${refresh}<title>${escapeHtml(title)} – RundfunkArr</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif}
body{display:grid;place-items:center;min-height:100dvh;margin:0;padding:1rem;box-sizing:border-box}
main{max-width:28rem}h1{font-size:1.25rem}p{line-height:1.5}a{color:#e8590c}
</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${link}</main></body></html>`;
  return new NextResponse(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // The callback URL carries the authorization code.
      "Referrer-Policy": "no-referrer",
    },
  });
}

const retryLink = (returnTo = "/") => ({
  href: `${OIDC_LOGIN_PATH}?returnTo=${encodeURIComponent(returnTo)}`,
  label: "Erneut anmelden",
});

const expiredPage = (returnTo?: string) =>
  page(
    400,
    "Anmeldung abgelaufen",
    "Die Anmeldung ist abgelaufen oder wurde in einem anderen Tab neu gestartet.",
    { link: retryLink(returnTo) }
  );

// openid-client wraps the specific failure ("response parameter iss missing",
// "JWT signature verification failed", ...) in a generic error. Follow the cause
// chain, but only through messages: the attached details can contain tokens.
function describeError(error: unknown) {
  if (!(error instanceof Error)) return String(error);
  const code =
    (error as { code?: unknown; error?: unknown }).error ?? (error as { code?: unknown }).code;
  const parts = [typeof code === "string" ? `${code}: ${error.message}` : error.message];
  let cause: unknown = error.cause;
  for (let depth = 0; cause instanceof Error && depth < 3; depth++) {
    if (!parts.includes(cause.message)) parts.push(cause.message);
    cause = cause.cause;
  }
  return parts.join(" <- ");
}

function configErrorPage(error: unknown) {
  log.error(`OIDC configuration: ${describeError(error)}`);
  return page(
    503,
    "Anmeldung nicht verfügbar",
    error instanceof OidcConfigError
      ? `Die OIDC-Konfiguration ist unvollständig: ${error.message}`
      : "Der Anmeldedienst ist nicht erreichbar. Bitte später erneut versuchen.",
    { link: { href: "/login", label: "Zur Anmeldeseite" } }
  );
}

// ---------------------------------------------------------------------------
// Flow

const CANONICAL_PARAM = "canonical";

/**
 * The transaction cookie only reaches the callback when the login starts on the
 * redirect URL's host. Returns that host's login address when the browser uses
 * another one (e.g. a LAN IP), or null when the login can start right here.
 */
function canonicalLoginUrl(request: NextRequest, settings: OidcSettings, returnTo: string) {
  const host = request.headers.get("host") || request.nextUrl.host;
  if (host.toLowerCase() === settings.redirectUrl.host) return null;
  // The login route redirects once at most: behind a reverse proxy that rewrites
  // the Host header, the request looks foreign on the right address, too.
  const onLoginRoute = request.nextUrl.pathname === OIDC_LOGIN_PATH;
  if (onLoginRoute && request.nextUrl.searchParams.has(CANONICAL_PARAM)) return null;
  const url = new URL(OIDC_LOGIN_PATH, settings.redirectUrl.origin);
  url.searchParams.set("returnTo", returnTo);
  // Not from proxy.ts: Next.js makes its redirects to the internal address
  // (http://localhost:<port>) relative, so the browser may still be on the wrong host.
  if (onLoginRoute) url.searchParams.set(CANONICAL_PARAM, "1");
  return url;
}

/** Redirects the browser to the provider's authorization endpoint. */
export async function startOidcLogin(request: NextRequest, returnTo: string | null) {
  let settings: OidcSettings | null;
  try {
    settings = getOidcSettings();
  } catch (error) {
    return configErrorPage(error);
  }
  if (!settings) return new NextResponse(null, { status: 404 });
  const canonical = canonicalLoginUrl(request, settings, safeReturnTo(returnTo));
  if (canonical) {
    const response = NextResponse.redirect(canonical, 302);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  try {
    const authConfig = await loadAuthConfig();
    const config = await getClientConfig(settings);
    const transaction: Transaction = {
      state: client.randomState(),
      nonce: client.randomNonce(),
      verifier: client.randomPKCECodeVerifier(),
      returnTo: safeReturnTo(returnTo),
      expiresAt: Date.now() + TRANSACTION_TTL_MS,
    };
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: settings.redirectUrl.href,
      scope: settings.scopes,
      state: transaction.state,
      nonce: transaction.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(transaction.verifier),
      code_challenge_method: "S256",
    });
    const response = NextResponse.redirect(url, 302);
    response.headers.set("Cache-Control", "no-store");
    writeTransaction(response, request, transaction, authConfig!.revision);
    return response;
  } catch (error) {
    return configErrorPage(error);
  }
}

async function endSessionUrl(
  config: client.Configuration,
  settings: OidcSettings,
  idToken?: string
) {
  if (!config.serverMetadata().end_session_endpoint) return null;
  const parameters: Record<string, string> = {
    post_logout_redirect_uri: new URL("/login", settings.redirectUrl.origin).href,
  };
  if (idToken) parameters.id_token_hint = idToken;
  return client.buildEndSessionUrl(config, parameters).href;
}

/**
 * Whether the stored ID token (verified at login) belongs to the current provider
 * and client. After a change of either, it must not be sent to the new provider.
 */
function isCurrentIdToken(config: client.Configuration, clientId: string, idToken: string) {
  try {
    const { iss, aud } = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString());
    return iss === config.serverMetadata().issuer && [aud].flat().includes(clientId);
  } catch {
    return false;
  }
}

/** RP-initiated logout URL, or null when OIDC or the provider's end_session_endpoint is missing. */
export async function getOidcLogoutUrl(idToken: string | null) {
  const settings = getOidcSettings();
  if (!settings) return null;
  const config = await getClientConfig(settings);
  const hint =
    idToken && isCurrentIdToken(config, settings.clientId, idToken) ? idToken : undefined;
  return endSessionUrl(config, settings, hint);
}

/** Handles the provider's redirect back to OIDC_CALLBACK_PATH. */
export async function completeOidcLogin(request: NextRequest) {
  let settings: OidcSettings | null;
  try {
    settings = getOidcSettings();
  } catch (error) {
    return configErrorPage(error);
  }
  if (!settings) return new NextResponse(null, { status: 404 });
  const response = await handleCallback(request, settings);
  // Each transaction is single use, whatever the outcome.
  response.cookies.set(TRANSACTION_COOKIE, "", transactionCookieOptions(request, 0));
  return response;
}

async function handleCallback(request: NextRequest, settings: OidcSettings) {
  const params = request.nextUrl.searchParams;
  let authConfig, config;
  try {
    authConfig = (await loadAuthConfig())!;
    config = await getClientConfig(settings);
  } catch (error) {
    return configErrorPage(error);
  }
  const transaction = readTransaction(request, authConfig.revision);
  if (!transaction) {
    log.warn("OIDC callback without a valid login transaction");
    return expiredPage();
  }
  const providerError = params.get("error");
  if (providerError) {
    log.warn(`OIDC provider returned an error: ${providerError.slice(0, 100)}`);
    return page(
      providerError === "access_denied" ? 403 : 400,
      "Anmeldung abgelehnt",
      `Der Anmeldedienst hat die Anmeldung nicht abgeschlossen (${providerError.slice(0, 100)}).`,
      { link: retryLink(transaction.returnTo) }
    );
  }

  let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
  let claims: client.IDToken;
  try {
    // Validate against the configured redirect URL; request.url may carry an internal address.
    const currentUrl = new URL(settings.redirectUrl);
    currentUrl.search = request.nextUrl.search;
    tokens = await client.authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: transaction.verifier,
      expectedState: transaction.state,
      expectedNonce: transaction.nonce,
      idTokenExpected: true,
    });
    claims = tokens.claims()!;
  } catch (error) {
    log.warn(`OIDC login failed: ${describeError(error)}`);
    return page(
      400,
      "Anmeldung fehlgeschlagen",
      "Die Antwort des Anmeldedienstes konnte nicht bestätigt werden.",
      { link: retryLink(transaction.returnTo) }
    );
  }

  const account = String(claims.preferred_username || claims.email || claims.sub);
  if (settings.allowedGroups.length > 0) {
    let groups = readGroups(claims);
    if (!groups && tokens.access_token && config.serverMetadata().userinfo_endpoint) {
      try {
        groups = readGroups(await client.fetchUserInfo(config, tokens.access_token, claims.sub));
      } catch (error) {
        log.warn(`OIDC userinfo request failed: ${describeError(error)}`);
      }
    }
    if (!hasAllowedGroup(groups, settings.allowedGroups)) {
      log.warn(`OIDC login denied for ${account}: not in an allowed group`);
      const logout = await endSessionUrl(config, settings, tokens.id_token).catch(() => null);
      return page(
        403,
        "Kein Zugriff",
        `Das Konto „${account}“ gehört zu keiner Gruppe, die für RundfunkArr freigegeben ist. ` +
          "Bitte die Administration um Zugriff bitten oder mit einem anderen Konto anmelden.",
        logout ? { link: { href: logout, label: "Abmelden und anderes Konto verwenden" } } : {}
      );
    }
  }

  const session = await createOidcSession(tokens.id_token, authConfig.revision);
  if (!session) {
    log.warn("OIDC login discarded: the security settings changed in the meantime");
    return expiredPage(transaction.returnTo);
  }
  log.info(`OIDC login: ${account}`);
  // The session cookie is SameSite=Strict and this response belongs to a navigation
  // started on the provider's site. A same-site follow-up navigation makes the
  // browser send the new cookie with the first page request.
  const result = page(200, "Angemeldet", "Weiter zu RundfunkArr …", {
    refreshTo: transaction.returnTo,
    link: { href: transaction.returnTo, label: "Weiter" },
  });
  setSessionCookie(result, request, session.token, session.data.expiresAt);
  return result;
}

/**
 * Only a top-level page load may start a login at the provider. Starting one
 * replaces the pending transaction cookie, so an image, fetch or prefetch that
 * runs while the user is at the provider would break that login (state mismatch)
 * or send the user back to the wrong address (e.g. an image). Browsers mark the
 * request with Sec-Fetch-*; clients without these headers are treated as pages.
 */
export function isPageNavigation(request: NextRequest) {
  const headers = request.headers;
  if (
    headers.has("next-router-prefetch") ||
    headers.has("rsc") ||
    headers.get("purpose") === "prefetch" ||
    headers.get("sec-purpose")?.includes("prefetch") === true
  )
    return false;
  const mode = headers.get("sec-fetch-mode");
  const dest = headers.get("sec-fetch-dest");
  return (!mode || mode === "navigate") && (!dest || dest === "document");
}
