import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import type { Home } from '../core/types';
import {
  HouseholdError,
  fetchHome,
  homeFromRows,
  inviteMember,
  isSampleHome,
  looksLikeCode,
  membershipFromRow,
  offerTransfer,
  ownershipFromRow,
  redeemCode,
  registerHome,
  toHouseholdError,
  type HomeRow,
} from './remote';

const HOME_ROW: HomeRow = {
  id: 'home_abc',
  public_id: 'DW-555001',
  property_type: 'primary',
  address_line1: '412 Marsh Point Lane',
  city: 'Mount Pleasant',
  state: 'SC',
  postal_code: '29464',
  year_built: 1998,
  square_feet: null,
  climate: 'coastal',
  tenure: 1,
  created_at: '2026-12-12T00:00:00Z',
};

const HOME: Home = {
  id: 'home_abc',
  publicId: 'DW-123456',
  propertyType: 'primary',
  nickname: 'Marsh Point',
  addressLine1: '412 Marsh Point Lane',
  postalCode: '29464',
  climate: 'coastal',
  ownedSince: '2019-05-01',
  createdAt: '2026-12-12T00:00:00Z',
};

type Result = { data: unknown; error: unknown };

function rpcClient(results: Record<string, Result | Result[]>) {
  const calls: { fn: string; args: unknown }[] = [];
  const queue = Object.fromEntries(
    Object.entries(results).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v]]),
  );
  const client = {
    rpc: vi.fn(async (fn: string, args: unknown) => {
      calls.push({ fn, args });
      const next = queue[fn]?.shift();
      if (!next) throw new Error(`unexpected rpc ${fn}`);
      return next;
    }),
  };
  return { client: client as unknown as SupabaseClient, calls };
}

describe('codes and the sample home', () => {
  it('recognises a 12-character code however it is typed', () => {
    expect(looksLikeCode('ABCD-EFGH-JKMN')).toBe(true);
    expect(looksLikeCode('abcd efgh jkmn')).toBe(true);
    expect(looksLikeCode('ABCD-EFGH')).toBe(false);
  });

  it('never registers the sample home', async () => {
    expect(isSampleHome({ publicId: 'DW-829173' })).toBe(true);
    const { client } = rpcClient({});
    await expect(registerHome(client, { ...HOME, publicId: 'DW-829173' })).rejects.toBeInstanceOf(HouseholdError);
    expect(client.rpc).not.toHaveBeenCalled();
  });
});

describe('errors', () => {
  it("passes on the database function's own wording", () => {
    const err = toHouseholdError(
      { code: 'DW409', message: 'This address already has a Dwella record.', details: 'Ask for an invitation.', hint: 'home_exists' },
      'Fallback.',
    );
    expect(err.message).toBe('This address already has a Dwella record. Ask for an invitation.');
    expect(err.code).toBe('DW409');
    expect(err.hint).toBe('home_exists');
  });

  it('hides anything else behind a plain sentence', () => {
    expect(toHouseholdError({ code: '42501', message: 'permission denied for table x' }, 'Fallback.').message).toBe('Fallback.');
    expect(toHouseholdError({ message: 'TypeError: Failed to fetch' }, 'Fallback.').message).toMatch(/Could not reach/);
  });
});

describe("rows to the app's types", () => {
  it("builds a Home, preferring the household's own name for it", () => {
    const home = homeFromRows(HOME_ROW, { nickname: 'Marsh Point', mailing_address: null }, '2019-05-01');
    expect(home).toMatchObject({ id: 'home_abc', publicId: 'DW-555001', nickname: 'Marsh Point', ownedSince: '2019-05-01' });
    expect(home.squareFeet).toBeUndefined();
    expect(homeFromRows(HOME_ROW, null).nickname).toBe('412 Marsh Point Lane');
  });

  it('maps a membership and an ownership period', () => {
    expect(
      membershipFromRow({
        id: 'mem_1', home_id: 'home_abc', person_id: 'per_1', role: 'member', relationship: null,
        display_name: 'Partner', billing_admin: false, expires_at: null, pending: true, added_by: 'per_0',
        added_at: '2026-12-12T00:00:00Z',
      }),
    ).toEqual({
      id: 'mem_1', accountId: 'per_1', propertyId: 'home_abc', role: 'member', relationship: undefined,
      displayName: 'Partner', addedAt: '2026-12-12T00:00:00Z', addedBy: 'per_0', billingAdmin: undefined,
      expiresAt: undefined, pending: true,
    });
    expect(
      ownershipFromRow({ id: 'own_1', home_id: 'home_abc', person_id: null, owner_label: 'Previous owner', started_on: '2012-03-01', ended_on: '2019-05-01' }),
    ).toEqual({ id: 'own_1', propertyId: 'home_abc', accountId: undefined, ownerLabel: 'Previous owner', startedOn: '2012-03-01', endedOn: '2019-05-01' });
  });
});

describe('calls', () => {
  it("registers a home with the phone's id and public id", async () => {
    const { client, calls } = rpcClient({ create_home: { data: HOME_ROW, error: null } });
    await expect(registerHome(client, HOME, 'owner')).resolves.toEqual({ publicId: 'DW-555001' });
    expect(calls[0]).toMatchObject({
      fn: 'create_home',
      args: { p_id: 'home_abc', p_public_id: 'DW-123456', p_nickname: 'Marsh Point', p_relationship: 'owner', p_owned_since: '2019-05-01' },
    });
  });

  it('invites by email and hands back the code', async () => {
    const { client, calls } = rpcClient({
      create_invitation: { data: [{ invitation_id: 'inv_1', membership_id: 'mem_2', code: 'ABCD-EFGH-JKMN', expires_at: 'x' }], error: null },
    });
    await expect(inviteMember(client, 'home_abc', { email: ' a@b.co ', displayName: ' Adrienne ', role: 'member' }))
      .resolves.toEqual({ code: 'ABCD-EFGH-JKMN', membershipId: 'mem_2', expiresAt: 'x' });
    expect(calls[0]!.args).toEqual({ p_home_id: 'home_abc', p_email: 'a@b.co', p_display_name: 'Adrienne', p_role: 'member', p_expires_at: null });
  });

  it('offers a transfer', async () => {
    const { client } = rpcClient({ create_transfer: { data: [{ transfer_id: 'x', code: 'WXYZ-0000-1111', expires_at: 'y' }], error: null } });
    await expect(offerTransfer(client, 'home_abc', 'buyer@b.co', '2026-12-20')).resolves.toEqual({ code: 'WXYZ-0000-1111', expiresAt: 'y' });
  });

  it('redeems an invitation code', async () => {
    const { client, calls } = rpcClient({ accept_invitation: { data: [{ home_id: 'home_abc', membership_id: 'm' }], error: null } });
    await expect(redeemCode(client, 'abcd-efgh-jkmn')).resolves.toEqual({ homeId: 'home_abc', kind: 'invitation' });
    expect(calls.map((c) => c.fn)).toEqual(['accept_invitation']);
  });

  it('falls through to a transfer when the code is not an invitation', async () => {
    const { client, calls } = rpcClient({
      accept_invitation: { data: null, error: { code: 'DW404', message: 'That code is not right.' } },
      accept_transfer: { data: HOME_ROW, error: null },
    });
    await expect(redeemCode(client, 'WXYZ-0000-1111')).resolves.toEqual({ homeId: 'home_abc', kind: 'transfer' });
    expect(calls.map((c) => c.fn)).toEqual(['accept_invitation', 'accept_transfer']);
  });

  it('stops at an invitation for someone else rather than trying it as a transfer', async () => {
    const { client, calls } = rpcClient({
      accept_invitation: { data: null, error: { code: 'DW403', message: 'That invitation was sent to a different email address.' } },
    });
    await expect(redeemCode(client, 'ABCD-EFGH-JKMN')).rejects.toThrow(/different email address/);
    expect(calls).toHaveLength(1);
  });
});

describe('fetching a home', () => {
  function tableClient(tables: Record<string, Result>) {
    return {
      from: vi.fn((table: string) => {
        const result = tables[table]!;
        const q = {
          select: vi.fn(() => q),
          eq: vi.fn(() => q),
          maybeSingle: vi.fn(async () => result),
          then: (resolve: (r: Result) => unknown) => Promise.resolve(result).then(resolve),
        };
        return q;
      }),
    } as unknown as SupabaseClient;
  }

  it('assembles the home, its household and its ownership', async () => {
    const client = tableClient({
      homes: { data: HOME_ROW, error: null },
      home_private: { data: { nickname: 'Marsh Point', mailing_address: null }, error: null },
      memberships: {
        data: [{ id: 'mem_1', home_id: 'home_abc', person_id: 'per_1', role: 'owner', relationship: 'owner', display_name: 'Owner',
                 billing_admin: false, expires_at: null, pending: false, added_by: null, added_at: 'x' }],
        error: null,
      },
      ownership_periods: {
        data: [{ id: 'own_1', home_id: 'home_abc', person_id: 'per_1', owner_label: 'Owner', started_on: '2019-05-01', ended_on: null }],
        error: null,
      },
    });
    const result = await fetchHome(client, 'home_abc');
    expect(result.home).toMatchObject({ publicId: 'DW-555001', nickname: 'Marsh Point', ownedSince: '2019-05-01' });
    expect(result.memberships.map((m) => m.role)).toEqual(['owner']);
    expect(result.ownership).toHaveLength(1);
  });

  it('says so when the home is no longer reachable', async () => {
    const client = tableClient({
      homes: { data: null, error: null },
      home_private: { data: null, error: null },
      memberships: { data: [], error: null },
      ownership_periods: { data: [], error: null },
    });
    await expect(fetchHome(client, 'home_abc')).rejects.toThrow(/no longer have access/);
  });
});
