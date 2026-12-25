-- ROB courses are no longer used. Deletes the courses and all registrations.
-- Run it AFTER the app version without ROB is deployed. It can be rerun.
begin;

drop table if exists public.rob_course_person;
drop table if exists public.rob_course;

commit;
