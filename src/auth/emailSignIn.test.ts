import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import {
  EmailSignInError,
  friendlyAuthMessage,
  guessDisplayName,
  isSupabaseAccountId,
  loadSignedInAccount,
  parseSignInLink,
  readCodeInput,
  requestEmailCode,
  verifyEmailCode,
} from './emailSignIn';

const LINK =
  'https://waqsudctbswqzwjrxwfs.supabase.co/auth/v1/verify?token=pkce_3f2a9b8c7d6e5f40&type=magiclink&redirect_to=http://localhost:3000';

function fakeClient(overrides: {
  signInWithOtp?: ReturnType<typeof vi.fn>;
  verifyOtp?: ReturnType<typeof vi.fn>;
  getUser?: ReturnType<typeof vi.fn>;
  person?: Record<string, unknown> | null;
}) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    maybeSingle: vi.fn(async () => ({ data: overrides.person ?? null, error: null })),
  };
  const client = {
    auth: {
      signInWithOtp: overrides.signInWithOtp ?? vi.fn(async () => ({ data: {}, error: null })),
      verifyOtp:
        overrides.verifyOtp ?? vi.fn(async () => ({ data: { session: { access_token: 't' } }, error: null })),
      getUser:
        overrides.getUser ??
        vi.fn(async () => ({
          data: { user: { id: 'uid-1', email: 'sam.rivera@example.com', created_at: '2026-12-11T00:00:00Z' } },
          error: null,
        })),
    },
    from: vi.fn(() => query),
  };
  return { client: client as unknown as SupabaseClient, raw: client, query };
}

describe('reading the code field', () => {
  it('takes six digits, with spaces or dashes', () => {
    expect(readCodeInput('123456')).toEqual({ kind: 'code', code: '123456' });
    expect(readCodeInput('123 456')).toEqual({ kind: 'code', code: '123456' });
    expect(readCodeInput('123-456')).toEqual({ kind: 'code', code: '123456' });
  });

  it('waits for a full code', () => {
    expect(readCodeInput('12345')).toEqual({ kind: 'incomplete' });
    expect(readCodeInput('')).toEqual({ kind: 'incomplete' });
    expect(readCodeInput('1234567')).toEqual({ kind: 'incomplete' });
  });

  it('takes a pasted Supabase sign-in link', () => {
    expect(readCodeInput(`  ${LINK}  `)).toEqual({ kind: 'link', tokenHash: 'pkce_3f2a9b8c7d6e5f40', type: 'magiclink' });
    expect(parseSignInLink(LINK.replace('magiclink', 'signup'))?.type).toBe('signup');
  });

  it('refuses links that are not sign-in links', () => {
    expect(parseSignInLink('https://example.com/?token=abcdefgh123&type=magiclink')).toBeUndefined();
    expect(parseSignInLink(LINK.replace('https:', 'http:'))).toBeUndefined();
    expect(parseSignInLink(LINK.replace('type=magiclink', 'type=recovery'))).toBeUndefined();
    expect(parseSignInLink(LINK.replace('token=pkce_3f2a9b8c7d6e5f40', 'token='))).toBeUndefined();
    expect(parseSignInLink('not a link')).toBeUndefined();
  });
});

describe('asking for a code', () => {
  it('sends the cleaned address and names the new login', async () => {
    const { client, raw } = fakeClient({});
    await requestEmailCode(client, '  Sam.Rivera@Example.com ');
    expect(raw.auth.signInWithOtp).toHaveBeenCalledWith({
      email: 'sam.rivera@example.com',
      options: { shouldCreateUser: true, data: { full_name: 'Sam Rivera' } },
    });
  });

  it('turns a rate limit into a plain sentence', async () => {
    const { client } = fakeClient({
      signInWithOtp: vi.fn(async () => ({
        data: {},
        error: { name: 'AuthApiError', code: 'over_email_send_rate_limit', status: 429, message: 'email rate limit exceeded' },
      })),
    });
    await expect(requestEmailCode(client, 'sam@example.com')).rejects.toThrow(/Too many codes/);
  });
});

describe('checking the code', () => {
  it('verifies six digits against the address', async () => {
    const { client, raw } = fakeClient({});
    await verifyEmailCode(client, 'Sam@Example.com', '123456');
    expect(raw.auth.verifyOtp).toHaveBeenCalledWith({ email: 'sam@example.com', token: '123456', type: 'email' });
  });

  it('verifies a pasted link by its token', async () => {
    const { client, raw } = fakeClient({});
    await verifyEmailCode(client, 'sam@example.com', LINK);
    expect(raw.auth.verifyOtp).toHaveBeenCalledWith({ token_hash: 'pkce_3f2a9b8c7d6e5f40', type: 'magiclink' });
  });

  it('refuses an incomplete code without calling the server', async () => {
    const { client, raw } = fakeClient({});
    await expect(verifyEmailCode(client, 'sam@example.com', '123')).rejects.toBeInstanceOf(EmailSignInError);
    expect(raw.auth.verifyOtp).not.toHaveBeenCalled();
  });

  it('explains an expired or wrong code', async () => {
    const { client } = fakeClient({
      verifyOtp: vi.fn(async () => ({
        data: { session: null, user: null },
        error: { name: 'AuthApiError', code: 'otp_expired', status: 403, message: 'Token has expired or is invalid' },
      })),
    });
    await expect(verifyEmailCode(client, 'sam@example.com', '123456')).rejects.toThrow(/expired or was already used/);
  });
});

describe('the signed-in account', () => {
  it('is the shared people row', async () => {
    const { client, raw, query } = fakeClient({
      person: { id: 'per_abc', email: 'sam.rivera@example.com', display_name: 'Sam', phone: null, created_at: '2026-01-01T00:00:00Z' },
    });
    await expect(loadSignedInAccount(client)).resolves.toEqual({
      id: 'per_abc',
      email: 'sam.rivera@example.com',
      displayName: 'Sam',
      phone: undefined,
      createdAt: '2026-01-01T00:00:00Z',
    });
    expect(raw.from).toHaveBeenCalledWith('people');
    expect(query.eq).toHaveBeenCalledWith('auth_user_id', 'uid-1');
    expect(isSupabaseAccountId('per_abc')).toBe(true);
  });

  it('falls back to the login when no people row is readable', async () => {
    const { client } = fakeClient({ person: null });
    const account = await loadSignedInAccount(client);
    expect(account.id).toBe('uid-1');
    expect(account.displayName).toBe('Sam Rivera');
  });

  it('refuses when nobody is signed in', async () => {
    const { client } = fakeClient({ getUser: vi.fn(async () => ({ data: { user: null }, error: null })) });
    await expect(loadSignedInAccount(client)).rejects.toBeInstanceOf(EmailSignInError);
  });
});

describe('messages', () => {
  it('never shows the raw server text', () => {
    expect(friendlyAuthMessage({ message: 'pq: something internal' }, 'Fallback.')).toBe('Fallback.');
    expect(friendlyAuthMessage({ name: 'AuthRetryableFetchError', status: 0 }, 'Fallback.')).toMatch(/Could not reach/);
    expect(guessDisplayName('j_doe-smith@x.io')).toBe('J Doe Smith');
  });
});
