-- Homes, households and transfers: the steps that must happen together.
--
-- Step 5 of docs/SUPABASE-PLAN.md. Each function is one transaction, checks
-- the caller's permission itself (app.can), and queues any email in
-- notifications. Memberships, ownership periods, invitations and transfers
-- have no write grants for signed-in people: these functions are the only way
-- to change them.
--
-- Errors carry their own SQLSTATE so the app can say something useful:
--   DW401 not signed in         DW403 not allowed
--   DW404 no such thing / code  DW409 conflicts (home exists, last owner, already a member)
--   DW410 expired or used       DW422 bad input
--
-- Invitation and transfer codes: 12 characters from Crockford's base32
-- (no I, L, O, U), shown as XXXX-XXXX-XXXX. About 60 bits, single use, tied to
-- one verified email address, and stored only as a SHA-256 hash. The code
-- itself goes back to the person who made it (to pass on by hand) and into the
-- queued email.

/* -------------------------------------------------------------------------
 * Codes
 * ---------------------------------------------------------------------- */

create function app.new_code() returns text
language plpgsql volatile set search_path = '' as $$
declare
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  bytes bytea := extensions.gen_random_bytes(12);
  out text := '';
begin
  for i in 0..11 loop
    out := out || substr(alphabet, (get_byte(bytes, i) % 32) + 1, 1);
  end loop;
  return out;
end
$$;

-- What a person typed, reduced to the stored form: upper case, separators
-- dropped, and the letters people confuse with digits read as the digits.
create function app.normalise_code(p_code text) returns text
language sql immutable set search_path = '' as $$
  select translate(regexp_replace(upper(coalesce(p_code, '')), '[^0-9A-Z]', '', 'g'), 'OIL', '011')
$$;

create function app.code_hash(p_code text) returns text
language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(app.normalise_code(p_code), 'UTF8')), 'hex')
$$;

create function app.format_code(p_code text) returns text
language sql immutable set search_path = '' as $$
  select substr(p_code, 1, 4) || '-' || substr(p_code, 5, 4) || '-' || substr(p_code, 9, 4)
$$;

create function app.require_person() returns text
language plpgsql stable security definer set search_path = '' as $$
declare v text := app.current_person_id();
begin
  if v is null then
    raise exception 'Sign in first.' using errcode = 'DW401';
  end if;
  return v;
end
$$;

-- The people row for an email, made (unlinked) if nobody has one yet. When
-- that person signs in, app.link_person_to_login links their login to it.
create function app.person_for_email(p_email text, p_name text) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_email text := lower(trim(p_email));
  v_id text;
begin
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or char_length(v_email) > 320 then
    raise exception 'That email address does not look right.' using errcode = 'DW422';
  end if;
  select id into v_id from public.people where email = v_email and deleted_at is null;
  if v_id is null then
    insert into public.people (email, display_name)
    values (v_email, coalesce(nullif(trim(p_name), ''), split_part(v_email, '@', 1)))
    returning id into v_id;
  end if;
  return v_id;
end
$$;

/* -------------------------------------------------------------------------
 * create_home
 * ---------------------------------------------------------------------- */

-- Registers a home the phone already made, keeping its id and, when free, its
-- public id. Adds the creator's membership, an ownership period (owners only)
-- and this household's private details. Calling it again for a home you
-- already belong to returns the stored home, so a retry is harmless.
-- The free subscription arrives with the subscriptions table in step 8.
create function public.create_home(
  p_id text,
  p_public_id text default null,
  p_property_type text default 'primary',
  p_nickname text default null,
  p_address_line1 text default null,
  p_city text default null,
  p_state text default null,
  p_postal_code text default null,
  p_year_built integer default null,
  p_square_feet integer default null,
  p_climate text default 'temperate',
  p_relationship text default 'owner',
  p_owned_since date default null,
  p_mailing_address jsonb default null
) returns public.homes
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_person text := app.require_person();
  v_name text;
  v_home public.homes;
  v_public_id text;
  v_existing text;
begin
  if p_id is null or p_id !~ '^[A-Za-z0-9_-]{4,64}$' then
    raise exception 'A home needs an id.' using errcode = 'DW422';
  end if;
  if p_relationship not in ('owner', 'renter', 'manager', 'household') then
    raise exception 'Unknown relationship %.', p_relationship using errcode = 'DW422';
  end if;

  select * into v_home from public.homes where id = p_id;
  if found then
    if exists (select 1 from public.memberships where home_id = p_id and person_id = v_person and not pending) then
      return v_home;
    end if;
    raise exception 'That home id is already taken.' using errcode = 'DW409';
  end if;

  -- One building, one record (decision D4).
  select public_id into v_existing from public.homes
  where address_key = app.address_key(p_address_line1, p_postal_code) and deleted_at is null;
  if v_existing is not null then
    raise exception 'This address already has a Dwella record.'
      using errcode = 'DW409', hint = 'home_exists',
            detail = 'Ask the people on it for an invitation, or use the transfer code from the seller.';
  end if;

  v_public_id := case
    when p_public_id ~ '^DW-[0-9]{6,}$' and not exists (select 1 from public.homes where public_id = p_public_id)
      then p_public_id
    else app.next_public_id()
  end;

  insert into public.homes (id, public_id, property_type, address_line1, city, state, postal_code,
                            year_built, square_feet, climate)
  values (p_id, v_public_id, coalesce(p_property_type, 'primary'), p_address_line1, p_city, p_state,
          p_postal_code, p_year_built, p_square_feet, coalesce(p_climate, 'temperate'))
  returning * into v_home;

  select display_name into v_name from public.people where id = v_person;

  insert into public.memberships (home_id, person_id, role, relationship, display_name, added_by)
  values (p_id, v_person, case when p_relationship = 'manager' then 'admin' else 'owner' end,
          p_relationship, v_name, v_person);

  if p_relationship = 'owner' then
    insert into public.ownership_periods (home_id, person_id, owner_label, started_on)
    values (p_id, v_person, v_name, coalesce(p_owned_since, current_date));
  end if;

  insert into public.home_private (home_id, tenure, nickname, mailing_address)
  values (p_id, v_home.tenure, p_nickname, p_mailing_address);

  return v_home;
end
$$;

/* -------------------------------------------------------------------------
 * Invitations
 * ---------------------------------------------------------------------- */

-- Invites someone by email. They appear on the household straight away as a
-- pending member; the returned code is what they enter to join.
create function public.create_invitation(
  p_home_id text,
  p_email text,
  p_display_name text,
  p_role text,
  p_expires_at timestamptz default null
) returns table (invitation_id text, membership_id text, code text, expires_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_person text := app.require_person();
  v_invitee text;
  v_code text := app.new_code();
  v_access_ends timestamptz := p_expires_at;
  v_invitation text;
  v_membership text;
  v_link_expires timestamptz := now() + interval '14 days';
  v_home record;
begin
  if not app.can(p_home_id, 'manage_members') then
    raise exception 'Your role on this home does not include adding people.' using errcode = 'DW403';
  end if;
  if p_role is null or p_role = 'owner' or not exists (select 1 from public.roles where role = p_role) then
    raise exception 'Owners are made by transfer, not invitation.' using errcode = 'DW422';
  end if;
  if coalesce(trim(p_display_name), '') = '' then
    raise exception 'A name is required.' using errcode = 'DW422';
  end if;
  -- A professional's access always ends; a month unless told otherwise.
  if p_role = 'professional' and v_access_ends is null then
    v_access_ends := now() + interval '30 days';
  end if;

  v_invitee := app.person_for_email(p_email, p_display_name);
  if exists (select 1 from public.memberships where home_id = p_home_id and person_id = v_invitee) then
    raise exception 'That person is already on this home.' using errcode = 'DW409';
  end if;

  insert into public.memberships (home_id, person_id, role, display_name, expires_at, pending, added_by)
  values (p_home_id, v_invitee, p_role, trim(p_display_name), v_access_ends, true, v_person)
  returning id into v_membership;

  insert into public.invitations (home_id, email, display_name, role, invited_by, token_hash, expires_at)
  values (p_home_id, lower(trim(p_email)), trim(p_display_name), p_role, v_person, app.code_hash(v_code), v_link_expires)
  returning id into v_invitation;

  select h.public_id, h.address_line1, h.city, (select display_name from public.people where id = v_person) as inviter
    into v_home from public.homes h where h.id = p_home_id;

  insert into public.notifications (person_id, channel, template, data)
  values (v_invitee, 'email', 'invitation', jsonb_build_object(
    'invitation_id', v_invitation, 'code', app.format_code(v_code), 'role', p_role,
    'home_public_id', v_home.public_id, 'address_line1', v_home.address_line1, 'city', v_home.city,
    'invited_by', v_home.inviter, 'expires_at', v_link_expires));

  return query select v_invitation, v_membership, app.format_code(v_code), v_link_expires;
end
$$;

-- Joins the home the code was sent for. Only the invited address may use it.
create function public.accept_invitation(p_code text)
returns table (home_id text, membership_id text)
language plpgsql volatile security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_person text := app.require_person();
  v_invitation public.invitations;
  v_membership text;
begin
  select * into v_invitation from public.invitations i where i.token_hash = app.code_hash(p_code) for update;
  if not found then
    raise exception 'That code is not right. Check it and try again.' using errcode = 'DW404';
  end if;
  if v_invitation.accepted_at is not null then
    raise exception 'That invitation has already been used.' using errcode = 'DW410';
  end if;
  if v_invitation.expires_at <= now() then
    raise exception 'That invitation has expired. Ask for a new one.' using errcode = 'DW410';
  end if;
  if v_invitation.email is distinct from app.current_email() then
    raise exception 'That invitation was sent to a different email address. Sign in with that one.'
      using errcode = 'DW403';
  end if;

  update public.memberships m set pending = false
  where m.home_id = v_invitation.home_id and m.person_id = v_person and m.pending
  returning m.id into v_membership;
  if v_membership is null then
    raise exception 'That invitation was withdrawn.' using errcode = 'DW410';
  end if;

  update public.invitations set accepted_at = now(), accepted_by = v_person where id = v_invitation.id;
  return query select v_invitation.home_id, v_membership;
end
$$;

/* -------------------------------------------------------------------------
 * Roles and removal, with the last-owner check (canRemoveMember)
 * ---------------------------------------------------------------------- */

create function public.set_member_role(p_membership_id text, p_role text)
returns public.memberships
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_target public.memberships;
begin
  perform app.require_person();
  select * into v_target from public.memberships where id = p_membership_id for update;
  if not found or not app.can(v_target.home_id, 'manage_members') then
    raise exception 'Your role on this home does not include changing who can do what.' using errcode = 'DW403';
  end if;
  if p_role is null or p_role = 'owner' or not exists (select 1 from public.roles where role = p_role) then
    raise exception 'Owners are made by transfer, not by changing a role.' using errcode = 'DW422';
  end if;
  if v_target.role = 'owner' then
    if not app.can(v_target.home_id, 'transfer_property') then
      raise exception 'Only an owner can change another owner''s role.' using errcode = 'DW403';
    end if;
    if (select count(*) from public.memberships where home_id = v_target.home_id and role = 'owner') <= 1 then
      raise exception 'This is the only owner. Make someone else an owner first, or transfer the home.'
        using errcode = 'DW409';
    end if;
  end if;

  update public.memberships
  set role = p_role,
      expires_at = case when p_role = 'professional' then coalesce(expires_at, now() + interval '30 days') else expires_at end
  where id = p_membership_id
  returning * into v_target;
  return v_target;
end
$$;

create function public.remove_member(p_membership_id text)
returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_target public.memberships;
  v_email text;
begin
  perform app.require_person();
  select * into v_target from public.memberships where id = p_membership_id for update;
  if not found or not app.can(v_target.home_id, 'manage_members') then
    raise exception 'Your role on this home does not include removing people.' using errcode = 'DW403';
  end if;
  if v_target.role = 'owner' then
    if not app.can(v_target.home_id, 'transfer_property') then
      raise exception 'Only an owner can remove another owner.' using errcode = 'DW403';
    end if;
    if (select count(*) from public.memberships where home_id = v_target.home_id and role = 'owner') <= 1 then
      raise exception 'This is the only owner. Make someone else an owner first, or transfer the home.'
        using errcode = 'DW409';
    end if;
  end if;

  -- Removing someone still pending also withdraws their invitation.
  select email into v_email from public.people where id = v_target.person_id;
  delete from public.invitations
  where home_id = v_target.home_id and email = v_email and accepted_at is null;
  delete from public.memberships where id = p_membership_id;
end
$$;

/* -------------------------------------------------------------------------
 * Transfers
 * ---------------------------------------------------------------------- */

-- Offers the home to a buyer's email. Nothing changes until they accept.
-- Only an owner whose relationship is owner may sell (canTransferProperty).
create function public.create_transfer(p_home_id text, p_to_email text, p_effective_on date)
returns table (transfer_id text, code text, expires_at timestamptz)
language plpgsql volatile security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_person text := app.require_person();
  v_buyer text;
  v_code text := app.new_code();
  v_transfer text;
  v_link_expires timestamptz := now() + interval '30 days';
  v_home record;
begin
  if not app.can(p_home_id, 'transfer_property')
     or not exists (select 1 from public.memberships
                    where home_id = p_home_id and person_id = v_person
                      and coalesce(relationship, 'owner') = 'owner') then
    raise exception 'Only an owner can transfer this home.' using errcode = 'DW403';
  end if;
  if p_effective_on is null then
    raise exception 'A sale date is required.' using errcode = 'DW422';
  end if;
  if lower(trim(p_to_email)) = app.current_email() then
    raise exception 'A home cannot be transferred to yourself.' using errcode = 'DW422';
  end if;

  v_buyer := app.person_for_email(p_to_email, null);

  -- One offer at a time: a new one replaces any still open.
  delete from public.transfers where home_id = p_home_id and accepted_at is null;

  insert into public.transfers (home_id, from_person_id, to_email, effective_on, token_hash, expires_at)
  values (p_home_id, v_person, lower(trim(p_to_email)), p_effective_on, app.code_hash(v_code), v_link_expires)
  returning id into v_transfer;

  select h.public_id, h.address_line1, h.city, (select display_name from public.people where id = v_person) as seller
    into v_home from public.homes h where h.id = p_home_id;

  insert into public.notifications (person_id, channel, template, data)
  values (v_buyer, 'email', 'transfer', jsonb_build_object(
    'transfer_id', v_transfer, 'code', app.format_code(v_code),
    'home_public_id', v_home.public_id, 'address_line1', v_home.address_line1, 'city', v_home.city,
    'from', v_home.seller, 'effective_on', p_effective_on, 'expires_at', v_link_expires));

  return query select v_transfer, app.format_code(v_code), v_link_expires;
end
$$;

-- The sale. Same home row, same public id; the seller's period closes, the
-- buyer's opens, the household is replaced by the buyer as owner, and the
-- tenure goes up so the seller's private rows, costs and notes stay behind.
create function public.accept_transfer(p_code text)
returns public.homes
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_person text := app.require_person();
  v_transfer public.transfers;
  v_name text;
  v_home public.homes;
  v_open public.ownership_periods;
begin
  select * into v_transfer from public.transfers t where t.token_hash = app.code_hash(p_code) for update;
  if not found then
    raise exception 'That code is not right. Check it and try again.' using errcode = 'DW404';
  end if;
  if v_transfer.accepted_at is not null then
    raise exception 'That transfer has already been completed.' using errcode = 'DW410';
  end if;
  if v_transfer.expires_at <= now() then
    raise exception 'That transfer has expired. Ask the seller for a new one.' using errcode = 'DW410';
  end if;
  if v_transfer.to_email is distinct from app.current_email() then
    raise exception 'That transfer was offered to a different email address. Sign in with that one.'
      using errcode = 'DW403';
  end if;

  select display_name into v_name from public.people where id = v_person;

  select * into v_open from public.ownership_periods
  where home_id = v_transfer.home_id and ended_on is null for update;
  if found then
    update public.ownership_periods
    set ended_on = greatest(v_transfer.effective_on, v_open.started_on)
    where id = v_open.id;
  end if;
  insert into public.ownership_periods (home_id, person_id, owner_label, started_on)
  values (v_transfer.home_id, v_person, v_name,
          greatest(v_transfer.effective_on, coalesce(v_open.started_on, v_transfer.effective_on)));

  delete from public.invitations where home_id = v_transfer.home_id and accepted_at is null;
  delete from public.memberships where home_id = v_transfer.home_id;
  insert into public.memberships (home_id, person_id, role, relationship, display_name, added_by)
  values (v_transfer.home_id, v_person, 'owner', 'owner', v_name, v_person);

  delete from public.home_private where home_id = v_transfer.home_id;
  update public.homes set tenure = tenure + 1 where id = v_transfer.home_id returning * into v_home;
  insert into public.home_private (home_id, tenure) values (v_home.id, v_home.tenure);

  update public.transfers set accepted_at = now(), accepted_by = v_person where id = v_transfer.id;
  return v_home;
end
$$;

/* -------------------------------------------------------------------------
 * Who may call what
 * ---------------------------------------------------------------------- */

revoke all on function app.new_code(), app.normalise_code(text), app.code_hash(text), app.format_code(text),
  app.require_person(), app.person_for_email(text, text) from public;

revoke all on function
  public.create_home(text, text, text, text, text, text, text, text, integer, integer, text, text, date, jsonb),
  public.create_invitation(text, text, text, text, timestamptz),
  public.accept_invitation(text),
  public.set_member_role(text, text),
  public.remove_member(text),
  public.create_transfer(text, text, date),
  public.accept_transfer(text)
  from public, anon;

grant execute on function
  public.create_home(text, text, text, text, text, text, text, text, integer, integer, text, text, date, jsonb),
  public.create_invitation(text, text, text, text, timestamptz),
  public.accept_invitation(text),
  public.set_member_role(text, text),
  public.remove_member(text),
  public.create_transfer(text, text, date),
  public.accept_transfer(text)
  to authenticated, service_role;
