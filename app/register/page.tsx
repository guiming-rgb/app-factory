import { redirect } from "next/navigation";

export default function RegisterPage({ searchParams }: { searchParams: { next?: string } }) {
  const query = searchParams.next?.startsWith("/")
    ? `?next=${encodeURIComponent(searchParams.next)}`
    : "";
  redirect(`/signup${query}`);
}
