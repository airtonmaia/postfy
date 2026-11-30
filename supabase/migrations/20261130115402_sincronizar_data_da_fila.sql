create schema if not exists private;
create or replace function private.sincronizar_data_da_fila()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.publish_queue
     set scheduled_for = new.scheduled_date
   where job_id = new.id and workspace_id = new.workspace_id and status = 'pendente';
  return new;
end;
$$;
revoke all on function private.sincronizar_data_da_fila() from public, anon, authenticated;
create trigger sincronizar_data_da_fila after update of scheduled_date on public.jobs
for each row when (new.scheduled_date is not null and old.scheduled_date is distinct from new.scheduled_date)
execute function private.sincronizar_data_da_fila();
