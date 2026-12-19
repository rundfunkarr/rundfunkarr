import { redirect } from "next/navigation";
import { getAuthConfig, isPasswordLoginAllowed, safeReturnTo } from "@/lib/auth";
import { describeOidc, OIDC_LOGIN_PATH } from "@/lib/oidc-config";
import { LoginForm } from "@/components/auth/login-form";
export const dynamic = "force-dynamic";
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ returnTo?: string }>;
}) {
  const config = await getAuthConfig();
  const oidc = describeOidc();
  if (!config?.enabled && !oidc.configured) redirect("/");
  const returnTo = safeReturnTo((await searchParams).returnTo);
  // No automatic redirect here: this page is where the provider sends users after
  // logout, and it offers the password form as a fallback when the provider is down.
  return (
    <LoginForm
      returnTo={returnTo}
      passwordLogin={isPasswordLoginAllowed(config)}
      oidcLogin={
        oidc.configured
          ? {
              href: `${OIDC_LOGIN_PATH}?returnTo=${encodeURIComponent(returnTo)}`,
              error: "error" in oidc ? oidc.error : undefined,
            }
          : undefined
      }
    />
  );
}
