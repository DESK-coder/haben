import { ButtonTip } from "../../components/ButtonTip.tsx";
import { Icon } from "../../components/Icon.tsx";

/** „Jetzt abrufen“ als Symbol am Ende einer Zeile; dass der Abruf läuft, zeigt der ButtonTip und hören Screenreader als Beschreibung */
export function AbrufSymbol({
  name,
  laeuft,
  gesperrt,
  grundId,
  onClick,
}: {
  name: string;
  laeuft: boolean;
  gesperrt: boolean;
  grundId: string | undefined;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="btn btn-ghost btn-icon"
      aria-label={`${name} jetzt abrufen`}
      aria-describedby={grundId}
      aria-description={laeuft ? "Rufe ab …" : undefined}
      disabled={gesperrt || laeuft}
      onClick={onClick}
    >
      <Icon name="refresh" size={16} />
      <ButtonTip>{laeuft ? "Rufe ab …" : "Jetzt abrufen"}</ButtonTip>
    </button>
  );
}
