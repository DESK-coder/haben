/**
 * Steuerschlüssel einer Buchungszeile, mit Kennzahl der Voranmeldung: USt19 (Kz 81), USt7 (86), frei,
 * RC (21), RC13bBau (60, Bauleistung im Inland als Leistender), Drittland (45), Steuerfrei (48), KU (Kleinunternehmer), VSt19/VSt7 (66), keineVSt,
 * RC13bEU (46/47), RC13bDrittland (84/85), RC13bInland (84/85, Bauleistung im Inland als Empfänger), VSt13b (67), IGL (41, innergemeinschaftliche Lieferung),
 * Ausfuhr (43), SteuerfreiVSt (43, § 4 Nr. 2 bis 7), IGE19/IGE7 (89/93, innergemeinschaftlicher Erwerb), VStIGE (61), EUSt (62, Einfuhrumsatzsteuer),
 * VSt16/VSt5 (66, Vorsteuer 1.7.–31.12.2020, § 28 UStG), VStAndere (66, Vorsteuer zu einem eigenen Satz am Eingangsbeleg,
 * #696; je Beleg höchstens ein solcher Satz)
 */
export type TaxCode =
  | "USt19"
  | "USt7"
  | "frei"
  | "RC"
  | "RC13bBau"
  | "Drittland"
  | "NichtSteuerbar"
  | "Steuerfrei"
  | "KU"
  | "VSt19"
  | "VSt7"
  | "VSt16"
  | "VSt5"
  | "VStAndere"
  | "keineVSt"
  | "RC13bEU"
  | "RC13bDrittland"
  | "RC13bInland"
  | "VSt13b"
  | "IGL"
  | "Ausfuhr"
  | "SteuerfreiVSt"
  | "IGE19"
  | "IGE7"
  | "VStIGE"
  | "EUSt";
