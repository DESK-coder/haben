import { useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { formatDateTime } from "../lib/format.ts";
import { copyText } from "../lib/zwischenablage.ts";
import { ROLLEN_LABEL } from "../lib/rollen.ts";
import { createPasswordLinkFn, revokePasswordLinkFn, type getZugaenge } from "../server/functions/zugang.ts";
import { Field } from "./Field.tsx";
import { type ActionMenuItem, MoreActionsMenu } from "./MoreActionsMenu.tsx";
import { Status, Trait } from "./Status.tsx";

type Account = Extract<Awaited<ReturnType<typeof getZugaenge>>, { mode: "lokal" }>["accounts"][number];
export type Aktion = (userId: string, action: "sperren" | "entsperren" | "entfernen" | "passwortErlauben", success: string, danach?: () => void) => void;
type Run = (work: () => Promise<unknown>, success?: string) => Promise<boolean>;

/**
 * Fokus auf `ziel`, sobald `busy` vorbei ist und neu gezeichnet: Der Knopf, der ihn hatte, fehlt danach oder war gesperrt,
 * und das Ziel gibt es manchmal erst danach (Feld mit dem neuen Link)
 */
function useFokusDanach(busy: boolean) {
  const [ziel, setZiel] = useState<RefObject<HTMLElement | null> | null>(null);
  useEffect(() => {
    if (!ziel || busy) return;
    setZiel(null);
    ziel.current?.focus();
  }, [ziel, busy]);
  return setZiel;
}

/**
 * Ein Zugang mit Rolle, Merkmalen und letzter Anmeldung; bei der Steuerberatung mit dem Menü `⋯` (Link für ein neues
 * Passwort, #2300, Passwort zulassen, Sperren, Entfernen) und darunter einem offenen Link
 */
export function ZugangZeile({
  account,
  link,
  gueltigStunden,
  busy,
  run,
  act,
  onRemove,
}: {
  account: Account;
  /** Offener Link für ein neues Passwort, sofern es einen gibt */
  link: { expiresAt: Date } | undefined;
  gueltigStunden: number;
  busy: boolean;
  run: Run;
  act: Aktion;
  onRemove: () => void;
}) {
  const router = useRouter();
  const createLink = useServerFn(createPasswordLinkFn);
  const revokeLink = useServerFn(revokePasswordLinkFn);
  const menuKnopf = useRef<HTMLButtonElement>(null);
  const linkFeld = useRef<HTMLInputElement>(null);
  const fokusDanach = useFokusDanach(busy);
  /** Der eben erzeugte Link; Haben zeigt ihn nur jetzt */
  const [erzeugt, setErzeugt] = useState<{ url: string; expiresAt: Date } | null>(null);
  const zulassenId = useId();
  const linkId = useId();
  /** Eingeladene Zugänge lassen sich sperren, entfernen und bekommen Links; der Inhaber nicht */
  const eingeladen = account.role !== "inhaber";
  // Sperren zieht den Link zurück; auch der eben erzeugte steht dann nicht mehr da und kommt nach dem Freigeben nicht wieder
  if (account.lockedAt && erzeugt) setErzeugt(null);
  const offen = account.lockedAt ? undefined : (erzeugt ?? link);

  const linkErzeugen = () =>
    void run(async () => {
      const { url, expiresAt } = await createLink({ data: account.id });
      setErzeugt({ url, expiresAt: new Date(expiresAt) });
      await router.invalidate();
      fokusDanach(linkFeld);
    });
  const linkZurueckziehen = () =>
    void run(async () => {
      await revokeLink({ data: account.id });
      setErzeugt(null);
      await router.invalidate();
      fokusDanach(menuKnopf);
    }, `Link für ${account.name} zurückgezogen.`);

  return (
    <div className="history-row">
      <Angaben account={account} zulassenId={zulassenId} />
      {eingeladen && (
        <Aktionen
          account={account}
          busy={busy}
          menuKnopf={menuKnopf}
          beschreibung={{ zulassen: zulassenId, link: offen ? linkId : undefined }}
          onLink={linkErzeugen}
          onZulassen={() => act(account.id, "passwortErlauben", `${account.name} kann sich wieder mit Passwort anmelden.`, () => fokusDanach(menuKnopf))}
          act={act}
          onRemove={onRemove}
        />
      )}
      {eingeladen && offen && (
        <PasswortLink
          // Je Link neu: „Kopiert“ gilt nur für den Link, der gerade dasteht
          key={erzeugt?.url ?? "offen"}
          name={account.name}
          expiresAt={offen.expiresAt}
          url={erzeugt?.url}
          gueltigStunden={gueltigStunden}
          busy={busy}
          feld={linkFeld}
          beschreibungId={linkId}
          onRevoke={linkZurueckziehen}
        />
      )}
    </div>
  );
}

/** Name, Rolle, Merkmale und letzte Anmeldung; bei „nur Passkey“ der Satz, wann welcher Punkt hilft. Schrumpft, damit `⋯` auch am Handy daneben bleibt */
function Angaben({ account, zulassenId }: { account: Account; zulassenId: string }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: "1 1 0" }}>
      <span style={{ fontWeight: 500, overflowWrap: "anywhere" }}>
        {account.name} {account.role && <Trait>{ROLLEN_LABEL[account.role]}</Trait>} {account.passwordLoginDisabledAt && <Trait>nur Passkey</Trait>}{" "}
        {account.lockedAt && (
          <Status tone="warn" emphasis="notice" inline>
            Gesperrt
          </Status>
        )}
      </span>
      <span className="small muted" style={{ overflowWrap: "anywhere" }}>
        {account.email} · {account.lastLoginAt ? `zuletzt angemeldet ${formatDateTime(account.lastLoginAt)}` : "noch nicht angemeldet"}
      </span>
      {account.role !== "inhaber" && account.passwordLoginDisabledAt && (
        // Zwei Knöpfe mit ähnlicher Folge: ein Satz sagt, wann welcher hilft (DESIGN.md, Knöpfe)
        <span id={zulassenId} className="small muted">
          Passwort zulassen gibt das bisherige Passwort wieder frei; weiß die {account.role === "vertrieb" ? "Person" : "Steuerberatung"} es nicht mehr, schick
          ihr einen Link für ein neues.
        </span>
      )}
    </div>
  );
}

/**
 * Menü `⋯` am Ende der Zeile eines eingeladenen Zugangs (Thomas, #2300): Mit Link, Passwort zulassen, Sperren und
 * Entfernen brach die Zeile auch am Laptop unter die Angaben um. Zuerst der Punkt, der „nur Passkey“ löst, „Entfernen“ nach
 * einer Linie und mit Rückfrage. Ein Punkt schließt das Menü mit dem Fokus auf dem Knopf; `beschreibung.link` ist gesetzt,
 * solange ein Link offen ist, den ein neuer ersetzen würde.
 */
function Aktionen({
  account,
  busy,
  menuKnopf,
  beschreibung,
  onLink,
  onZulassen,
  act,
  onRemove,
}: {
  account: Account;
  busy: boolean;
  menuKnopf: RefObject<HTMLButtonElement | null>;
  beschreibung: { zulassen: string; link: string | undefined };
  onLink: () => void;
  onZulassen: () => void;
  act: Aktion;
  onRemove: () => void;
}) {
  const items = menuPunkte(account, busy, beschreibung, {
    zulassen: onZulassen,
    link: onLink,
    sperren: () => act(account.id, "sperren", `${account.name} gesperrt.`),
    freigeben: () => act(account.id, "entsperren", `${account.name} wieder freigegeben.`),
    entfernen: onRemove,
  });
  return <MoreActionsMenu label={`Aktionen für ${account.name}`} ghost triggerRef={menuKnopf} items={items} />;
}

/** Die Punkte des Menüs je Zustand des Zugangs; ohne die Handler zu kennen prüfbar */
export function menuPunkte(
  account: Pick<Account, "lockedAt" | "passwordLoginDisabledAt">,
  busy: boolean,
  beschreibung: { zulassen: string; link: string | undefined },
  aktion: Record<"zulassen" | "link" | "sperren" | "freigeben" | "entfernen", () => void>,
): ActionMenuItem[] {
  const nurPasskey = account.passwordLoginDisabledAt !== null;
  const items: ActionMenuItem[] = [];
  if (nurPasskey) items.push({ key: "zulassen", label: "Passwort zulassen", disabled: busy, beschreibung: beschreibung.zulassen, onSelect: aktion.zulassen });
  if (!account.lockedAt) {
    const zu = [nurPasskey ? beschreibung.zulassen : "", beschreibung.link ?? ""].filter(Boolean).join(" ");
    items.push({ key: "link", label: "Link für neues Passwort", disabled: busy, beschreibung: zu || undefined, onSelect: aktion.link });
  }
  items.push(
    account.lockedAt
      ? { key: "freigeben", label: "Freigeben", disabled: busy, onSelect: aktion.freigeben }
      : { key: "sperren", label: "Sperren", disabled: busy, onSelect: aktion.sperren },
    { key: "entfernen", label: "Entfernen", danger: true, trenner: true, disabled: busy, onSelect: aktion.entfernen },
  );
  return items;
}

/** Was „Link kopieren“ ansagt, je Ausgang */
const KOPIERT = {
  ok: "Link kopiert.",
  vonHand: "Der Browser lässt nicht in die Zwischenablage schreiben. Der Link ist markiert; kopiere ihn von Hand.",
} as const;

/**
 * Offener Link für ein neues Passwort unter dem Zugang: Zustand, Frist und Zurückziehen; gleich nach dem Erzeugen auch der
 * Link zum Kopieren, den Haben danach nicht mehr zeigen kann. `beschreibungId` trägt den Satz, dass ein neuer Link diesen
 * ersetzt; der Knopf „Link für neues Passwort“ zeigt darauf.
 */
export function PasswortLink({
  name,
  expiresAt,
  url,
  gueltigStunden,
  busy,
  feld,
  beschreibungId,
  onRevoke,
}: {
  name: string;
  expiresAt: Date;
  url: string | undefined;
  gueltigStunden: number;
  busy: boolean;
  feld: RefObject<HTMLInputElement | null>;
  beschreibungId: string;
  onRevoke: () => void;
}) {
  const [kopiert, setKopiert] = useState<keyof typeof KOPIERT | null>(null);
  const frist = formatDateTime(expiresAt);

  async function kopieren(text: string) {
    const ok = await copyText(text);
    setKopiert(ok ? "ok" : "vonHand");
    if (!ok) feld.current?.select();
    if (!ok) feld.current?.focus();
  }

  return (
    <div className="stack" style={{ flexBasis: "100%", gap: 8, minWidth: 0 }}>
      {url ? (
        <Field
          label={`Link für ein neues Passwort für ${name}`}
          hint={
            <span id={beschreibungId}>
              Wird nur jetzt angezeigt, gültig bis {frist}. Schick den Link auf einem sicheren Weg; er gilt einmal und {gueltigStunden} Stunden, wer ihn hat,
              setzt damit ein neues Passwort für diesen Zugang. Ein neuer Link ersetzt ihn.
            </span>
          }
        >
          {(control) => (
            <input
              {...control}
              ref={feld}
              readOnly
              className="mono"
              value={url}
              onFocus={(e) => e.currentTarget.select()}
              onClick={(e) => e.currentTarget.select()}
            />
          )}
        </Field>
      ) : (
        <span className="small">
          <Status tone="info" inline>
            Link für neues Passwort offen
          </Status>
          <span className="muted"> · </span>
          <span id={beschreibungId} className="muted">
            gültig bis {frist}; ein neuer Link ersetzt ihn.
          </span>
        </span>
      )}
      <div className="actions">
        {url && (
          <button type="button" className="btn" onClick={() => void kopieren(url)}>
            {kopiert === "ok" ? "Kopiert" : "Link kopieren"}
          </button>
        )}
        <button type="button" className="btn" disabled={busy} aria-label={`Link für ${name} zurückziehen`} onClick={onRevoke}>
          Zurückziehen
        </button>
      </div>
      {url && (
        <span role="status" className={kopiert === "vonHand" ? "small" : "visually-hidden"}>
          {kopiert ? KOPIERT[kopiert] : ""}
        </span>
      )}
    </div>
  );
}
