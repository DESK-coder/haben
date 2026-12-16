---
title: "Kontoauszug einer anderen Bank: Spalten zuordnen"
description: >-
  CSV-Kontoauszüge von Banken ohne eigenes Format in Haben importieren: Spalten einmal zuordnen, Vorschau, gespeichert je Konto.
---

# Andere Banken: Spalten zuordnen

Erkennt Haben eine CSV nicht, meldet es „Haben kennt diese Bank nicht“ mit dem Knopf **Spalten zuordnen**. Im Dialog wählst du das **Konto**; die Datei nennt keine eigene IBAN, Konten von Zahlungsdienstleistern stehen nicht zur Wahl. Kopfzeile, Spalten und Zahlenformat schlägt Haben vor:

- **Buchungstag und Betrag** sind Pflicht. Der Betrag steht in einer Spalte mit Vorzeichen oder in zwei Spalten für Soll und Haben; Soll gilt als Ausgang, auch ohne Minus.
- **Gegenseite:** Name, IBAN und Verwendungszweck. Eine IBAN übernimmt Haben nur mit gültiger Prüfziffer.
- **Weitere Spalten** (Wertstellung, Währung, Buchungsart, Referenz), **Kopfzeile** und **Zahlenformat** (`1.234,56` oder `1,234.56`) sind eingeklappt. Als Kopfzeile schlägt Haben die erste Zeile ohne Datum mit den meisten gefüllten Zellen vor, auch hinter einem Kopfblock wie „Umsätze Girokonto“ oder „Zeitraum …“.

Jede Auswahl zeigt neben dem Spaltennamen einen Wert aus der Datei, die Vorschau darüber rechnet nach jeder Änderung neu. Zeilen mit Fehlern übernimmt Haben nicht; sie stehen in der Vorschau oben und nach dem Import als Hinweis. Das sind etwa ein Kontostand am Ende der Datei, eine Zeile mit Soll und Haben zugleich, ein Betrag von 0,00 € und eine andere Währung als Euro: Bankkonten führt Haben nur in Euro.

## ING Business

Die Umsatzübersicht von ING Business erkennt Haben an der Kopfzeile und füllt die Zuordnung vor; das Konto wählst du selbst. Nimm den Export **für DATEV**:

- **Betrag** aus „Umsatz“. Die **Gegenseite** belegt Haben nicht vor: Bei Abbuchungen steht in „Auftraggebername 1“ offenbar die eigene Seite.
- **Verwendungszweck** aus „Verwendungszweck 1“ bis „14“ in der Reihenfolge der Nummern. Die Bank bricht den Zweck nach fester Länge um, auch mitten im Wort; Haben setzt die Felder ohne Trenner zusammen.
- **Fremde Währung:** Haben liest „Umsatz“ und „Währung“, nicht „Ursprungsbetrag“. Eine Zeile mit einer anderen Währung als Euro übernimmt es nicht.

Den Export **für sevDesk/Lexware** erkennt Haben auch. Den Verwendungszweck liest es dort aus einer Spalte; die Gegenseite steht je nach Richtung in einer anderen Spalte, eine IBAN fehlt.

## Nach dem Import

- **Gespeichert am Konto:** Der nächste Export mit genau derselben Kopfzeile geht ohne Dialog durch, wenn du ihn direkt in dieses Konto importierst ([So gehst du vor](bank.md#so-gehst-du-vor)); [Dubletten](bank.md#dubletten) erkennt Haben wie bei jeder anderen Datei.
- **Zuordnung ändern** in der Meldung eines solchen Imports öffnet den Dialog mit der gespeicherten Zuordnung; eine geänderte gilt ab diesem Import. Lädt die Kontenliste dabei noch, trägt Haben die gespeicherte Zuordnung nach und wählt das Konto, falls das Feld leer blieb. Änderst du vorher selbst Konto, Kopfzeile, eine Spalte oder das Zahlenformat, lädt Haben die gespeicherte Zuordnung nicht mehr nach; beim Import ersetzt das, was im Dialog steht, die gespeicherte.
- **Dubletten nach einer Änderung:** Änderst du Buchungstag, Betrag, IBAN, Verwendungszweck oder Zahlenformat, erkennt Haben schon importierte Umsätze nicht mehr als Dubletten; der Dialog weist darauf hin.
- **Neue Spalten der Bank:** Haben meldet wieder „Haben kennt diese Bank nicht“, und du ordnest neu zu.
- **Keine Salden:** Die [Saldenprüfung](bank.md#saldenprüfung) entfällt.
