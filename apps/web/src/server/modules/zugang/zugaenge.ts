import { and, asc, desc, eq, isNotNull, isNull, max, sql } from "drizzle-orm";
import { withActor } from "../../db/actor.ts";
import { db, schema, type Tx } from "../../db/index.ts";
import { requireLocalManagement, ZugangError } from "./einladungen.ts";

/*
 * Zugänge verwalten: wer Haben nutzen darf, mit welcher Rolle, wann zuletzt angemeldet. Sperren und Entfernen gibt es nur
 * für die Steuerberatung; der Inhaber bleibt immer.
 */

const lastLogins = () =>
  db
    .select({ userId: schema.userLogins.userId, at: max(schema.userLogins.at).as("last_at") })
    .from(schema.userLogins)
    .groupBy(schema.userLogins.userId)
    .as("last_login");

/** Standardmodus: alle Konten mit lokaler Rolle, Sperre und letzter Anmeldung; der Inhaber zuerst. Reine SSO-Konten nicht. */
export async function listAccounts() {
  const lastLogin = lastLogins();
  return db
    .select({
      id: schema.user.id,
      name: schema.user.name,
      email: schema.user.email,
      role: schema.user.role,
      lockedAt: schema.user.lockedAt,
      passwordLoginDisabledAt: schema.user.passwordLoginDisabledAt,
      createdAt: schema.user.createdAt,
      lastLoginAt: lastLogin.at,
    })
    .from(schema.user)
    .leftJoin(lastLogin, eq(lastLogin.userId, schema.user.id))
    .where(isNotNull(schema.user.role))
    .orderBy(sql`${schema.user.role} <> 'inhaber'`, asc(schema.user.createdAt));
}

/**
 * SSO-Modus: die Konten, die sich bei diesem Issuer schon angemeldet haben, mit der zuletzt bestätigten Rolle (leer nach
 * einer Abweisung) und dem Zeitpunkt der letzten Prüfung. Kein Abbild des Anbieter-Verzeichnisses.
 */
export async function listSsoAccounts(issuer: string) {
  const lastLogin = lastLogins();
  return db
    .select({
      id: schema.user.id,
      name: schema.user.name,
      email: schema.user.email,
      role: schema.ssoRoles.role,
      confirmedAt: schema.ssoRoles.confirmedAt,
      lastLoginAt: lastLogin.at,
    })
    .from(schema.ssoRoles)
    .innerJoin(schema.user, eq(schema.user.id, schema.ssoRoles.userId))
    .leftJoin(lastLogin, eq(lastLogin.userId, schema.user.id))
    .where(eq(schema.ssoRoles.issuer, issuer))
    .orderBy(sql`${schema.ssoRoles.role} is distinct from 'inhaber'`, asc(schema.user.name));
}

/** Sperrt die Zeile eines eingeladenen Kontos für die Änderung und gibt seine Sperre zurück; den Inhaber nie */
export async function lockEingeladen(tx: Tx, userId: string, inhaber = "Den Zugang des Inhabers kann man nicht sperren oder entfernen.") {
  requireLocalManagement();
  const [row] = await tx.select({ role: schema.user.role, lockedAt: schema.user.lockedAt }).from(schema.user).where(eq(schema.user.id, userId)).for("update");
  if (!row) throw new ZugangError("Diesen Zugang gibt es nicht.");
  if (row.role === "inhaber" || !row.role) throw new ZugangError(inhaber);
  return { locked: row.lockedAt !== null };
}

/**
 * Sperrt einen Zugang: keine neue Anmeldung, laufende Sitzungen enden sofort, und ein offener Link für ein neues Passwort
 * ist zurückgezogen (Thomas, #2300): Wer sperrt, weil der Link in falsche Hände geraten ist, muss nicht daran denken.
 */
export async function lockAccount(actor: string, userId: string): Promise<void> {
  await withActor(actor, async (tx) => {
    await lockEingeladen(tx, userId);
    await tx.update(schema.user).set({ lockedAt: new Date() }).where(eq(schema.user.id, userId));
    await tx.delete(schema.session).where(eq(schema.session.userId, userId));
    await tx
      .update(schema.passwordResetLinks)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(schema.passwordResetLinks.userId, userId), isNull(schema.passwordResetLinks.redeemedAt), isNull(schema.passwordResetLinks.revokedAt)));
  });
}

export async function unlockAccount(actor: string, userId: string): Promise<void> {
  await withActor(actor, async (tx) => {
    await lockEingeladen(tx, userId);
    await tx.update(schema.user).set({ lockedAt: null }).where(eq(schema.user.id, userId));
  });
}

/**
 * Notausgang für die Steuerberatung (#2280): Der Inhaber lässt die Anmeldung mit Passwort wieder zu, etwa nach einem
 * verlorenen Gerät oder einem Umzug auf eine andere Domain. Seinen eigenen Schalter setzt nur local-owner.ts zurück.
 */
export async function allowPasswordLogin(actor: string, userId: string): Promise<void> {
  await withActor(actor, async (tx) => {
    await lockEingeladen(tx, userId, "Den Schalter des Inhabers setzt nur der Betreiber mit local-owner.ts zurück.");
    await tx.update(schema.user).set({ passwordLoginDisabledAt: null }).where(eq(schema.user.id, userId));
  });
}

/**
 * Entfernt einen Zugang mit Passwort, Passkeys und Sitzungen. Name, E-Mail und Rolle bleiben im Audit-Log (Trigger auf
 * „user“), ebenso die Anmeldungen; so bleibt jeder frühere Eintrag dieses Akteurs zuzuordnen.
 */
export async function removeAccount(actor: string, userId: string): Promise<void> {
  await withActor(actor, async (tx) => {
    await lockEingeladen(tx, userId);
    await tx.delete(schema.user).where(eq(schema.user.id, userId));
  });
}

/** Die letzten Anmeldungen eines Kontos, neueste zuerst */
export async function recentLogins(userId: string, limit = 2) {
  return db
    .select({ at: schema.userLogins.at, method: schema.userLogins.method })
    .from(schema.userLogins)
    .where(eq(schema.userLogins.userId, userId))
    .orderBy(desc(schema.userLogins.at), desc(schema.userLogins.id))
    .limit(limit);
}
