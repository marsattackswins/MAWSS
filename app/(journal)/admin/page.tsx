import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { isOperatorPageAuthorized } from "@/lib/server/auth/page-guard";
import AdminDashboard from "./AdminDashboard";

export const metadata: Metadata = {
  title: "Operations Console",
};

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const headersList = await headers();
  const cookieHeader = headersList.get("cookie");

  let authorized: boolean;
  try {
    authorized = isOperatorPageAuthorized(cookieHeader, headersList.get("host"));
  } catch {
    // Configuration load failure: fail closed, do not render admin content
    // Return generic error page without sensitive information
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="max-w-md text-center">
          <div className="mb-4 text-lg text-loss">Service Unavailable</div>
          <div className="text-sm text-muted-foreground">
            The admin dashboard is temporarily unavailable. Please contact support if this persists.
          </div>
        </div>
      </div>
    );
  }

  // Keep the destination: signing in must land on the console, not the chart.
  if (!authorized) redirect("/login?next=%2Fadmin");
  return <AdminDashboard />;
}
