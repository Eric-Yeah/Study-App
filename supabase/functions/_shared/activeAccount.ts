// Prüft bei Zugängen ohne Anmeldung (Verbindungscode von Overload, Mac-App, Claude), ob das Konto dahinter noch freigegeben ist.
// Ohne diese Prüfung liefe der Code eines gesperrten Kontos weiter (nur Deno, wird nicht aus packages/core kopiert).

// deno-lint-ignore no-explicit-any
type Db = any;

/** true nur bei status 'active'. Ein Fehler der Datenbank zählt als nicht freigegeben. */
export async function isActiveAccount(db: Db, userId: string): Promise<boolean> {
  const { data, error } = await db.from('accounts').select('status').eq('user_id', userId).maybeSingle();
  return !error && data?.status === 'active';
}
