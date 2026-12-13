import { redirect } from "next/navigation";
import { pageState } from "@/server/pages";
import { Wizard } from "./wizard";

export const dynamic = "force-dynamic";

export default async function SetupPage() {
  const state = await pageState();
  if (state.adminConfigured && !state.authenticated) redirect("/login");
  return (
    <main className="narrow">
      <div className="brand" style={{ marginBottom: 24 }}>
        <div className="logo">G</div>
        <h1>Configuração do Grample Command</h1>
      </div>
      <Wizard adminConfigured={state.adminConfigured} />
    </main>
  );
}
