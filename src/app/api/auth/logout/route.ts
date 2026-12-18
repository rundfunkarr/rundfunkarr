import { NextRequest, NextResponse } from "next/server";
import {
  AuthError,
  authResponse,
  isSameOrigin,
  clearSessionCookie,
  SESSION_COOKIE,
  tokenHash,
} from "@/lib/auth";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { getOidcLogoutUrl } from "@/lib/oidc";

const log = createLogger("Auth");

export async function POST(request: NextRequest) {
  try {
    if (!isSameOrigin(request, true))
      throw new AuthError("Anfrage von einer fremden Seite abgelehnt.", 403);
    const token = request.cookies.get(SESSION_COOKIE)?.value;
    const session = token
      ? await prisma.authSession.findUnique({ where: { tokenHash: tokenHash(token) } })
      : null;
    if (token) await prisma.authSession.deleteMany({ where: { tokenHash: tokenHash(token) } });
    let redirectTo: string | null = null;
    if (session?.method === "oidc") {
      // The local session is gone either way; the provider logout is best effort.
      redirectTo = await getOidcLogoutUrl(session.idToken).catch((error) => {
        log.warn(`OIDC logout URL unavailable: ${error instanceof Error ? error.message : error}`);
        return null;
      });
    }
    const response = NextResponse.json(
      { success: true, redirectTo: redirectTo ?? "/login" },
      { headers: { "Cache-Control": "no-store" } }
    );
    clearSessionCookie(response, request);
    return response;
  } catch (error) {
    return authResponse(error);
  }
}
