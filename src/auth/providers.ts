/**
 * Sign in with Apple and Google.
 *
 * Deliberately not faked. Both need native modules, an Apple developer team and
 * Google OAuth clients, which come in step 4b of docs/SUPABASE-PLAN.md. A button
 * that silently produced a signed-in state would make the whole sign-in flow
 * untrustworthy to test against.
 */
export type IdentityProvider = 'apple' | 'google';

export function providerAvailable(_provider: IdentityProvider): boolean {
  return false;
}

export const PROVIDER_UNAVAILABLE: Record<IdentityProvider, string> = {
  apple:
    'Sign in with Apple is not set up in this build yet. Continue with email: it creates the same account.',
  google:
    'Google sign-in is not set up in this build yet. Continue with email: it creates the same account.',
};
