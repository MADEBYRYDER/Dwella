import type { EmailOtpType, SupabaseClient } from '@supabase/supabase-js';
import type { Account } from '../core/account';

/**
 * Email sign-in through Supabase Auth: an address, then a six-digit code.
 *
 * No passwords. A home record is something people come back to twice a year
 * for fifteen years, which is exactly the interval over which a password
 * becomes a reset email.
 *
 * The code arrives once an email service is connected to Supabase Auth
 * (decision D1). Until then the project uses Supabase's built-in mailer, whose
 * email can't be edited on the free plan and carries a sign-in link instead of
 * the code. So the code field also takes that link, pasted, and verifies the
 * token inside it. Either way the person proves they hold the inbox; neither
 * path opens a browser or needs a redirect back into the app.
 *
 * Everything here takes the client as a parameter so it can be tested
 * without a network.
 */

export const CODE_LENGTH = 6;

/** Accounts backed by Supabase carry their people-row id (`per_…`); device-only accounts do not. */
export function isSupabaseAccountId(id: string | undefined): boolean {
  return typeof id === 'string' && id.startsWith('per_');
}

/** A friendly message for the screen. Never the raw server text. */
export class EmailSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmailSignInError';
  }
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isPlausibleEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

/**
 * The part before the @, as a first guess at a name. Better than "You", and
 * one the person can change without ever having been asked for it.
 */
export function guessDisplayName(email: string): string {
  return (
    normaliseEmail(email)
      .split('@')[0]!
      .replace(/[._-]+/g, ' ')
      .trim()
      .replace(/\b\p{Ll}/gu, (c) => c.toUpperCase()) || 'You'
  );
}

const LINK_TYPES: readonly EmailOtpType[] = ['magiclink', 'signup', 'email'];

/**
 * The token inside a pasted Supabase sign-in link
 * (`https://<project>.supabase.co/auth/v1/verify?token=…&type=magiclink&…`).
 * Undefined for anything else.
 */
export function parseSignInLink(text: string): { tokenHash: string; type: EmailOtpType } | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return undefined;
  if (!url.pathname.endsWith('/auth/v1/verify')) return undefined;
  const tokenHash = url.searchParams.get('token');
  const type = url.searchParams.get('type') as EmailOtpType | null;
  if (!tokenHash || !/^[A-Za-z0-9_-]{8,}$/.test(tokenHash)) return undefined;
  if (!type || !LINK_TYPES.includes(type)) return undefined;
  return { tokenHash, type };
}

/** What the person typed or pasted into the code field. */
export type CodeInput =
  | { kind: 'code'; code: string }
  | { kind: 'link'; tokenHash: string; type: EmailOtpType }
  | { kind: 'incomplete' };

export function readCodeInput(text: string): CodeInput {
  const link = parseSignInLink(text);
  if (link) return { kind: 'link', ...link };
  const digits = text.replace(/\D/g, '');
  if (digits.length === CODE_LENGTH && !/[a-z]/i.test(text)) return { kind: 'code', code: digits };
  return { kind: 'incomplete' };
}

interface AuthErrorLike {
  name?: string;
  code?: string;
  status?: number;
  message?: string;
}

export function friendlyAuthMessage(error: AuthErrorLike, fallback: string): string {
  switch (error.code) {
    case 'over_email_send_rate_limit':
      return 'Too many codes have been sent to this address. Wait a while, then ask for a new one.';
    case 'over_request_rate_limit':
      return 'Too many tries from this device. Wait a few minutes and try again.';
    case 'otp_expired':
      return 'That code has expired or was already used. Ask for a new one.';
    case 'otp_disabled':
    case 'signup_disabled':
    case 'email_provider_disabled':
      return 'Email sign-in is turned off right now.';
    case 'email_address_invalid':
      return 'That email address can’t receive a code. Check it and try again.';
    case 'email_address_not_authorized':
      return 'This test setup can only email members of the Dwella team.';
    default:
      break;
  }
  if (error.status === 429) return 'Too many tries. Wait a few minutes and try again.';
  if (error.name === 'AuthRetryableFetchError' || error.status === 0) {
    return 'Could not reach Dwella. Check your connection and try again.';
  }
  return fallback;
}

/** Emails a sign-in code. Creates the login on first use. */
export async function requestEmailCode(client: SupabaseClient, email: string): Promise<void> {
  const address = normaliseEmail(email);
  const { error } = await client.auth.signInWithOtp({
    email: address,
    options: {
      shouldCreateUser: true,
      // Names the people row the database creates for a new login.
      data: { full_name: guessDisplayName(address) },
    },
  });
  if (error) throw new EmailSignInError(friendlyAuthMessage(error, 'Could not send a code. Try again.'));
}

/** Checks the code (or pasted link) and starts the session. */
export async function verifyEmailCode(client: SupabaseClient, email: string, input: string): Promise<void> {
  const parsed = readCodeInput(input);
  if (parsed.kind === 'incomplete') {
    throw new EmailSignInError(`Enter the ${CODE_LENGTH}-digit code from the email.`);
  }
  const { data, error } =
    parsed.kind === 'code'
      ? await client.auth.verifyOtp({ email: normaliseEmail(email), token: parsed.code, type: 'email' })
      : await client.auth.verifyOtp({ token_hash: parsed.tokenHash, type: parsed.type });
  if (error) {
    throw new EmailSignInError(
      friendlyAuthMessage(error, parsed.kind === 'code' ? 'That code is not right.' : 'That link did not work. Ask for a new one.'),
    );
  }
  if (!data.session) throw new EmailSignInError('That did not sign you in. Ask for a new code.');
}

/**
 * The signed-in person, as the app's Account: their shared people row, made
 * or linked by the database when the login was verified (an invited household
 * member lands on the row the invitation already made).
 */
export async function loadSignedInAccount(client: SupabaseClient): Promise<Account> {
  const { data: userData, error: userError } = await client.auth.getUser();
  const user = userData.user;
  if (userError || !user) throw new EmailSignInError('You are not signed in.');

  const { data: person } = await client
    .from('people')
    .select('id, email, display_name, phone, created_at')
    .eq('auth_user_id', user.id)
    .maybeSingle();

  const email = person?.email ?? user.email ?? undefined;
  return {
    id: person?.id ?? user.id,
    email,
    displayName: person?.display_name ?? guessDisplayName(email ?? ''),
    phone: person?.phone ?? undefined,
    createdAt: person?.created_at ?? user.created_at,
  };
}
