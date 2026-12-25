import { createFileRoute } from "@tanstack/react-router";
import { PasskeysCard } from "../../components/PasskeysCard.tsx";
import { TwoFactorCard } from "../../components/TwoFactorCard.tsx";
import { tabTitel } from "../../lib/tab-titel.ts";

/** „Mein Zugang“ für „vertrieb“ (#607), dem die Einstellungen verschlossen sind: Passkeys und Authenticator */
export const Route = createFileRoute("/_app/zugang")({
  head: () => ({ meta: [{ title: tabTitel("Mein Zugang") }] }),
  component: ZugangPage,
});

function ZugangPage() {
  const { oidc } = Route.useRouteContext();
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Mein Zugang</h1>
        </div>
      </div>
      {oidc.only ? (
        <p className="small muted" style={{ margin: 0 }}>
          Die Anmeldung samt zweitem Faktor verwaltet dein Anmeldedienst.
        </p>
      ) : (
        <>
          <PasskeysCard />
          <TwoFactorCard />
        </>
      )}
    </>
  );
}
