import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { NextRequest } from "next/server";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";

// SQLite transactions and RSA key generation need headroom on busy CI hosts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const db = await vi.hoisted(async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { PrismaClient } = await import("@prisma/client");
  const directory = await mkdtemp(join(tmpdir(), "rundfunkarr-oidc-test-"));
  return { directory, prisma: new PrismaClient({ datasourceUrl: `file:${directory}/test.db` }) };
});
vi.mock("@/lib/db", () => ({ prisma: db.prisma }));

import { hashPassword, SESSION_COOKIE, tokenHash } from "./auth";
import { describeOidc, getOidcSettings, hasAllowedGroup, readGroups } from "./oidc-config";
import { resetOidcDiscovery } from "./oidc";
import { redactLog } from "./logger";
import { config as proxyConfig, proxy } from "@/proxy";
import { GET as oidcLogin } from "@/app/api/auth/oidc/login/route";
import { GET as oidcCallback } from "@/app/api/auth/oidc/callback/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as passwordLogin } from "@/app/api/auth/login/route";
import { GET as getSettings, POST as saveSettings } from "@/app/api/auth/settings/route";
import { GET as sessionStatus } from "@/app/api/auth/session/route";

const ISSUER = "https://idp.test";
const OTHER_ISSUER = "https://new-idp.test";
const APP = "https://rundfunk.test";
const CLIENT_ID = "rundfunkarr";
const CLIENT_SECRET = "test-only-oidc-client-secret-value";
const INTEGRATION_KEY = "test-only-integration-key-0123456789";
const PASSWORD = "test-only-long-password";

// ---------------------------------------------------------------------------
// Mock OpenID provider behind a stubbed fetch

interface Grant {
  challenge: string;
  nonce: string;
  redirectUri: string;
}
interface Overrides {
  claims?: Record<string, unknown>;
  userinfo?: Record<string, unknown>;
  key?: CryptoKey;
  endSession?: boolean;
  /** Enforce the method the client is registered with, as Authelia does. */
  registeredAuthMethod?: string;
  /** Serve the metadata of another provider. */
  issuer?: string;
  /** Runs while the callback waits for the token endpoint. */
  duringTokenRequest?: () => Promise<unknown>;
}
const idp = {
  key: undefined as unknown as CryptoKey,
  otherKey: undefined as unknown as CryptoKey,
  jwk: undefined as unknown as JWK,
  grants: new Map<string, Grant>(),
  overrides: {} as Overrides,
  tokenRequests: 0,
  authMethods: [] as string[],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function provider(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = input instanceof Request ? input : new Request(input, init);
  const url = new URL(req.url);
  const issuer = idp.overrides.issuer ?? ISSUER;
  if (url.origin !== issuer) throw new Error(`unexpected request to ${url.href}`);
  switch (url.pathname) {
    case "/.well-known/openid-configuration":
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        ...(idp.overrides.endSession === false ? {} : { end_session_endpoint: `${issuer}/logout` }),
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      });
    case "/jwks":
      return json({ keys: [{ ...idp.jwk, kid: "k1", alg: "RS256", use: "sig" }] });
    case "/token": {
      idp.tokenRequests++;
      await idp.overrides.duringTokenRequest?.();
      const body = new URLSearchParams(await req.text());
      const basic = req.headers.get("authorization")?.match(/^Basic (.+)$/)?.[1];
      const [id, secret] = basic
        ? Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent)
        : [body.get("client_id"), body.get("client_secret")];
      const method = basic ? "client_secret_basic" : "client_secret_post";
      idp.authMethods.push(method);
      if (
        id !== CLIENT_ID ||
        secret !== CLIENT_SECRET ||
        (idp.overrides.registeredAuthMethod ?? method) !== method
      )
        return json({ error: "invalid_client" }, 401);
      const grant = idp.grants.get(body.get("code") || "");
      idp.grants.delete(body.get("code") || "");
      const challenge = createHash("sha256")
        .update(body.get("code_verifier") || "")
        .digest("base64url");
      if (!grant || grant.challenge !== challenge || grant.redirectUri !== body.get("redirect_uri"))
        return json({ error: "invalid_grant" }, 400);
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: "user-1",
        preferred_username: "alice",
        nonce: grant.nonce,
        iat: now,
        exp: now + 300,
        groups: ["rundfunk-admins"],
        ...idp.overrides.claims,
      })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .sign(idp.overrides.key ?? idp.key);
      return json({ access_token: "test-access-token", token_type: "Bearer", id_token: idToken });
    }
    case "/userinfo":
      return json({ sub: "user-1", ...idp.overrides.userinfo });
  }
  return json({ error: "not_found" }, 404);
}

/** Simulates the provider's authorize endpoint: the user signs in and is sent back. */
function authorize(location: string, overrides: { state?: string; nonce?: string } = {}) {
  const url = new URL(location);
  expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
  const code = randomBytes(8).toString("hex");
  idp.grants.set(code, {
    challenge: url.searchParams.get("code_challenge")!,
    nonce: overrides.nonce ?? url.searchParams.get("nonce")!,
    redirectUri: url.searchParams.get("redirect_uri")!,
  });
  const callback = new URL(url.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", code);
  callback.searchParams.set("state", overrides.state ?? url.searchParams.get("state")!);
  return callback;
}

// ---------------------------------------------------------------------------
// Helpers

function request(url: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  if (options.method === "POST" && !headers.has("origin")) headers.set("origin", APP);
  if (options.method === "POST" && !headers.has("content-type"))
    headers.set("content-type", "application/json");
  return new NextRequest(new URL(url, APP), {
    ...options,
    signal: options.signal ?? undefined,
    headers,
  });
}
function cookieValue(response: Response, name: string) {
  const header = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  return header?.split(";")[0];
}
function setCookieHeader(response: Response, name: string) {
  return response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`)) || "";
}
function enableOidc(env: Record<string, string> = {}) {
  vi.stubEnv("OIDC_ISSUER", ISSUER);
  vi.stubEnv("OIDC_CLIENT_ID", CLIENT_ID);
  vi.stubEnv("OIDC_CLIENT_SECRET", CLIENT_SECRET);
  vi.stubEnv("AUTH_PUBLIC_URL", APP);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}
async function createConfig(data: { enabled?: boolean; apiKeyProtected?: boolean } = {}) {
  return db.prisma.authConfig.create({
    data: {
      id: 1,
      apiKey: INTEGRATION_KEY,
      revision: "initial",
      username: data.enabled ? "admin" : "",
      passwordHash: data.enabled ? await hashPassword(PASSWORD) : "",
      apiKeyProtected: true,
      ...data,
    },
  });
}
/** Runs the whole browser flow and returns the callback response. */
async function signInWithOidc(
  returnTo = "/shows?tab=all",
  overrides: { state?: string; nonce?: string } = {}
) {
  const start = await oidcLogin(
    request(`/api/auth/oidc/login?returnTo=${encodeURIComponent(returnTo)}`)
  );
  expect(start.status).toBe(302);
  const callback = authorize(start.headers.get("location")!, overrides);
  return oidcCallback(
    request(callback.href, {
      headers: { cookie: cookieValue(start, "rundfunkarr-oidc")! },
    })
  );
}
const isPassedThrough = (response: Response) => response.headers.get("x-middleware-next") === "1";

beforeAll(async () => {
  for (const migration of ["20261004160000_optional_authentication", "20261218120000_oidc_login"]) {
    const sql = await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8");
    for (const statement of sql.split(";").filter((value) => value.replace(/--.*$/gm, "").trim()))
      await db.prisma.$executeRawUnsafe(statement);
  }
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  idp.key = privateKey;
  idp.jwk = await exportJWK(publicKey);
  idp.otherKey = (await generateKeyPair("RS256")).privateKey;
});
beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.stubGlobal("fetch", provider);
  resetOidcDiscovery();
  idp.grants.clear();
  idp.overrides = {};
  idp.tokenRequests = 0;
  idp.authMethods = [];
  await db.prisma.authSession.deleteMany({});
  await db.prisma.authConfig.deleteMany({});
});
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.prisma.$disconnect();
  await rm(db.directory, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Configuration

describe("configuration", () => {
  it("is off without OIDC_ISSUER", () => {
    expect(getOidcSettings({})).toBeNull();
    expect(describeOidc({})).toEqual({ configured: false });
  });

  it("applies defaults and derives the redirect URL from AUTH_PUBLIC_URL", () => {
    const settings = getOidcSettings({
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: CLIENT_ID,
      AUTH_PUBLIC_URL: `${APP}/ignored-path`,
    })!;
    expect(settings.redirectUrl.href).toBe(`${APP}/api/auth/oidc/callback`);
    expect(settings.scopes).toBe("openid profile email groups");
    expect(settings.allowedGroups).toEqual([]);
    expect(settings.autoRedirect).toBe(true);
    expect(settings.disablePasswordLogin).toBe(false);
    expect(settings.clientSecret).toBe("");
    expect(settings.tokenAuthMethod).toBeUndefined();
  });

  it("accepts both addresses when they share an origin", () => {
    const settings = getOidcSettings({
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: CLIENT_ID,
      AUTH_PUBLIC_URL: `${APP}/`,
      OIDC_REDIRECT_URL: `${APP}/api/auth/oidc/callback`,
    })!;
    expect(settings.redirectUrl.origin).toBe(APP);
  });

  it("reads explicit values", () => {
    const settings = getOidcSettings({
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_REDIRECT_URL: "https://other.test/api/auth/oidc/callback",
      OIDC_SCOPES: "profile groups",
      OIDC_ALLOWED_GROUPS: " admins, media ,,",
      OIDC_AUTO_REDIRECT: "false",
      OIDC_DISABLE_PASSWORD_LOGIN: "true",
      OIDC_TOKEN_AUTH_METHOD: "client_secret_basic",
    })!;
    expect(settings.redirectUrl.href).toBe("https://other.test/api/auth/oidc/callback");
    expect(settings.scopes).toBe("openid profile groups");
    expect(settings.allowedGroups).toEqual(["admins", "media"]);
    expect(settings.autoRedirect).toBe(false);
    expect(settings.disablePasswordLogin).toBe(true);
    expect(settings.tokenAuthMethod).toBe("client_secret_basic");
  });

  it.each([
    [{ OIDC_ISSUER: ISSUER, AUTH_PUBLIC_URL: APP }, "OIDC_CLIENT_ID"],
    [{ OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID }, "OIDC_REDIRECT_URL"],
    [{ OIDC_ISSUER: "not a url", OIDC_CLIENT_ID: CLIENT_ID, AUTH_PUBLIC_URL: APP }, "OIDC_ISSUER"],
    [
      { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID, OIDC_REDIRECT_URL: `${APP}/elsewhere` },
      "/api/auth/oidc/callback",
    ],
    [
      // Settings and logout would answer 403 on the redirect URL's origin.
      {
        OIDC_ISSUER: ISSUER,
        OIDC_CLIENT_ID: CLIENT_ID,
        AUTH_PUBLIC_URL: APP,
        OIDC_REDIRECT_URL: "https://other.test/api/auth/oidc/callback",
      },
      "AUTH_PUBLIC_URL",
    ],
    [
      {
        OIDC_ISSUER: ISSUER,
        OIDC_CLIENT_ID: CLIENT_ID,
        AUTH_PUBLIC_URL: APP,
        OIDC_AUTO_REDIRECT: "maybe",
      },
      "Wahrheitswert",
    ],
    [
      {
        OIDC_ISSUER: ISSUER,
        OIDC_CLIENT_ID: CLIENT_ID,
        AUTH_PUBLIC_URL: APP,
        OIDC_TOKEN_AUTH_METHOD: "private_key_jwt",
      },
      "OIDC_TOKEN_AUTH_METHOD",
    ],
  ])("rejects incomplete configuration %#", (env, message) => {
    expect(() => getOidcSettings(env)).toThrow(message);
    expect(describeOidc(env)).toMatchObject({
      configured: true,
      error: expect.stringContaining(message),
    });
  });

  it("registers the client secret for log redaction and never describes it", () => {
    const env = {
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_CLIENT_SECRET: CLIENT_SECRET,
      AUTH_PUBLIC_URL: APP,
    };
    getOidcSettings(env);
    expect(redactLog(`token request with ${CLIENT_SECRET}`)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(describeOidc(env))).not.toContain(CLIENT_SECRET);
  });
});

describe("group checks", () => {
  it("reads array and string group claims", () => {
    expect(readGroups({ groups: ["a", 1, "b"] })).toEqual(["a", "b"]);
    expect(readGroups({ groups: "a" })).toEqual(["a"]);
    expect(readGroups({})).toBeUndefined();
  });

  it("allows everyone without OIDC_ALLOWED_GROUPS and requires an exact match otherwise", () => {
    expect(hasAllowedGroup(undefined, [])).toBe(true);
    expect(hasAllowedGroup(["x"], ["admins"])).toBe(false);
    expect(hasAllowedGroup(undefined, ["admins"])).toBe(false);
    expect(hasAllowedGroup(["Admins"], ["admins"])).toBe(false);
    expect(hasAllowedGroup(["x", "admins"], ["media", "admins"])).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Redirect logic

describe("redirects", () => {
  it("sends unauthenticated UI requests straight to the provider with PKCE, state and nonce", async () => {
    enableOidc();
    const response = await proxy(request("/shows?tab=all"));
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${ISSUER}/authorize`);
    expect(Object.fromEntries(location.searchParams)).toMatchObject({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: `${APP}/api/auth/oidc/callback`,
      scope: "openid profile email groups",
      code_challenge_method: "S256",
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      state: expect.any(String),
      nonce: expect.any(String),
    });
    expect(location.searchParams.has("client_secret")).toBe(false);
    const cookie = setCookieHeader(response, "rundfunkarr-oidc");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=lax");
    expect(cookie).toContain("Path=/api/auth/oidc/callback");
    expect(cookie).toContain("Secure");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it.each([
    ["AUTH_PUBLIC_URL", {}],
    [
      "OIDC_REDIRECT_URL",
      { AUTH_PUBLIC_URL: "", OIDC_REDIRECT_URL: `${APP}/api/auth/oidc/callback` },
    ],
  ])("starts the login on the host of %s when another address was opened", async (_name, env) => {
    // The transaction cookie is bound to the host, and the provider returns to
    // the redirect URL: a cookie set for the LAN address would be missing there.
    enableOidc(env);
    const first = await proxy(request("http://192.168.1.5:6767/shows?tab=all"));
    expect(first.status).toBe(302);
    expect(first.headers.getSetCookie()).toEqual([]);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const canonical = new URL(first.headers.get("location")!);
    expect(canonical.origin + canonical.pathname).toBe(`${APP}/api/auth/oidc/login`);

    const start = await oidcLogin(request(canonical.href));
    const callback = authorize(start.headers.get("location")!);
    const response = await oidcCallback(
      request(callback.href, { headers: { cookie: cookieValue(start, "rundfunkarr-oidc")! } })
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('content="0;url=/shows?tab=all"');
  });

  it("does not loop behind a reverse proxy that rewrites the Host header", async () => {
    enableOidc();
    const headers = { host: "rundfunkarr:6767" };
    let response = await proxy(request("/shows", { headers }));
    let hops = 0;
    while (new URL(response.headers.get("location")!).origin === APP && hops++ < 5)
      response = await oidcLogin(request(response.headers.get("location")!, { headers }));
    expect(new URL(response.headers.get("location")!).origin).toBe(ISSUER);
    expect(cookieValue(response, "rundfunkarr-oidc")).toBeDefined();
    expect(hops).toBe(2);
  });

  it("leaves the wrong host even when Next.js makes the first redirect relative", async () => {
    enableOidc();
    const lan = "http://192.168.1.5:6767";
    const first = new URL((await proxy(request(`${lan}/shows`))).headers.get("location")!);
    const second = await oidcLogin(request(lan + first.pathname + first.search));
    expect(new URL(second.headers.get("location")!).origin).toBe(APP);
    expect(second.headers.getSetCookie()).toEqual([]);
  });

  it("never sends another address to an unsafe return address", async () => {
    enableOidc();
    const response = await oidcLogin(
      request("http://192.168.1.5:6767/api/auth/oidc/login?returnTo=https%3A%2F%2Fevil.test%2F")
    );
    const location = new URL(response.headers.get("location")!);
    expect(location.origin).toBe(APP);
    expect(location.searchParams.get("returnTo")).toBe("/");
  });

  it("uses the login page when automatic redirects are off or for prefetches", async () => {
    enableOidc({ OIDC_AUTO_REDIRECT: "false" });
    const manual = await proxy(request("/shows"));
    expect(manual.headers.get("location")).toBe(`${APP}/login?returnTo=%2Fshows`);

    enableOidc();
    const prefetch = await proxy(request("/shows", { headers: { "next-router-prefetch": "1" } }));
    expect(prefetch.headers.get("location")).toBe(`${APP}/login?returnTo=%2Fshows`);
    expect(prefetch.headers.getSetCookie()).toEqual([]);
  });

  it("starts a login for page loads in a browser", async () => {
    enableOidc();
    const page = await proxy(
      request("/shows", { headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } })
    );
    expect(new URL(page.headers.get("location")!).origin).toBe(ISSUER);
    expect(setCookieHeader(page, "rundfunkarr-oidc")).toBeDefined();
  });

  it.each([
    ["an image", { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }],
    ["a script fetch", { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" }],
    ["an iframe", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }],
    ["a React Server Component request", { rsc: "1" }],
  ])("does not replace a pending login for %s", async (_name, headers) => {
    // A pending login at the provider must survive background requests, or its
    // callback fails with a state mismatch or returns to the wrong address.
    enableOidc();
    const response = await proxy(request("/some-image.svg", { headers }));
    expect(response.headers.get("location")).toBe(`${APP}/login?returnTo=%2Fsome-image.svg`);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("serves the public logo without authentication", () => {
    const matcher = new RegExp(`^${proxyConfig.matcher[0]}$`);
    for (const path of ["/logo.svg", "/logo.png", "/icon.svg", "/_next/static/x.js"])
      expect(matcher.test(path), path).toBe(false);
    for (const path of ["/", "/shows", "/settings", "/api/download"])
      expect(matcher.test(path), path).toBe(true);
  });

  it("keeps the login page, the OIDC routes and the health check public", async () => {
    enableOidc();
    for (const path of ["/login", "/api/health", "/api/auth/oidc/login", "/api/auth/oidc/callback"])
      expect(isPassedThrough(await proxy(request(path)))).toBe(true);
  });

  it("answers management API requests with 401 instead of a redirect", async () => {
    enableOidc();
    const response = await proxy(request("/api/settings"));
    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
  });

  it("reports an unreachable provider instead of looping", async () => {
    enableOidc();
    vi.stubGlobal("fetch", async () => {
      throw new Error("connect ECONNREFUSED");
    });
    const response = await proxy(request("/"));
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain('href="/login"');
  });
});

// ---------------------------------------------------------------------------
// Callback

describe("callback", () => {
  it("creates a server-side session and returns to the requested page", async () => {
    enableOidc();
    const response = await signInWithOidc("/shows?tab=all");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    // A same-site hop so the SameSite=Strict session cookie is sent with the next page.
    expect(await response.text()).toContain('content="0;url=/shows?tab=all"');
    const session = setCookieHeader(response, SESSION_COOKIE);
    expect(session).toContain("HttpOnly");
    expect(session).toContain("SameSite=strict");
    // The login transaction is single use.
    expect(setCookieHeader(response, "rundfunkarr-oidc")).toMatch(/Max-Age=0/);

    const token = cookieValue(response, SESSION_COOKIE)!;
    const stored = await db.prisma.authSession.findUniqueOrThrow({
      where: { tokenHash: tokenHash(token.split("=")[1]) },
    });
    expect(stored.method).toBe("oidc");
    expect(stored.idToken).toMatch(/^ey/);

    const next = await proxy(request("/shows", { headers: { cookie: token } }));
    expect(isPassedThrough(next)).toBe(true);
    const status = await sessionStatus(
      request("/api/auth/session", { headers: { cookie: token } })
    );
    expect(await status.json()).toEqual({ enabled: true, authenticated: true });
  });

  it.each(["https://evil.test/", "//evil.test", "/api/settings", "/login"])(
    "never returns to an unsafe address: %s",
    async (returnTo) => {
      enableOidc();
      const response = await signInWithOidc(returnTo);
      expect(await response.text()).toContain('content="0;url=/"');
    }
  );

  it("rejects a callback without the login transaction cookie", async () => {
    enableOidc();
    const start = await oidcLogin(request("/api/auth/oidc/login"));
    const callback = authorize(start.headers.get("location")!);
    const response = await oidcCallback(request(callback.href));
    expect(response.status).toBe(400);
    expect(idp.tokenRequests).toBe(0);
    expect(await db.prisma.authSession.count()).toBe(0);
  });

  it("rejects a tampered login transaction cookie", async () => {
    enableOidc();
    const start = await oidcLogin(request("/api/auth/oidc/login"));
    const callback = authorize(start.headers.get("location")!);
    const [payload, signature] = cookieValue(start, "rundfunkarr-oidc")!.split("=")[1].split(".");
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    const forged = Buffer.from(JSON.stringify({ ...data, returnTo: "/rulesets" })).toString(
      "base64url"
    );
    const response = await oidcCallback(
      request(callback.href, { headers: { cookie: `rundfunkarr-oidc=${forged}.${signature}` } })
    );
    expect(response.status).toBe(400);
    expect(await db.prisma.authSession.count()).toBe(0);
  });

  it("does not accept a login transaction signed with the integration key", async () => {
    await createConfig();
    enableOidc();
    const start = await oidcLogin(request("/api/auth/oidc/login"));
    const callback = authorize(start.headers.get("location")!);
    const [payload] = cookieValue(start, "rundfunkarr-oidc")!.split("=")[1].split(".");
    const signature = createHmac("sha256", INTEGRATION_KEY)
      .update(`oidc-transaction\n${payload}`)
      .digest("hex");
    const response = await oidcCallback(
      request(callback.href, { headers: { cookie: `rundfunkarr-oidc=${payload}.${signature}` } })
    );
    expect(response.status).toBe(400);
    expect(idp.tokenRequests).toBe(0);
  });

  it.each([
    ["before the callback", false],
    ["while the callback waits for the provider", true],
  ])("discards a login when the security settings are saved %s", async (_name, during) => {
    enableOidc();
    const save = () =>
      db.prisma.authConfig.update({ where: { id: 1 }, data: { revision: "saved-meanwhile" } });
    if (during) idp.overrides.duringTokenRequest = save;
    const start = await oidcLogin(request("/api/auth/oidc/login?returnTo=%2Fshows"));
    const callback = authorize(start.headers.get("location")!);
    if (!during) await save();
    const response = await oidcCallback(
      request(callback.href, { headers: { cookie: cookieValue(start, "rundfunkarr-oidc")! } })
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Anmeldung abgelaufen");
    expect(cookieValue(response, SESSION_COOKIE)).toBeUndefined();
    expect(await db.prisma.authSession.count()).toBe(0);
  });

  it("authenticates with client_secret_post by default when the provider offers it", async () => {
    enableOidc();
    expect((await signInWithOidc()).status).toBe(200);
    expect(idp.authMethods).toEqual(["client_secret_post"]);
  });

  it("uses OIDC_TOKEN_AUTH_METHOD when the client is registered for one method only", async () => {
    enableOidc();
    idp.overrides.registeredAuthMethod = "client_secret_basic";
    expect((await signInWithOidc()).status).toBe(400);

    // Takes effect without waiting for the cached provider metadata to expire.
    vi.stubEnv("OIDC_TOKEN_AUTH_METHOD", "client_secret_basic");
    expect((await signInWithOidc()).status).toBe(200);
    expect(idp.authMethods).toEqual(["client_secret_post", "client_secret_basic"]);
  });

  it.each<[string, () => void, { state?: string; nonce?: string }]>([
    ["a mismatched state", () => {}, { state: "attacker-state" }],
    ["a mismatched nonce", () => {}, { nonce: "attacker-nonce" }],
    ["a foreign signature", () => (idp.overrides.key = idp.otherKey), {}],
    ["a wrong audience", () => (idp.overrides.claims = { aud: "other-client" }), {}],
    ["a wrong issuer", () => (idp.overrides.claims = { iss: "https://evil.test" }), {}],
    ["an expired ID token", () => (idp.overrides.claims = { iat: 1_000_000, exp: 1_000_300 }), {}],
  ])("rejects %s without creating a session", async (_name, arrange, overrides) => {
    enableOidc();
    arrange();
    const response = await signInWithOidc("/", overrides);
    expect(response.status).toBe(400);
    expect(response.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(
      false
    );
    expect(await db.prisma.authSession.count()).toBe(0);
  });

  it("logs the specific reason of a rejected response, but no token", async () => {
    enableOidc();
    idp.overrides.key = idp.otherKey;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await signInWithOidc("/")).status).toBe(400);
      const logged = warn.mock.calls.flat().join("\n");
      expect(logged).toContain("OIDC login failed");
      expect(logged).toContain("JWT signature verification failed");
      expect(logged).not.toMatch(/eyJ/);
    } finally {
      warn.mockRestore();
    }
  });

  it("shows provider errors without a redirect", async () => {
    enableOidc();
    const start = await oidcLogin(request("/api/auth/oidc/login"));
    const response = await oidcCallback(
      request("/api/auth/oidc/callback?error=access_denied&state=x", {
        headers: { cookie: cookieValue(start, "rundfunkarr-oidc")! },
      })
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
  });

  it("is not available without OIDC", async () => {
    expect((await oidcLogin(request("/api/auth/oidc/login"))).status).toBe(404);
    expect((await oidcCallback(request("/api/auth/oidc/callback?code=x"))).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Authorization by group

describe("allowed groups", () => {
  it("grants access to members of an allowed group", async () => {
    enableOidc({ OIDC_ALLOWED_GROUPS: "media,rundfunk-admins" });
    expect((await signInWithOidc()).status).toBe(200);
  });

  it("answers other accounts with a 403 page, no session and no redirect loop", async () => {
    enableOidc({ OIDC_ALLOWED_GROUPS: "media" });
    idp.overrides.claims = { groups: ["family"], preferred_username: "<bob>" };
    const response = await signInWithOidc();
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
    const html = await response.text();
    expect(html).not.toContain("http-equiv");
    expect(html).toContain("&lt;bob&gt;");
    // Offers a provider logout to switch accounts.
    expect(html).toContain(`${ISSUER}/logout?`);
    expect(await db.prisma.authSession.count()).toBe(0);
  });

  it("falls back to userinfo when the ID token has no groups claim", async () => {
    enableOidc({ OIDC_ALLOWED_GROUPS: "media" });
    idp.overrides.claims = { groups: undefined };
    idp.overrides.userinfo = { groups: ["media"] };
    expect((await signInWithOidc()).status).toBe(200);

    idp.overrides.userinfo = {};
    expect((await signInWithOidc()).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Logout

describe("logout", () => {
  it("ends the local session and uses the provider's end_session_endpoint", async () => {
    enableOidc();
    const token = cookieValue(await signInWithOidc(), SESSION_COOKIE)!;
    const stored = await db.prisma.authSession.findFirstOrThrow();
    const response = await logout(
      request("/api/auth/logout", { method: "POST", headers: { cookie: token } })
    );
    expect(response.status).toBe(200);
    const target = new URL((await response.json()).redirectTo);
    expect(target.origin + target.pathname).toBe(`${ISSUER}/logout`);
    expect(target.searchParams.get("id_token_hint")).toBe(stored.idToken);
    expect(target.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(target.searchParams.get("post_logout_redirect_uri")).toBe(`${APP}/login`);
    expect(await db.prisma.authSession.count()).toBe(0);
    expect(setCookieHeader(response, SESSION_COOKIE)).toContain("Expires=Thu, 01 Jan 1970");
  });

  it.each<[string, () => void]>([
    ["provider", () => (idp.overrides.issuer = OTHER_ISSUER)],
    ["client", () => vi.stubEnv("OIDC_CLIENT_ID", "other-client")],
  ])("keeps the ID token private after the %s was replaced", async (name, replace) => {
    enableOidc();
    const token = cookieValue(await signInWithOidc(), SESSION_COOKIE)!;
    replace();
    if (name === "provider") vi.stubEnv("OIDC_ISSUER", OTHER_ISSUER);
    const response = await logout(
      request("/api/auth/logout", { method: "POST", headers: { cookie: token } })
    );
    const target = new URL((await response.json()).redirectTo);
    expect(target.pathname).toBe("/logout");
    expect(target.searchParams.has("id_token_hint")).toBe(false);
    expect(await db.prisma.authSession.count()).toBe(0);
  });

  it("falls back to the login page without an end_session_endpoint", async () => {
    enableOidc();
    idp.overrides.endSession = false;
    const token = cookieValue(await signInWithOidc(), SESSION_COOKIE)!;
    const response = await logout(
      request("/api/auth/logout", { method: "POST", headers: { cookie: token } })
    );
    expect((await response.json()).redirectTo).toBe("/login");
    expect(await db.prisma.authSession.count()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Password fallback

describe("password login next to OIDC", () => {
  async function passwordSession() {
    const response = await passwordLogin(
      request("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username: "admin", password: PASSWORD }),
      })
    );
    return { response, cookie: cookieValue(response, SESSION_COOKIE) };
  }

  it("keeps working unless OIDC_DISABLE_PASSWORD_LOGIN is set", async () => {
    await createConfig({ enabled: true });
    enableOidc();
    const { response, cookie } = await passwordSession();
    expect(response.status).toBe(200);
    expect(isPassedThrough(await proxy(request("/", { headers: { cookie: cookie! } })))).toBe(true);

    vi.stubEnv("OIDC_DISABLE_PASSWORD_LOGIN", "true");
    // Existing password sessions end, new password logins are refused.
    expect((await proxy(request("/", { headers: { cookie: cookie! } }))).status).toBe(302);
    await db.prisma.authConfig.update({ where: { id: 1 }, data: { loginBlockedUntil: null } });
    expect((await passwordSession()).response.status).toBe(403);
  });

  it("stays available as a fallback when other OIDC settings are broken", async () => {
    await createConfig({ enabled: true });
    enableOidc();
    vi.stubEnv("OIDC_CLIENT_ID", "");
    expect((await passwordSession()).response.status).toBe(200);
    // The UI stays locked and points to the login page instead of the provider.
    expect((await proxy(request("/"))).headers.get("location")).toBe(`${APP}/login?returnTo=%2F`);

    vi.stubEnv("OIDC_DISABLE_PASSWORD_LOGIN", "maybe");
    await db.prisma.authConfig.update({ where: { id: 1 }, data: { loginBlockedUntil: null } });
    expect((await passwordSession()).response.status).toBe(403);
  });

  it("keeps working without OIDC", async () => {
    await createConfig({ enabled: true });
    expect((await passwordSession()).response.status).toBe(200);
  });

  it("shows the OIDC state read-only in the security settings", async () => {
    enableOidc({ OIDC_ALLOWED_GROUPS: "media,rundfunk-admins" });
    const token = cookieValue(await signInWithOidc(), SESSION_COOKIE)!;
    const response = await getSettings(
      request("/api/auth/settings", { headers: { cookie: token } })
    );
    const body = await response.json();
    expect(body).toMatchObject({
      required: true,
      enabled: false,
      oidc: {
        configured: true,
        issuer: `${ISSUER}/`,
        allowedGroups: ["media", "rundfunk-admins"],
        autoRedirect: true,
      },
    });
    expect(body.passwordLoginDisabled).toBe(false);
    expect(JSON.stringify(body)).not.toContain(CLIENT_SECRET);
  });

  it("does not extend an OIDC session when the settings are saved", async () => {
    enableOidc();
    const token = cookieValue(await signInWithOidc(), SESSION_COOKIE)!;
    const expiresAt = new Date(Date.now() + 60_000);
    await db.prisma.authSession.updateMany({ data: { expiresAt } });
    const response = await saveSettings(
      request("/api/auth/settings", {
        method: "POST",
        headers: { cookie: token },
        body: JSON.stringify({ enabled: false, username: "" }),
      })
    );
    expect(response.status).toBe(200);
    const session = await db.prisma.authSession.findFirstOrThrow();
    expect(session.method).toBe("oidc");
    expect(session.expiresAt).toEqual(expiresAt);
    expect(setCookieHeader(response, SESSION_COOKIE)).toContain(
      `Expires=${expiresAt.toUTCString()}`
    );
  });

  it("reports a disabled password login even with a broken OIDC configuration", async () => {
    enableOidc({ OIDC_DISABLE_PASSWORD_LOGIN: "true" });
    const token = cookieValue(await signInWithOidc(), SESSION_COOKIE)!;
    vi.stubEnv("OIDC_CLIENT_ID", "");
    const response = await getSettings(
      request("/api/auth/settings", { headers: { cookie: token } })
    );
    expect(await response.json()).toMatchObject({
      passwordLoginDisabled: true,
      oidc: { configured: true, error: expect.stringContaining("OIDC_CLIENT_ID") },
    });
  });
});

// ---------------------------------------------------------------------------
// Machine access stays on the integration key

describe("integration key routes", () => {
  const machineRoutes = [
    "/api?mode=version",
    "/api/download?mode=queue",
    "/api/newznab?t=caps",
    "/api/newznab/api?t=caps",
    "/api/newznab/fake_nzb_download?source=x",
  ];

  it.each(machineRoutes)("accepts the integration key without OIDC: %s", async (path) => {
    await createConfig();
    enableOidc();
    const viaQuery = await proxy(request(`${path}&apikey=${INTEGRATION_KEY}`));
    expect(isPassedThrough(viaQuery)).toBe(true);
    const viaHeader = await proxy(request(path, { headers: { "X-Api-Key": INTEGRATION_KEY } }));
    expect(isPassedThrough(viaHeader)).toBe(true);
    expect(idp.tokenRequests).toBe(0);
  });

  it.each(machineRoutes)("answers 401 without a redirect to the provider: %s", async (path) => {
    await createConfig();
    enableOidc();
    for (const response of [
      await proxy(request(path)),
      await proxy(request(`${path}&apikey=wrong-key`)),
    ]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  });

  it("does not accept the integration key for UI pages or management APIs", async () => {
    await createConfig();
    enableOidc();
    expect((await proxy(request(`/settings?apikey=${INTEGRATION_KEY}`))).status).toBe(302);
    expect((await proxy(request(`/api/settings?apikey=${INTEGRATION_KEY}`))).status).toBe(401);
  });

  it("rotates a key that was readable before login was required", async () => {
    await createConfig({ apiKeyProtected: false });
    enableOidc();
    expect((await proxy(request(`/api?mode=version&apikey=${INTEGRATION_KEY}`))).status).toBe(401);
    const config = await db.prisma.authConfig.findUniqueOrThrow({ where: { id: 1 } });
    expect(config.apiKey).not.toBe(INTEGRATION_KEY);
    expect(config.apiKeyProtected).toBe(true);
    expect(isPassedThrough(await proxy(request(`/api?mode=version&apikey=${config.apiKey}`)))).toBe(
      true
    );
  });

  it("leaves everything public without any login configured", async () => {
    await createConfig({ apiKeyProtected: false });
    for (const path of ["/", "/api?mode=version", "/api/newznab?t=caps"])
      expect(isPassedThrough(await proxy(request(path)))).toBe(true);
    expect((await db.prisma.authConfig.findUniqueOrThrow({ where: { id: 1 } })).apiKey).toBe(
      INTEGRATION_KEY
    );
  });
});
