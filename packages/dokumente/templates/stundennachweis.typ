// Stundennachweis zu einer Rechnung (#417): die abgerechneten Zeiteinträge je Arbeitstag. Anhang der Rechnung, kein
// Geschäftsbrief, darum ohne Anschriftfeld. Alle Texte kommen fertig formatiert als JSON über sys.inputs.data
// (timesheetPdfData in src/stundennachweis.ts); hier wird nichts berechnet.

#let d = json(bytes(sys.inputs.data))
#import "footer-format.typ": fussspalten, umbrechbar
#import "entwurf.typ": entwurf-vermerk
#import "barrierefreiheit.typ": logo-bild, titel-h1
// Pflichtangaben einer GmbH oder UG (§ 35a GmbHG) unter den Spalten des Fußes, mit look.legalPosition „spalte“ als eigene
// Spalte daneben; ohne sie bleibt der Fuß wie bisher
#let legal = d.at("legal", default: none)

#let ink = rgb(d.palette.ink)
#let muted = rgb(d.palette.muted)
#let rule = rgb(d.palette.rule)
#let accent = rgb(d.accent)
#let font = d.at("font", default: (regular: "IBM Plex Sans", medium: "IBM Plex Sans Medm", semibold: "IBM Plex Sans SmBld"))
#let medium(body) = text(font: font.medium, weight: 500, body)
#let semibold(body) = text(font: font.semibold, weight: 600, body)
// Logo und Stelle der Pflichtangaben aus dem Briefkopf-Profil (templateInputs in pdf.ts)
#let look = d.at("look", default: (logoHeight: 18, logoWidth: 60, logoLeft: false))

#set document(title: d.docTitle, author: d.author)
// Etwas dichter als die Rechnung (9 statt 9,5 pt, kleinere Zellen): Ein Nachweis hat oft viele Zeilen
#set text(font: font.regular, size: 9pt, fill: ink, lang: d.lang, number-type: "lining", number-width: "tabular")
#set par(leading: 0.55em, spacing: 0.9em)

// Fuß wie auf der Rechnung (rechnung.typ): eigene Spalten aus der Beleggestaltung, zu breite Wörter brechen um
// (footer-format.typ), die Pflichtangaben als Zeile darunter oder als eigene Spalte
#let run-style(run, inhalt) = {
  let body = inhalt
  if run.bold { body = semibold(body) }
  if run.italic { body = emph(body) }
  if run.underline { body = underline(body) }
  body
}
#let legal-spalte = legal != none and look.at("legalPosition", default: "layout") == "spalte"
#let fuss-text(body) = {
  set text(size: 7pt, fill: muted)
  set par(leading: 0.45em)
  body
}
#let legal-foot = if legal == none or legal-spalte { none } else {
  set block(spacing: 0pt)
  v(2.4mm)
  line(length: 100%, stroke: 0.25pt + rule)
  v(1.8mm)
  fuss-text(context legal.split(" · ").map(teil => if measure(text(teil)).width <= 165mm { teil.replace(" ", "\u{00A0}") } else { umbrechbar(teil, 165mm) }).join("\u{00A0}· "))
}
// Ohne Spalten nur bei Briefpapier mit ausgeblendetem Fuß (footerData in pdf.ts)
#let foot-spalten = if d.footer.len() == 0 { none } else {
  set block(spacing: 0pt)
  line(length: 100%, stroke: 0.4pt + rule)
  v(3mm)
  fussspalten(d, 165mm, muted, run-style, register: if legal-spalte { legal.split(" · ") } else { () })
  if legal-foot != none { legal-foot }
}

#set page(
  paper: "a4",
  margin: (top: 20mm, bottom: 34mm, left: 25mm, right: 20mm),
  footer-descent: 10.2mm,
  // Zum Rechnungsentwurf (#2397): Vermerk über jeder Seite wie auf dem Entwurf der Rechnung (entwurf.typ)
  foreground: entwurf-vermerk(d.at("draft", default: none)),
  footer: context {
    foot-spalten
    let total = counter(page).final().first()
    if total > 1 {
      v(2.5mm)
      align(right, text(size: 7pt, fill: muted, d.labels.page.at(0) + " " + counter(page).display() + " " + d.labels.page.at(1) + " " + str(total) + d.labels.page.at(2, default: "")))
    }
  },
)

// Wie bei der Rechnung: Brechen Pflichtangaben oder eigene Spalten um, wächst der untere Rand mit (Satzspiegel 165 mm;
// 5 mm Seitenzahl, 10,2 mm wie footer-descent, 3 mm zur Blattkante)
#show: doc => context {
  let hoehe(inhalt) = measure(block(width: 165mm, inhalt)).height
  let pflicht = if legal-foot == none { 0mm } else { hoehe(legal-foot) }
  let rand = calc.max((34mm + pflicht).to-absolute(), hoehe(foot-spalten) + 5mm + 10.2mm + 3mm)
  set page(margin: (top: 20mm, bottom: rand, left: 25mm, right: 20mm))
  doc
}

// Logo wie im Briefkopf-Profil: Seite und Größe
#let logo = d.at("logo", default: none)
#if logo != none {
  place(top + if look.logoLeft { left } else { right }, logo-bild(logo, d.author, look.logoHeight * 1mm, look.logoWidth * 1mm))
}

// Der Titel beginnt unter dem Logo, auch wenn es links steht
#v(if logo == none { 18mm } else { calc.max(18, look.logoHeight + 6) * 1mm })
#titel-h1(groesse: 16pt, semibold(d.title))
#v(2mm)
#grid(
  columns: (auto, 1fr),
  column-gutter: 6mm,
  row-gutter: 2mm,
  ..d.meta.map(m => (text(fill: muted, m.label), m.value)).flatten()
)

#v(6mm)
// Kopf wie in der Rechnung (head in rechnung.typ)
#let head(body) = medium(text(size: 8pt, fill: accent, body))
// Text in Projekt und Tätigkeit: Silbentrennung, und ein Wort, das auch getrennt nicht in die Zelle passt, bricht
// trotzdem um (umbrechbar), statt in die Nachbarspalte zu laufen. Nur dieses Wort: Die Umbruchstellen stehen als U+200B
// in der Textebene, Suchen und Kopieren fänden ein Wort mit ihnen nicht mehr
#let zelle(inhalt, rechts) = if rechts { inhalt } else {
  layout(platz => {
    let umbrechen(wort) = {
      // measure kappt die Breite bei seiner Vorgabe. Knapp über der Zellbreite messen, damit auch eine
      // genau passende Zeile vom Überlauf unterscheidbar ist (etwa der Zahlenteil nach „Projekt-“).
      let zeilen = measure(text(hyphenate: true, wort), width: platz.width + 0.001pt)
      if zeilen.width <= platz.width { wort } else { umbrechbar(wort, platz.width) }
    }
    text(hyphenate: true, inhalt.split(" ").map(umbrechen).join(" "))
  })
}
#table(
  columns: d.columns.map(c => if c.fr == none { auto } else { c.fr * 1fr }),
  align: (x, y) => if d.columns.at(x).right { right + top } else { left + top },
  stroke: (x, y) => if y == 0 { (bottom: 0.6pt + accent) } else { (bottom: 0.4pt + rule) },
  inset: (x: 1.4mm, y: 1.8mm),
  table.header(..d.columns.map(c => head(c.label))),
  ..d.rows.map(zeile => zeile.enumerate().map(((x, inhalt)) => zelle(inhalt, d.columns.at(x).right))).flatten(),
)

// Summen wie in der Rechnung: die Gesamtzeile unter einer Linie in der Akzentfarbe, rechts so breit wie die längste Zeile
#v(3mm)
#context {
  let breitest(werte) = calc.max(0pt, ..werte.map(wert => measure(semibold(wert)).width))
  let breite = breitest(d.totals.map(t => t.label)) + breitest(d.totals.map(t => t.value)) + 4 * 1.4mm + 8mm
  let zeilen(liste, stil) = grid(
    columns: (1fr, auto),
    align: (left, right),
    row-gutter: 2mm,
    inset: (x: 1.4mm),
    ..liste.map(t => (stil(t.label, true), stil(t.value, false))).flatten(),
  )
  align(right, block(width: calc.min(165mm.to-absolute(), breite), {
    set block(spacing: 0pt)
    if d.totals.len() > 1 {
      zeilen(d.totals.slice(0, -1), (inhalt, label) => if label { text(fill: muted, inhalt) } else { inhalt })
      v(2mm)
    }
    line(length: 100%, stroke: 0.6pt + accent)
    v(2mm)
    zeilen(d.totals.slice(-1), (inhalt, label) => semibold(inhalt))
  }))
}
