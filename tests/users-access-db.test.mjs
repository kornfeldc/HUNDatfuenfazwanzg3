import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

let db;
const query = async (sql, params = []) => (await db.query(sql, params)).rows;
const as = async (role, email = '') => {
	await db.exec(`reset role; set role ${role};`);
	await query("select set_config('test.email', $1, false)", [email]);
};
const migration = (name) => readFile(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');
const denied = { code: '42501' };

before(async () => {
	db = new PGlite();
	// The policies and functions on public.users as they are in the live database.
	await db.exec(`
		create role anon; create role authenticated;
		create schema auth;
		create function auth.jwt() returns jsonb language sql stable as
		$$ select jsonb_build_object('email', current_setting('test.email', true)) $$;
		grant usage on schema auth to anon, authenticated;
		create table public.users (login varchar primary key, pw varchar, og integer, hash varchar, "useTop" boolean,
			theme varchar default 'system', admin boolean);
		create table public.person (id serial primary key, og integer, "firstName" varchar);
		create table public.history (id serial primary key, timestamp timestamptz default now(), "userEmail" text,
			action text, "entityType" text, "entityId" text, details text, og integer);
		create function public.is_admin() returns boolean language sql security definer as
		$$ select exists (select 1 from public.users where login = auth.jwt() ->> 'email' and admin = true) $$;
		create function public.get_my_og() returns numeric language sql security definer as
		$$ select og from public.users where login = auth.jwt() ->> 'email' $$;
		alter table public.users enable row level security;
		alter table public.person enable row level security;
		create policy "Users can see own record" on public.users for select using (login = auth.jwt()->>'email');
		create policy "Admins can see unassigned or own users" on public.users for select
			using (public.is_admin() and (og is null or og::numeric = public.get_my_og()));
		create policy "Users can insert own record" on public.users for insert to authenticated
			with check (login = auth.jwt()->>'email');
		create policy "Users can update own record" on public.users for update using (login = auth.jwt()->>'email');
		create policy "Admins can update rows with empty og" on public.users for update
			using (public.is_admin() and og is null) with check (public.is_admin());
		create policy "Users can access data for their tenant" on public.person to authenticated using
			(og = (select og from public.users where login = auth.jwt()->>'email'));
		grant select, insert, update, delete on public.users, public.person, public.history to anon, authenticated;
	`);
	await db.exec(await migration('20261114170000_users_disabled.sql'));
	if (process.env.WITHOUT_FIX) return;
	const sql = await migration('20261225120000_users_guard_access.sql');
	await db.exec(sql);
	await db.exec(sql);
});

after(async () => {
	await db?.close();
});

beforeEach(async () => {
	await db.exec(`reset role; truncate public.users, public.person, public.history restart identity;
		insert into public.users (login, og, admin) values
			('admin@example.com', 125, true), ('trainer@example.com', 125, null),
			('waiting@example.com', null, null), ('other-admin@example.com', 2, true),
			('disabled-admin@example.com', 125, true), ('admin-without-og@example.com', null, true);
		update public.users set disabled = true where login = 'disabled-admin@example.com';
		insert into public.person (og, "firstName") values (125, 'Anna');`);
});

test('a new login cannot give itself an Ortsgruppe or admin rights', async () => {
	await as('authenticated', 'new@example.com');
	await assert.rejects(query("insert into public.users (login, og) values ('new@example.com', 125)"), denied);
	await assert.rejects(query("insert into public.users (login, admin) values ('new@example.com', true)"), denied);
	assert.equal((await query('select * from public.person')).length, 0);
});

test('the automatic registration still works', async () => {
	await as('authenticated', 'new@example.com');
	await query("insert into public.users (login) values ('new@example.com')");
	assert.deepEqual(await query('select login, og, admin, theme from public.users'), [
		{ login: 'new@example.com', og: null, admin: null, theme: 'system' }
	]);
});

test('users cannot change their own Ortsgruppe, admin rights or login', async () => {
	await as('authenticated', 'waiting@example.com');
	await assert.rejects(query('update public.users set og = 125'), denied);
	await assert.rejects(query('update public.users set admin = true'), denied);

	await as('authenticated', 'trainer@example.com');
	await assert.rejects(query('update public.users set og = 2'), denied);
	await assert.rejects(query('update public.users set og = null'), denied);
	await assert.rejects(query('update public.users set admin = true'), denied);

	await as('authenticated', 'admin-without-og@example.com');
	await assert.rejects(query("update public.users set og = 125 where login = 'admin-without-og@example.com'"), denied);
});

test('users still change their own theme', async () => {
	for (const login of ['trainer@example.com', 'waiting@example.com', 'admin@example.com']) {
		await as('authenticated', login);
		await query("update public.users set theme = 'dark' where login = $1", [login]);
		assert.deepEqual(await query('select theme from public.users where login = $1', [login]), [{ theme: 'dark' }]);
	}
});

test('an admin assigns a waiting user to the own Ortsgruppe only', async () => {
	await as('authenticated', 'admin@example.com');
	await assert.rejects(query("update public.users set og = 2 where login = 'waiting@example.com'"), denied);
	await assert.rejects(query("update public.users set og = 125, admin = true where login = 'waiting@example.com'"), denied);
	await assert.rejects(query("update public.users set login = 'x@example.com' where login = 'waiting@example.com'"), denied);
	assert.equal(
		(await query("update public.users set og = 125 where login = 'waiting@example.com' returning login")).length, 1);

	await as('authenticated', 'waiting@example.com');
	assert.equal((await query('select * from public.person')).length, 1);
});

test('a disabled admin cannot assign users', async () => {
	await as('authenticated', 'disabled-admin@example.com');
	assert.equal(
		(await query("update public.users set og = 125 where login = 'waiting@example.com' returning login")).length, 0);
});

test('disabling users and the SQL Editor keep working', async () => {
	await as('authenticated', 'admin@example.com');
	await query("select public.set_user_disabled(125, 'trainer@example.com', true)");
	await db.exec("reset role; update public.users set admin = true, og = 2 where login = 'waiting@example.com';");
	assert.deepEqual(await query("select og, admin from public.users where login = 'waiting@example.com'"), [
		{ og: 2, admin: true }
	]);
});
