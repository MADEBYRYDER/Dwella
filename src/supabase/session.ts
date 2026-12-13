import { getSupabase, isSupabaseConfigured } from './client';

/**
 * The signed-in session, read from Supabase Auth.
 *
 * The session itself is kept by supabase-js (encrypted on the phone, see
 * client.ts) and refreshed automatically, so it survives restarting the app.
 * Nothing here stores a token of its own.
 */

/** `Authorization` header for the current session, or nothing when signed out. */
export async function authHeaders(): Promise<Record<string, string>> {
  if (!isSupabaseConfigured()) return {};
  try {
    const { data } = await getSupabase().auth.getSession();
    const token = data.session?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

/** Whether this device holds a Supabase session. */
export async function hasSession(): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;
  try {
    const { data } = await getSupabase().auth.getSession();
    return data.session !== null;
  } catch {
    return false;
  }
}

/** Ends the session on this device. The home record on the phone stays. */
export async function endSession(): Promise<void> {
  if (!isSupabaseConfigured()) return;
  try {
    await getSupabase().auth.signOut({ scope: 'local' });
  } catch {
    // Offline or already signed out: the local session is cleared either way.
  }
}
