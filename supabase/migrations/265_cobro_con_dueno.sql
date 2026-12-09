-- 265 — La toma del cobro tiene dueño (revisión 6)
--
-- En la 264 una toma vieja (> 3 min) se podía robar mientras el primer cobro
-- seguía esperando a Mercado Pago, y `soltar_cobro` borraba la toma de quien
-- fuera. Ahora:
--   · `tomar_cobro` devuelve un token (uuid) o null si el turno está tomado.
--   · `soltar_cobro(consulta, token)` sólo borra la toma de ese dueño.
--   · Una toma vence a los 10 minutos: más que el límite de una Edge Function
--     (400 s) y que los topes de espera a MP de mp-payment (45 s por llamada),
--     así que no se roba mientras el dueño sigue vivo. Si MP no contestó el
--     cobro, mp-payment la deja puesta a propósito hasta que venza.
--   · `quitar_intento_de_descuento`: cuando mp-payment cancela o resuelve un
--     intento viejo (consulta inmediata), ese intento deja de contar para el
--     descuento de socio, sin liberar la reserva que usa el cobro nuevo.

alter table public.cobros_en_curso add column if not exists token uuid;

drop function if exists public.tomar_cobro(uuid);
drop function if exists public.soltar_cobro(uuid);

create or replace function public.tomar_cobro(p_consulta uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_token uuid := gen_random_uuid();
  v_ok uuid;
begin
  insert into public.cobros_en_curso (consultation_id, tomado_at, token)
  values (p_consulta, now(), v_token)
  on conflict (consultation_id) do update
    set tomado_at = now(), token = excluded.token
    where public.cobros_en_curso.tomado_at < now() - interval '10 minutes'
  returning token into v_ok;
  return v_ok;
end;
$$;

create or replace function public.soltar_cobro(p_consulta uuid, p_token uuid)
returns void
language sql
security definer
set search_path to 'public'
as $$
  delete from public.cobros_en_curso where consultation_id = p_consulta and token = p_token;
$$;

create or replace function public.quitar_intento_de_descuento(p_consulta uuid, p_mp_payment_id text)
returns void
language sql
security definer
set search_path to 'public'
as $$
  update public.socio_descuentos
     set intentos_pendientes = array_remove(intentos_pendientes, p_mp_payment_id), updated_at = now()
   where consultation_id = p_consulta and estado = 'reservado';
$$;

revoke all on function public.tomar_cobro(uuid) from public, anon, authenticated;
revoke all on function public.soltar_cobro(uuid, uuid) from public, anon, authenticated;
revoke all on function public.quitar_intento_de_descuento(uuid, text) from public, anon, authenticated;
grant execute on function public.tomar_cobro(uuid) to service_role;
grant execute on function public.soltar_cobro(uuid, uuid) to service_role;
grant execute on function public.quitar_intento_de_descuento(uuid, text) to service_role;
