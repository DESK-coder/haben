import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { BESTAND, DRIZZLE, JOURNAL } from "../migrationen/regel.ts";
import { analysieren, vorschau } from "./konflikte.ts";
import { type Kandidat, warteschlange } from "./warteschlange.ts";

function repo() {
  const cwd = mkdtempSync(join(tmpdir(), "haben-konflikte-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "test@example.org");
  git("config", "user.name", "Test");
  const datei = (path: string, inhalt: string) => writeFileSync(join(cwd, path), inhalt);
  const bestand = (hash: string) =>
    datei(BESTAND, JSON.stringify({ functions: [{ name: "public.pruefen()", sourceHash: hash }], triggers: [], defaults: [], sealedTables: [] }));
  mkdirSync(join(cwd, DRIZZLE, "meta"), { recursive: true });
  mkdirSync(join(cwd, "apps/web/src/server/db"), { recursive: true });
  const commit = (name: string) => {
    git("add", ".");
    git("commit", "-m", name);
    return git("rev-parse", "HEAD");
  };
  bestand("alt");
  datei("app.ts", "alt");
  datei(JOURNAL, "start");
  const start = commit("start");
  function pr(number: number, sql = String(number), basis = start): Kandidat {
    git("switch", "-q", "-c", `pr-${number}`, basis);
    const path = `${DRIZZLE}/0001_pr${number}.sql`;
    datei(path, sql);
    datei(JOURNAL, String(number));
    return {
      number,
      headRefOid: commit("pr"),
      headRefName: `pr-${number}`,
      baseRefName: "main",
      isCrossRepository: false,
      isDraft: false,
      mergeable: "MERGEABLE",
      files: [{ path, changeType: "ADDED" }],
    };
  }
  const plan = (prs: Kandidat[], oid = start) => warteschlange(analysieren({ stand: { oid, naechste: 1 }, prs }, cwd), { oid, naechste: 1 });
  return { git, datei, bestand, commit, start, pr, plan };
}

it("trennt Metadaten von einem Konflikt erst zwischen zwei ansonsten freien PRs", () => {
  const { pr, commit, datei, plan } = repo();
  const a = pr(1);
  datei("app.ts", "A");
  a.headRefOid = commit("eins");
  const b = pr(2);
  datei("app.ts", "B");
  b.headRefOid = commit("zwei");
  const c = pr(3);
  const [eins, zwei, drei] = plan([a, b, c]);
  expect(eins!.hinweise.join(" ")).toMatch(/#2.*app\.ts/);
  expect(zwei!.hinweise.join(" ")).toMatch(/#1.*app\.ts/);
  expect(drei!.hinweise.join(" ")).toContain("Metadaten");
  expect(drei!.hinweise.join(" ")).not.toContain("app.ts");
});

it("zeigt eine gemeinsame Funktion auch bei sauberem Git-Merge und schützt die Markdown-Ausgabe", () => {
  const { pr, commit, bestand, plan, datei } = repo();
  const a = pr(1);
  bestand("gleich");
  a.headRefOid = commit("funktion");
  const b = pr(2);
  bestand("gleich");
  datei("x|\n@alle", "a");
  b.headRefOid = commit("b");
  const c = pr(3);
  datei("x|\n@alle", "b");
  c.headRefOid = commit("c");
  const [eins, zwei] = plan([a, b, c]);
  expect(eins!.hinweise.join(" ")).toContain("public.pruefen()");
  expect(zwei!.hinweise.join(" ")).not.toMatch(/[|\n@]/);
  expect(plan([a], b.headRefOid)[0]!.hinweise.join(" ")).toMatch(/main.*public.pruefen/);
});

it("zählt geerbtes SQL nur mit belegter Abstammung einmal und lässt eigene Schritte sichtbar", () => {
  const { pr, plan, git } = repo();
  const a = pr(1, "gleich");
  const b = pr(2, "gleich");
  const c = pr(3, "neu", a.headRefOid);
  c.files.push(...a.files);
  const vorher = git("show-ref");
  const [eins, zwei, drei] = plan([a, b, c]);
  expect(eins!.hinweise.join(" ")).toContain("identisch");
  expect(zwei!.ids).toEqual(["0001"]);
  expect(drei).toMatchObject({ platz: null, ids: ["0001"] });
  expect(drei!.hinweise.join(" ")).toContain("#1");
  expect(git("show-ref")).toBe(vorher);
  expect(git("status", "--porcelain")).toBe("");
});

it("vergleicht bei gestapelten PRs nur die eigene Änderung und meldet fehlende Basen", () => {
  const { pr, commit, plan, datei, start } = repo();
  const a = pr(1);
  datei("app.ts", "A");
  a.headRefOid = commit("alter Stand");
  const b = pr(2, "neu", a.headRefOid);
  const c = pr(3);
  datei("app.ts", "C");
  c.headRefOid = commit("main");
  const kind = { ...b, baseRefName: a.headRefName, baseRef: { target: { oid: a.headRefOid } } };
  expect(plan([a, kind], c.headRefOid)[1]!.hinweise.join(" ")).not.toContain("app.ts");
  expect(plan([{ ...b, baseRefName: "weg" }], start)[0]!.hinweise.join(" ")).toContain("prüfen");
});

it("verwirft geänderte Stände und berechnet die Vorschau einmal neu", () => {
  const { pr, start } = repo();
  const a = pr(1);
  const daten = (oid: string) => ({ stand: { oid: start, naechste: 1 }, prs: [{ ...a, headRefOid: oid }] });
  const staende = [daten("vorher"), daten("danach"), daten("danach"), daten("danach")];
  const lauf = () =>
    vorschau(
      () => staende.shift()!,
      ({ prs }) => prs,
    );
  expect(lauf().prs[0]!.headRefOid).toBe("danach");
  const wechsel = ["a", "b", "a", "b"];
  expect(() =>
    vorschau(
      () => daten(wechsel.shift()!),
      ({ prs }) => prs,
    ),
  ).toThrow(/geändert/);
});

it("markiert ein unlesbares Inventar und behält die übrigen PRs", () => {
  const { pr, commit, plan, datei } = repo();
  const a = pr(1);
  datei(BESTAND, "kein JSON");
  a.headRefOid = commit("unvollständig");
  const zeilen = plan([a, pr(2)]);
  expect(zeilen[0]).toMatchObject({ nr: 2, platz: 1 });
  expect(zeilen[1]).toMatchObject({ nr: 1, platz: null });
  expect(zeilen[1]!.hinweise.join(" ")).toContain("Sollbestand prüfen");
});

it("akzeptiert ausschließlich Commit-IDs als Eingabe für den Git-Abruf", () => {
  const { pr, plan } = repo();
  expect(() => plan([{ ...pr(1), headRefOid: "--all" }])).toThrow("Ungültiger Commit");
});

it("ordnet geerbte Datei- und Inventarkonflikte auch beim Ziel main nur dem Vorgänger zu", () => {
  const { pr, commit, plan, datei, bestand } = repo();
  const a = pr(1);
  datei("app.ts", "A");
  bestand("A");
  a.headRefOid = commit("Eltern");
  const b = pr(2, "eigen", a.headRefOid);
  b.files.push(...a.files);
  const c = pr(3);
  datei("app.ts", "Main");
  bestand("Main");
  c.headRefOid = commit("Main");
  const [eltern, kind] = plan([a, b], c.headRefOid);
  expect(eltern!.hinweise.join(" ")).toContain("app.ts");
  expect(eltern!.hinweise.join(" ")).toContain("public.pruefen()");
  expect(eltern!.hinweise.join(" ")).toContain("_journal.json");
  expect(kind!.hinweise.join(" ")).not.toMatch(/app\.ts|public\.pruefen/);
  expect(kind!.hinweise.join(" ")).toContain("Enthält #1");
});

it("verwechselt die Änderung des Vorgängers nicht mit einer Änderung auf main", () => {
  const { pr, commit, datei, bestand, plan } = repo();
  const a = pr(1);
  datei("app.ts", "A");
  bestand("A");
  a.headRefOid = commit("Eltern");
  const b = pr(2, "eigen", a.headRefOid);
  datei("app.ts", "AB");
  bestand("AB");
  b.headRefOid = commit("Kind ergänzt die Änderung der Eltern");
  b.baseRefName = a.headRefName;
  b.baseRef = { target: { oid: a.headRefOid } };
  const kind = plan([a, b])[1]!;
  expect.soft(kind.hinweise).toEqual(["Wartet auf #1"]);
  const parallel = pr(3);
  datei("app.ts", "C");
  bestand("C");
  parallel.headRefOid = commit("parallel");
  const gegenMain = plan([a, b], parallel.headRefOid)[1]!.hinweise;
  expect(gegenMain).toContain("main – Dateikonflikt in app.ts");
  expect(gegenMain).toContain("main – gleichzeitig geändert im Sollbestand – Funktion public.pruefen()");
  for (const prs of [
    [b, parallel],
    [parallel, b],
  ]) {
    const vergleich = plan(prs);
    const kind = vergleich.find((p) => p.nr === 2)!;
    expect.soft(kind.hinweise).toContain("#3 – Dateikonflikt in app.ts");
    expect(kind.hinweise).toContain("#3 – gleichzeitig geändert im Sollbestand – Funktion public.pruefen()");
  }
});

it("trennt auch in derselben Datei den Konflikt des Vorgängers von eigenen Änderungen", () => {
  const { pr, commit, datei, plan } = repo();
  const text = (oben: string, unten: string) => [oben, "1", "2", "3", "4", unten].join("\n");
  datei("app.ts", text("alt", "alt"));
  const start = commit("Basis");
  const a = pr(1, "erstes", start);
  datei("app.ts", text("A", "alt"));
  a.headRefOid = commit("Eltern");
  const b = pr(2, "zweites", a.headRefOid);
  b.files.push(...a.files);
  datei("app.ts", text("A", "B"));
  datei("kind.ts", "B");
  b.headRefOid = commit("Kind");
  const c = pr(3, "drittes", start);
  datei("app.ts", text("C", "alt"));
  datei("kind.ts", "C");
  c.headRefOid = commit("parallel");
  expect(plan([a, b], c.headRefOid)[1]!.hinweise).toContain("main – Dateikonflikt in kind.ts");
  for (const prs of [
    [a, b, c],
    [c, b, a],
  ]) {
    const vergleich = plan(prs);
    expect(vergleich.find((p) => p.nr === 1)!.hinweise).toContain("#3 – Dateikonflikt in app.ts");
    expect(vergleich.find((p) => p.nr === 2)!.hinweise).toContain("#3 – Dateikonflikt in kind.ts");
  }
});

it("meldet bei weiterentwickelter Basis nur Änderungen des Vorgängers nach dem Abzweig", () => {
  const { pr, commit, git, datei, bestand, plan } = repo();
  const a = pr(1);
  datei("app.ts", "A");
  bestand("A");
  a.headRefOid = commit("Eltern");
  const b = pr(2, "eigen", a.headRefOid);
  datei("app.ts", "AB");
  bestand("AB");
  b.headRefOid = commit("Kind ergänzt die Änderung der Eltern");
  b.baseRefName = a.headRefName;
  git("switch", "-q", a.headRefName);
  datei("weitere.ts", "X");
  a.headRefOid = commit("Eltern ergänzen unabhängige Datei");
  b.baseRef = { target: { oid: a.headRefOid } };
  for (const prs of [
    [a, b],
    [b, a],
  ])
    expect.soft(plan(prs)[1]!.hinweise).toEqual(["Wartet auf #1"]);
  datei("app.ts", "AC");
  bestand("AC");
  a.headRefOid = commit("Eltern ändern die gleichen Stellen wie das Kind");
  b.baseRef = { target: { oid: a.headRefOid } };
  for (const prs of [
    [a, b],
    [b, a],
  ]) {
    const kind = plan(prs)[1]!;
    expect(kind.hinweise).toContain("#1 – Dateikonflikt in app.ts");
    expect(kind.hinweise).toContain("#1 – gleichzeitig geändert im Sollbestand – Funktion public.pruefen()");
  }
});
