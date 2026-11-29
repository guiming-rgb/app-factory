import { redirect } from "next/navigation";

import { safeRedirectPath } from "@/lib/auth/safe-redirect";

export default function RegisterPage({ searchParams }: { searchParams: { next?: string } }) {
  const safeNext = safeRedirectPath(searchParams.next, "");
  const query = safeNext ? `?next=${encodeURIComponent(safeNext)}` : "";
  redirect(`/signup${query}`);
}
