import { useCallback, useEffect, useState } from 'react';
import { isSupabaseAccountId } from '../auth/emailSignIn';
import { getSupabase, isSupabaseConfigured } from '../supabase/client';
import { useStore } from '../state/store';
import { HouseholdError, fetchHome, isSampleHome, registerHome } from './remote';

/** Whether this device shares homes through Supabase: configured, and signed in there. */
export function useSharingEnabled(): boolean {
  const accountId = useStore((s) => s.account?.id);
  return isSupabaseConfigured() && isSupabaseAccountId(accountId);
}

export type SharedHomeStatus = 'off' | 'loading' | 'ready' | 'error';

/**
 * Keeps one home's household in step with the server.
 *
 * On first use the phone's home is registered (create_home keeps its id and
 * is safe to repeat), then the household and ownership history are read back
 * and replace this device's copy. `refresh` does the same after a change.
 *
 * Off for the sample home, for device-only accounts, and for builds without
 * Supabase: those keep working exactly as before, on the device.
 */
export function useSharedHome(homeId: string | undefined): {
  status: SharedHomeStatus;
  error?: string;
  refresh: () => Promise<void>;
} {
  const enabled = useSharingEnabled();
  const home = useStore((s) => s.properties.find((p) => p.id === homeId));
  const sample = home ? isSampleHome(home) : false;
  const [status, setStatus] = useState<SharedHomeStatus>('off');
  const [error, setError] = useState<string | undefined>();

  const refresh = useCallback(async () => {
    if (!enabled || !homeId || sample) {
      setStatus('off');
      return;
    }
    const state = useStore.getState();
    const local = state.properties.find((p) => p.id === homeId);
    const account = state.account;
    if (!local || !account) return;
    setStatus('loading');
    setError(undefined);
    try {
      const client = getSupabase();
      const mine = state.memberships.find((m) => m.propertyId === homeId && m.accountId === account.id);
      await registerHome(client, local, mine?.relationship ?? 'owner');
      const server = await fetchHome(client, homeId);
      useStore.getState().applyServerHome(server);
      setStatus('ready');
    } catch (err) {
      setError(err instanceof HouseholdError ? err.message : 'Could not reach Dwella.');
      setStatus('error');
    }
  }, [enabled, homeId, sample]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { status, error, refresh };
}
