-- Homes, invitations, roles and transfers through the step 5 functions,
-- called as the signed-in people who would call them from the app.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

/* ---- Fixture ---- */
create function pg_temp.make_login(p_email text) returns uuid language plpgsql as $f$
declare v uuid := gen_random_uuid();
begin
  insert into auth.users (instance_id, id, aud, role, email, email_confirmed_at, raw_user_meta_data, created_at, updated_at)
  values ('00000000-0000-0000-0000-000000000000', v, 'authenticated', 'authenticated', p_email, now(),
          jsonb_build_object('full_name', initcap(split_part(p_email, '@', 1))), now(), now());
  return v;
end
$f$;

create function pg_temp.act_as(p_email text) returns void language plpgsql as $f$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', (select id from auth.users where email = p_email), 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end
$f$;

select pg_temp.make_login(e || '@dwella.test')
from unnest(array['owner', 'partner', 'admin', 'buyer', 'stranger', 'renter']) as e;

-- Codes handed from one person to another during the test.
create temp table codes (k text primary key, v text);
grant all on codes to public;
/* ---- end of fixture ---- */

/* ---------------- create_home ---------------- */

select pg_temp.act_as('owner@dwella.test');
select results_eq(
  $$ select public_id from public.create_home('home_h1', 'DW-555001', 'primary', 'Marsh Point',
       '412 Marsh Point Lane', 'Mount Pleasant', 'SC', '29464', 1998, 2400, 'coastal', 'owner', '2019-05-01') $$,
  $$ values ('DW-555001') $$,
  'an owner registers the phone''s home with its own id and public id');
select results_eq($$ select id from public.homes $$, $$ values ('home_h1') $$, 'the owner can read it');
select results_eq($$ select role, relationship, pending from public.memberships $$,
  $$ values ('owner', 'owner', false) $$, 'as its owner');
select results_eq($$ select started_on, ended_on from public.ownership_periods $$,
  $$ values ('2019-05-01'::date, null::date) $$, 'with an ownership period from the date they gave');
select results_eq($$ select nickname from public.home_private $$, $$ values ('Marsh Point') $$,
  'and their own name for it, kept privately');
select lives_ok($$ select public.create_home('home_h1', 'DW-555001', 'primary', 'Marsh Point',
       '412 Marsh Point Lane', 'Mount Pleasant', 'SC', '29464') $$,
  'registering the same home again is harmless (a retry)');
select is((select count(*)::int from public.memberships), 1, '…and adds nothing');
select throws_ok($$ insert into public.memberships (home_id, person_id, role) values ('home_h1', 'per_x', 'owner') $$,
  '42501', null, 'memberships cannot be written directly');
reset role;

select pg_temp.act_as('stranger@dwella.test');
select throws_ok($$ select public.create_home('home_dup', null, 'primary', null, '412 marsh point ln.', null, null, '29464-1234') $$,
  'DW409', null, 'one building, one record: the same address cannot be registered twice');
select throws_ok($$ select public.create_home('home_h1', null, 'primary', null, '1 Other Street', null, null, '29401') $$,
  'DW409', null, 'nobody can take over a home id that exists');
select isnt((select public_id from public.create_home('home_s1', 'DW-555001', 'primary', null, '9 Cypress Row', null, null, '29485')),
  'DW-555001', 'a public id already in use is replaced with a new one');
reset role;

select pg_temp.act_as('renter@dwella.test');
select results_eq(
  $$ select h.id from public.create_home('home_r1', null, 'rental', null, '77 King Street', 'Charleston', 'SC', '29401',
       null, null, 'temperate', 'manager') h $$,
  $$ values ('home_r1') $$, 'a property manager can set up a record');
select results_eq($$ select role from public.memberships where home_id = 'home_r1' $$, $$ values ('admin') $$,
  '…as its admin, not its owner');
select is_empty($$ select * from public.ownership_periods where home_id = 'home_r1' $$,
  '…with no ownership period, since they do not own it');
select throws_ok($$ select * from public.create_transfer('home_r1', 'buyer@dwella.test', '2027-01-01') $$,
  'DW403', null, 'a manager cannot sell the building they look after');
reset role;

set local role anon;
select throws_ok($$ select public.create_home('home_anon') $$, '42501', null, 'signed-out callers cannot create homes');
reset role;

/* ---------------- Invitations ---------------- */

select pg_temp.act_as('owner@dwella.test');
insert into codes select 'partner', code from public.create_invitation('home_h1', 'Partner@Dwella.test', 'Partner', 'member');
insert into codes select 'admin', code from public.create_invitation('home_h1', 'admin@dwella.test', 'Admin', 'admin');
insert into codes select 'newbie', code from public.create_invitation('home_h1', 'newbie@dwella.test', 'Newbie', 'viewer');
select ok((select v from codes where k = 'partner') ~ '^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$',
  'an invitation code looks like XXXX-XXXX-XXXX');
select is((select count(*)::int from public.memberships where pending), 3, 'invited people show as pending members');
select throws_ok($$ select * from public.create_invitation('home_h1', 'partner@dwella.test', 'Again', 'member') $$,
  'DW409', null, 'the same person cannot be invited twice');
select throws_ok($$ select * from public.create_invitation('home_h1', 'x@dwella.test', 'X', 'owner') $$,
  'DW422', null, 'nobody is invited as an owner');
reset role;

select is((select count(*)::int from public.notifications n join public.people p on p.id = n.person_id
           where p.email = 'partner@dwella.test' and n.template = 'invitation'
             and n.data->>'code' = (select v from codes where k = 'partner')
             and n.data->>'home_public_id' = 'DW-555001'), 1,
  'the invitation email is queued with the code');
select results_eq($$ select auth_user_id is null from public.people where email = 'newbie@dwella.test' $$,
  $$ values (true) $$, 'someone with no login yet gets a people row waiting for them');
select is(encode(sha256(convert_to('X', 'UTF8')), 'hex') <> (select token_hash from public.invitations limit 1), true,
  'codes are stored hashed');
select is((select count(*)::int from public.invitations where token_hash ~ '^[0-9A-Z-]{14}$'), 0,
  'no code is stored as itself');

select pg_temp.act_as('stranger@dwella.test');
select throws_ok(format('select * from public.accept_invitation(%L)', (select v from codes where k = 'partner')),
  'DW403', null, 'a code sent to someone else does not work for you');
select throws_ok($$ select * from public.accept_invitation('0000-0000-0000') $$, 'DW404', null, 'a wrong code is refused');
reset role;

select pg_temp.act_as('partner@dwella.test');
select is_empty($$ select * from public.homes $$, 'before accepting, the invitee cannot read the home');
select results_eq(format('select home_id from public.accept_invitation(%L)', lower(replace((select v from codes where k = 'partner'), '-', ' '))),
  $$ values ('home_h1') $$, 'the invited address joins with the code, typed loosely');
select results_eq($$ select id from public.homes $$, $$ values ('home_h1') $$, 'and now reads the same home');
select results_eq($$ select role, pending from public.memberships where person_id = app.current_person_id() $$,
  $$ values ('member', false) $$, 'as an active member');
select throws_ok(format('select * from public.accept_invitation(%L)', (select v from codes where k = 'partner')),
  'DW410', null, 'a code works once');
select throws_ok($$ select * from public.create_invitation('home_h1', 'y@dwella.test', 'Y', 'viewer') $$,
  'DW403', null, 'a member cannot invite others');
reset role;

-- Someone who signs up after being invited lands on the row the invitation made.
select pg_temp.make_login('newbie@dwella.test');
select pg_temp.act_as('newbie@dwella.test');
select lives_ok(format('select * from public.accept_invitation(%L)', (select v from codes where k = 'newbie')),
  'a person invited before they had a login can join once signed in');
select results_eq($$ select role from public.memberships where person_id = app.current_person_id() $$,
  $$ values ('viewer') $$, '…on the membership the invitation made');
reset role;

-- An expired invitation is refused.
update public.invitations set expires_at = now() - interval '1 minute' where email = 'admin@dwella.test';
select pg_temp.act_as('admin@dwella.test');
select throws_ok(format('select * from public.accept_invitation(%L)', (select v from codes where k = 'admin')),
  'DW410', null, 'an expired invitation is refused');
reset role;
update public.invitations set expires_at = now() + interval '1 day' where email = 'admin@dwella.test';
select pg_temp.act_as('admin@dwella.test');
select lives_ok(format('select * from public.accept_invitation(%L)', (select v from codes where k = 'admin')),
  'the household admin joins');
reset role;

/* ---------------- Roles and removal ---------------- */

select pg_temp.act_as('admin@dwella.test');
select results_eq(
  $$ select role from public.set_member_role((select id from public.memberships where display_name = 'Partner'), 'viewer') $$,
  $$ values ('viewer') $$, 'an admin changes a member''s role');
select throws_ok(
  $$ select public.set_member_role((select id from public.memberships where role = 'owner'), 'viewer') $$,
  'DW403', null, 'an admin cannot demote an owner');
select throws_ok(
  $$ select public.remove_member((select id from public.memberships where role = 'owner')) $$,
  'DW403', null, 'an admin cannot remove an owner');
reset role;

select pg_temp.act_as('owner@dwella.test');
select throws_ok(
  $$ select public.set_member_role((select id from public.memberships where role = 'owner'), 'admin') $$,
  'DW409', null, 'the only owner cannot demote themselves');
select throws_ok(
  $$ select public.remove_member((select id from public.memberships where role = 'owner')) $$,
  'DW409', null, 'the only owner cannot be removed');
select throws_ok(
  $$ select public.set_member_role((select id from public.memberships where display_name = 'Partner'), 'owner') $$,
  'DW422', null, 'nobody is made an owner by a role change');
select results_eq(
  $$ select role, expires_at is not null from public.set_member_role((select id from public.memberships where display_name = 'Partner'), 'professional') $$,
  $$ values ('professional', true) $$, 'a professional''s access is given an end date');
insert into codes select 'pending', code from public.create_invitation('home_h1', 'later@dwella.test', 'Later', 'member');
select lives_ok($$ select public.remove_member((select id from public.memberships where display_name = 'Later')) $$,
  'an owner removes a pending member');
reset role;
select is((select count(*)::int from public.invitations where email = 'later@dwella.test'), 0,
  '…which also withdraws their invitation');

select pg_temp.act_as('stranger@dwella.test');
select throws_ok(
  $$ select public.remove_member((select id from public.memberships where home_id = 'home_s1')) $$,
  'DW409', null, 'the stranger is the only owner of their own home');
reset role;

/* ---------------- Transfers ---------------- */

select pg_temp.act_as('admin@dwella.test');
select throws_ok($$ select * from public.create_transfer('home_h1', 'buyer@dwella.test', '2026-12-20') $$,
  'DW403', null, 'a household admin cannot sell the home');
reset role;

select pg_temp.act_as('owner@dwella.test');
insert into codes select 'first_offer', code from public.create_transfer('home_h1', 'buyer@dwella.test', '2026-12-20');
insert into codes select 'buyer', code from public.create_transfer('home_h1', 'Buyer@dwella.test', '2026-12-20');
select throws_ok($$ select * from public.create_transfer('home_h1', 'owner@dwella.test', '2026-12-20') $$,
  'DW422', null, 'a home cannot be transferred to its own owner');
select is((select count(*)::int from public.homes where id = 'home_h1'), 1, 'until the buyer accepts, the seller keeps the home');
reset role;

select is((select count(*)::int from public.transfers where home_id = 'home_h1'), 1, 'a new offer replaces the open one');
select is((select count(*)::int from public.notifications n join public.people p on p.id = n.person_id
           where p.email = 'buyer@dwella.test' and n.template = 'transfer'
             and n.data->>'code' = (select v from codes where k = 'buyer')), 1,
  'the transfer email is queued with the code');

select pg_temp.act_as('buyer@dwella.test');
select is_empty($$ select * from public.homes $$, 'the buyer sees nothing of the home before accepting');
select results_eq($$ select to_email from public.transfers $$, $$ values ('buyer@dwella.test') $$,
  'but can see the offer made to them');
select throws_ok(format('select public.accept_transfer(%L)', (select v from codes where k = 'first_offer')),
  'DW404', null, 'a replaced offer''s code no longer works');
reset role;

select pg_temp.act_as('stranger@dwella.test');
select throws_ok(format('select public.accept_transfer(%L)', (select v from codes where k = 'buyer')),
  'DW403', null, 'a transfer code works only for the buyer''s address');
reset role;

select pg_temp.act_as('buyer@dwella.test');
select results_eq(format('select id, public_id, tenure from public.accept_transfer(%L)', (select v from codes where k = 'buyer')),
  $$ values ('home_h1', 'DW-555001', 2) $$,
  'the buyer receives the same home, with the same public id, in a new tenure');
select results_eq($$ select id from public.homes $$, $$ values ('home_h1') $$, 'the buyer can read it');
select results_eq($$ select role, relationship from public.memberships $$, $$ values ('owner', 'owner') $$,
  'the buyer is its only member, as owner');
select results_eq($$ select owner_label, started_on, ended_on from public.ownership_periods order by started_on $$,
  $$ values ('Owner', '2019-05-01'::date, '2026-12-20'::date), ('Buyer', '2026-12-20'::date, null::date) $$,
  'the seller''s ownership closes on the sale date and the buyer''s opens');
select is_empty($$ select nickname from public.home_private where nickname is not null $$,
  'the seller''s private name for the home is gone');
select throws_ok(format('select public.accept_transfer(%L)', (select v from codes where k = 'buyer')),
  'DW410', null, 'a transfer code works once');
reset role;

select is((select count(*)::int from public.home_private where home_id = 'home_h1'), 1,
  'only the buyer''s private row remains');

select pg_temp.act_as('owner@dwella.test');
select is_empty($$ select * from public.homes $$, 'the seller no longer reaches the home');
reset role;
select pg_temp.act_as('partner@dwella.test');
select is_empty($$ select * from public.homes $$, 'nor does the seller''s household');
reset role;

select * from finish();
rollback;
