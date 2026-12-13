import { redirect } from "next/navigation";
import { pageState } from "@/server/pages";
import { LoginForm } from "./form";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const state = await pageState();
  if (!state.adminConfigured) redirect("/setup");
  if (state.authenticated) redirect("/");
  return (
    <main className="narrow">
      <div className="brand" style={{ marginBottom: 24 }}>
        <div className="logo">G</div>
        <h1>Grample Command</h1>
      </div>
      <LoginForm />
    </main>
  );
}
