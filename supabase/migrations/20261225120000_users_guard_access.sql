-- Closes a gap in public.users: the policies let everyone insert and update the own row, with any
-- values. A new Google login could therefore give itself an Ortsgruppe and admin rights and read
-- all data of that Ortsgruppe. The app never does this, but the API allowed it.
-- Now only an admin can assign an Ortsgruppe (the own one, to a user without one), and nobody can
-- change "admin" or "login" through the API. Admin rights are given in the SQL Editor.
-- Existing users and their rights stay as they are.
begin;

-- SECURITY INVOKER, so current_user is the API role. Database functions running as the owner
-- (set_user_disabled) and the SQL Editor are not restricted.
create or replace function public.users_guard_access() returns trigger
language plpgsql set search_path = '' as $$
begin
    if current_user not in ('anon', 'authenticated') then
        return new;
    end if;

    if tg_op = 'INSERT' then
        if new.og is not null or coalesce(new.admin, false) then
            raise exception 'Only an admin can assign an Ortsgruppe' using errcode = '42501';
        end if;
        return new;
    end if;

    if new.login is distinct from old.login or new.admin is distinct from old.admin then
        raise exception 'Login and admin rights cannot be changed' using errcode = '42501';
    end if;

    if new.og is distinct from old.og and (old.og is not null or not exists (
        select 1 from public.users u
        where u.login = auth.jwt() ->> 'email' and u.admin and not u.disabled and u.og = new.og
    )) then
        raise exception 'Only an admin can assign an Ortsgruppe' using errcode = '42501';
    end if;
    return new;
end;
$$;

drop trigger if exists users_guard_access on public.users;
create trigger users_guard_access before insert or update on public.users
    for each row execute function public.users_guard_access();

commit;
