import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { isOperatorPageAuthorized } from "@/lib/server/auth/page-guard";

export const dynamic = "force-dynamic";

export default async function Page() {
  const headersList = await headers();
  const cookieHeader = headersList.get("cookie");

  let authorized: boolean;
  try {
    authorized = isOperatorPageAuthorized(cookieHeader, headersList.get("host"));
  } catch {
    // Configuration load failure: fail closed, do not redirect anywhere.
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--app-bg)]">
        <div className="max-w-md text-center">
          <div className="mb-4 text-lg text-[var(--app-down)]">Service Unavailable</div>
          <div className="text-sm text-[var(--app-muted)]">
            The status page is temporarily unavailable. Please contact support if this persists.
          </div>
        </div>
      </div>
    );
  }

  if (!authorized) redirect("/login?next=%2Fstatus");
  redirect("/admin");
}
