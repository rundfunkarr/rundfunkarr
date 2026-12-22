import { NextRequest } from "next/server";
import { startOidcLogin } from "@/lib/oidc";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  return startOidcLogin(request, request.nextUrl.searchParams.get("returnTo"));
}
