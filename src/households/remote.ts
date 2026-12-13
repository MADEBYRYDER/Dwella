import type { SupabaseClient } from '@supabase/supabase-js';
import type { Membership, OwnershipPeriod, PropertyType, Relationship, Role } from '../core/account';
import type { Home, ISODate, PostalAddress } from '../core/types';

/**
 * Homes, households and transfers on Supabase (step 5 of docs/SUPABASE-PLAN.md).
 *
 * Every change goes through one Postgres function, which checks permission
 * itself and runs as one transaction: create_home, create_invitation,
 * accept_invitation, set_member_role, remove_member, create_transfer,
 * accept_transfer. Reads go straight to the tables, under row-level security.
 *
 * The record itself (equipment, history, documents) still lives on the phone
 * until sync arrives in step 6. What crosses here is the home, who is on it,
 * and who has owned it.
 *
 * Everything takes the client as a parameter so it can be tested without a
 * network.
 */

/** The sample home is a demonstration. It never goes to the server. */
export const SAMPLE_PUBLIC_ID = 'DW-829173';
export function isSampleHome(home: Pick<Home, 'publicId'>): boolean {
  return home.publicId === SAMPLE_PUBLIC_ID;
}

export class HouseholdError extends Error {
  /** The function's own SQLSTATE (DW401, DW403, DW404, DW409, DW410, DW422) when there is one. */
  readonly code?: string;
  /** `home_exists` when the address is already registered. */
  readonly hint?: string;
  constructor(message: string, code?: string, hint?: string) {
    super(message);
    this.name = 'HouseholdError';
    this.code = code;
    this.hint = hint;
  }
}

interface PostgrestErrorLike {
  code?: string;
  message?: string;
  details?: string | null;
  hint?: string | null;
}

/**
 * The functions word their own errors for people (DW…); anything else is a
 * fault the person can't act on, so it gets a plain sentence instead.
 */
export function toHouseholdError(error: PostgrestErrorLike, fallback: string): HouseholdError {
  if (error.code && /^DW\d{3}$/.test(error.code) && error.message) {
    const message = error.details ? `${error.message} ${error.details}` : error.message;
    return new HouseholdError(message, error.code, error.hint ?? undefined);
  }
  if (error.message && /fetch|network/i.test(error.message)) {
    return new HouseholdError('Could not reach Dwella. Check your connection and try again.');
  }
  return new HouseholdError(fallback, error.code);
}

/** Codes are 12 characters; people may type them with spaces, dashes or lower case. */
export function looksLikeCode(text: string): boolean {
  return text.replace(/[^0-9a-z]/gi, '').length === 12;
}

/* -------------------------------------------------------------------------
 * Rows to the app's types
 * ---------------------------------------------------------------------- */

export interface HomeRow {
  id: string;
  public_id: string;
  property_type: string;
  address_line1: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  year_built: number | null;
  square_feet: number | null;
  climate: string;
  tenure: number;
  created_at: string;
}

export interface HomePrivateRow {
  nickname: string | null;
  mailing_address: PostalAddress | null;
}

export interface MembershipRow {
  id: string;
  home_id: string;
  person_id: string;
  role: string;
  relationship: string | null;
  display_name: string;
  billing_admin: boolean;
  expires_at: string | null;
  pending: boolean;
  added_by: string | null;
  added_at: string;
}

export interface OwnershipRow {
  id: string;
  home_id: string;
  person_id: string | null;
  owner_label: string;
  started_on: string;
  ended_on: string | null;
}

export function homeFromRows(row: HomeRow, priv: HomePrivateRow | null | undefined, ownedSince?: ISODate): Home {
  return {
    id: row.id,
    publicId: row.public_id,
    propertyType: row.property_type as PropertyType,
    nickname: priv?.nickname || row.address_line1 || 'Home',
    addressLine1: row.address_line1 ?? undefined,
    city: row.city ?? undefined,
    state: row.state ?? undefined,
    postalCode: row.postal_code ?? undefined,
    yearBuilt: row.year_built ?? undefined,
    squareFeet: row.square_feet ?? undefined,
    climate: row.climate as Home['climate'],
    mailingAddress: priv?.mailing_address ?? undefined,
    ownedSince,
    createdAt: row.created_at,
  };
}

export function membershipFromRow(row: MembershipRow): Membership {
  return {
    id: row.id,
    accountId: row.person_id,
    propertyId: row.home_id,
    role: row.role as Role,
    relationship: (row.relationship ?? undefined) as Relationship | undefined,
    displayName: row.display_name,
    addedAt: row.added_at,
    addedBy: row.added_by ?? undefined,
    billingAdmin: row.billing_admin || undefined,
    expiresAt: row.expires_at ?? undefined,
    pending: row.pending || undefined,
  };
}

export function ownershipFromRow(row: OwnershipRow): OwnershipPeriod {
  return {
    id: row.id,
    propertyId: row.home_id,
    accountId: row.person_id ?? undefined,
    ownerLabel: row.owner_label,
    startedOn: row.started_on,
    endedOn: row.ended_on ?? undefined,
  };
}

/* -------------------------------------------------------------------------
 * Calls
 * ---------------------------------------------------------------------- */

/**
 * Registers a phone-made home on the server, keeping its id. Safe to repeat.
 * Returns the public id the server holds, which differs from the phone's only
 * when the phone's random one was already taken.
 */
export async function registerHome(
  client: SupabaseClient,
  home: Home,
  relationship: Relationship = 'owner',
): Promise<{ publicId: string }> {
  if (isSampleHome(home)) throw new HouseholdError('The sample home stays on this device.');
  const { data, error } = await client.rpc('create_home', {
    p_id: home.id,
    p_public_id: home.publicId,
    p_property_type: home.propertyType,
    p_nickname: home.nickname,
    p_address_line1: home.addressLine1 ?? null,
    p_city: home.city ?? null,
    p_state: home.state ?? null,
    p_postal_code: home.postalCode ?? null,
    p_year_built: home.yearBuilt ?? null,
    p_square_feet: home.squareFeet ?? null,
    p_climate: home.climate,
    p_relationship: relationship,
    p_owned_since: home.ownedSince ?? null,
    p_mailing_address: home.mailingAddress ?? null,
  });
  if (error) throw toHouseholdError(error, 'Could not set this home up for sharing. Try again.');
  return { publicId: (data as HomeRow).public_id };
}

/** The home as the server holds it, with its household and ownership history. */
export async function fetchHome(
  client: SupabaseClient,
  homeId: string,
): Promise<{ home: Home; memberships: Membership[]; ownership: OwnershipPeriod[] }> {
  const [homeRes, privRes, memRes, ownRes] = await Promise.all([
    client.from('homes').select('*').eq('id', homeId).maybeSingle(),
    client.from('home_private').select('nickname, mailing_address').eq('home_id', homeId).maybeSingle(),
    client.from('memberships').select('*').eq('home_id', homeId),
    client.from('ownership_periods').select('*').eq('home_id', homeId),
  ]);
  const error = homeRes.error ?? privRes.error ?? memRes.error ?? ownRes.error;
  if (error) throw toHouseholdError(error, 'Could not load this home.');
  if (!homeRes.data) throw new HouseholdError('You no longer have access to this home.', 'DW403');

  const ownership = ((ownRes.data ?? []) as OwnershipRow[]).map(ownershipFromRow);
  const open = ownership.find((p) => !p.endedOn);
  return {
    home: homeFromRows(homeRes.data as HomeRow, privRes.data as HomePrivateRow | null, open?.startedOn),
    memberships: ((memRes.data ?? []) as MembershipRow[]).map(membershipFromRow),
    ownership,
  };
}

export async function inviteMember(
  client: SupabaseClient,
  homeId: string,
  input: { email: string; displayName: string; role: Role; expiresAt?: string },
): Promise<{ code: string; membershipId: string; expiresAt: string }> {
  const { data, error } = await client.rpc('create_invitation', {
    p_home_id: homeId,
    p_email: input.email.trim(),
    p_display_name: input.displayName.trim(),
    p_role: input.role,
    p_expires_at: input.expiresAt ?? null,
  });
  if (error) throw toHouseholdError(error, 'Could not invite them. Try again.');
  const row = (data as { code: string; membership_id: string; expires_at: string }[])[0];
  if (!row) throw new HouseholdError('Could not invite them. Try again.');
  return { code: row.code, membershipId: row.membership_id, expiresAt: row.expires_at };
}

export async function changeMemberRole(client: SupabaseClient, membershipId: string, role: Role): Promise<void> {
  const { error } = await client.rpc('set_member_role', { p_membership_id: membershipId, p_role: role });
  if (error) throw toHouseholdError(error, 'Could not change their role. Try again.');
}

export async function removeMemberRemote(client: SupabaseClient, membershipId: string): Promise<void> {
  const { error } = await client.rpc('remove_member', { p_membership_id: membershipId });
  if (error) throw toHouseholdError(error, 'Could not remove them. Try again.');
}

export async function offerTransfer(
  client: SupabaseClient,
  homeId: string,
  toEmail: string,
  effectiveOn: ISODate,
): Promise<{ code: string; expiresAt: string }> {
  const { data, error } = await client.rpc('create_transfer', {
    p_home_id: homeId,
    p_to_email: toEmail.trim(),
    p_effective_on: effectiveOn,
  });
  if (error) throw toHouseholdError(error, 'Could not start the transfer. Try again.');
  const row = (data as { code: string; expires_at: string }[])[0];
  if (!row) throw new HouseholdError('Could not start the transfer. Try again.');
  return { code: row.code, expiresAt: row.expires_at };
}

/**
 * Redeems an invitation or transfer code. The two kinds look the same to the
 * person holding one, so an invitation is tried first and a transfer second.
 */
export async function redeemCode(
  client: SupabaseClient,
  code: string,
): Promise<{ homeId: string; kind: 'invitation' | 'transfer' }> {
  const invitation = await client.rpc('accept_invitation', { p_code: code });
  if (!invitation.error) {
    const row = (invitation.data as { home_id: string }[])[0];
    if (row) return { homeId: row.home_id, kind: 'invitation' };
  } else if (invitation.error.code !== 'DW404') {
    throw toHouseholdError(invitation.error, 'That code did not work. Try again.');
  }

  const transfer = await client.rpc('accept_transfer', { p_code: code });
  if (transfer.error) throw toHouseholdError(transfer.error, 'That code did not work. Try again.');
  return { homeId: (transfer.data as HomeRow).id, kind: 'transfer' };
}
