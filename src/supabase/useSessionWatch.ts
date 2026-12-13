import { useEffect } from 'react';
import { isSupabaseAccountId } from '../auth/emailSignIn';
import { useStore } from '../state/store';
import { getSupabase, isSupabaseConfigured } from './client';

/**
 * Keeps "who is signed in" honest against Supabase Auth.
 *
 * An account backed by Supabase has a people-row id (`per_…`). If its session
 * is gone when the app opens (it expired, or was ended elsewhere), or Supabase
 * ends it while the app is open, the app stops showing that person as signed
 * in. The home record on the phone stays, exactly as with signing out.
 *
 * Device-only accounts (made when Supabase is not configured) are left alone.
 */
export function useSessionWatch(): void {
  const hydrated = useStore((s) => s.hydrated);

  useEffect(() => {
    if (!hydrated || !isSupabaseConfigured()) return;
    const client = getSupabase();
    const clearIfSupabaseAccount = () => {
      if (isSupabaseAccountId(useStore.getState().account?.id)) useStore.setState({ account: undefined });
    };

    let cancelled = false;
    // An error means the session could not be checked (offline, typically):
    // stay signed in. A session Supabase actually ended arrives as SIGNED_OUT.
    void client.auth.getSession().then(({ data, error }) => {
      if (!cancelled && !error && !data.session) clearIfSupabaseAccount();
    });
    const { data } = client.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') clearIfSupabaseAccount();
    });
    return () => {
      cancelled = true;
      data.subscription.unsubscribe();
    };
  }, [hydrated]);
}
