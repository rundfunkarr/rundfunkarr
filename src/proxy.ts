import { NextRequest, NextResponse } from "next/server";
import { AuthError, authorizeRequest, authResponse, requestOrigin } from "@/lib/auth";
import { getOidcSettings, OIDC_CALLBACK_PATH, OIDC_LOGIN_PATH } from "@/lib/oidc-config";
import { isPageNavigation, startOidcLogin } from "@/lib/oidc";

const PUBLIC_PATHS = new Set([
  "/login",
  "/api/health",
  "/api/auth/session",
  "/api/auth/login",
  "/api/auth/logout",
  OIDC_LOGIN_PATH,
  OIDC_CALLBACK_PATH,
]);

function autoRedirectToProvider() {
  try {
    return !!getOidcSettings()?.autoRedirect;
  } catch {
    // An incomplete OIDC configuration is reported on the login page.
    return false;
  }
}

export async function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  if (PUBLIC_PATHS.has(path)) return NextResponse.next();
  try {
    await authorizeRequest(request);
    const response = NextResponse.next();
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    if (error instanceof AuthError && error.status === 401 && !path.startsWith("/api")) {
      // Machine routes (Newznab, SABnzbd, NZB downloads) live under /api and never
      // reach this branch: they keep answering 401 instead of redirecting.
      // Only page loads start a login at the provider; images, fetches and
      // prefetches get the login page redirect, which keeps no state.
      const returnTo = path + request.nextUrl.search;
      if (autoRedirectToProvider() && isPageNavigation(request))
        return startOidcLogin(request, returnTo);
      const url = new URL("/login", requestOrigin(request));
      url.searchParams.set("returnTo", returnTo);
      const response = NextResponse.redirect(url);
      response.headers.set("Cache-Control", "no-store");
      return response;
    }
    return authResponse(error);
  }
}
export const config = {
  matcher: ["/((?!_next/static/|_next/image|favicon.ico|icon.svg|icon.png|logo.svg|logo.png).*)"],
};
