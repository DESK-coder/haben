import { belegartWorte, type InvoiceDocumentType } from "@haben/core";
import { Link } from "@tanstack/react-router";
import { Icon } from "./Icon.tsx";

interface Props {
  reference: { id: string; number: string | null; documentType: InvoiceDocumentType | null };
  replacedBy?: boolean;
}

export function InvoiceReplacementNotice({ reference, replacedBy = false }: Props) {
  return (
    <div className="banner banner-info" role="status">
      <Icon name="info" />
      <span>
        {replacedBy ? "Ersetzt durch" : "Ersetzt"}{" "}
        <Link to="/rechnungen/$id" params={{ id: reference.id }}>
          {belegartWorte(reference.documentType).wort} {reference.number}
        </Link>
        .
      </span>
    </div>
  );
}
