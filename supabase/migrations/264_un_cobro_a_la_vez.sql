-- 264 — Un solo cobro a la vez por turno + lo que la revisión 4 le agregó a la 263
--
-- La 263 ya estaba aplicada en staging cuando la revisión 4 la cambió; en vez
-- de editarla, los cambios van acá (la 263 queda como se aplicó la primera vez).
--
-- 1. `cobros_en_curso` + `tomar_cobro` / `soltar_cobro`: mp-payment "toma" el
--    turno antes de llamar a Mercado Pago y lo suelta al terminar. Dos pedidos
--    simultáneos (mail y push abiertos a la vez, doble toque) ya no pasan los
--    dos: el segundo recibe 409. Una toma vieja (> 3 min, la función se cayó a
--    mitad) se puede volver a tomar.
-- 2. `estado_de_pago_turno`: mira `payments` (aprobado/retenido = pagada,
--    pendiente = en revisión) y sin precio = sin cargo.
-- 3. `enviar_para_pagar`: no se manda con un pago en revisión, sin precio o en
--    cualquier estado que no sea pagable.
-- 4. `proteger_payment_status_consultations`: nadie que no sea el servidor
--    vuelve a "sin pagar" un turno que ya tiene un pago.

create table if not exists public.cobros_en_curso (
  consultation_id uuid primary key references public.consultations(id) on delete cascade,
  tomado_at timestamptz not null default now()
);
alter table public.cobros_en_curso enable row level security;
-- Sin policies: sólo la usa mp-payment con la service role.
comment on table public.cobros_en_curso is
  'Migración 264: un cobro a la vez por turno. mp-payment la toma antes de llamar a Mercado Pago y la suelta al terminar.';

create or replace function public.tomar_cobro(p_consulta uuid)
returns boolean
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_ok boolean;
begin
  insert into public.cobros_en_curso (consultation_id, tomado_at)
  values (p_consulta, now())
  on conflict (consultation_id) do update
    set tomado_at = now()
    where public.cobros_en_curso.tomado_at < now() - interval '3 minutes'
  returning true into v_ok;
  return coalesce(v_ok, false);
end;
$$;

create or replace function public.soltar_cobro(p_consulta uuid)
returns void
language sql
security definer
set search_path to 'public'
as $$
  delete from public.cobros_en_curso where consultation_id = p_consulta;
$$;

revoke all on function public.tomar_cobro(uuid) from public, anon, authenticated;
revoke all on function public.soltar_cobro(uuid) from public, anon, authenticated;
grant execute on function public.tomar_cobro(uuid) to service_role;
grant execute on function public.soltar_cobro(uuid) to service_role;

create or replace function public.estado_de_pago_turno(c public.consultations)
returns text
language sql stable
set search_path = public
as $$
  select case
    when c.payment_status in ('paid', 'exempt', 'in_process') then 'pagada'
    when c.status in ('cancelled', 'rejected', 'no_show', 'completed') then 'cancelada'
    when c.payment_status not in ('pending_payment', 'rejected') then 'cancelada'
    -- El registro de pagos manda sobre la marca de la consulta: un cobro ya
    -- aprobado/retenido no se repite, y uno que MP todavía revisa tampoco.
    when exists (select 1 from public.payments p
                 where p.consultation_id = c.id and p.status in ('approved', 'authorized')) then 'pagada'
    when exists (select 1 from public.payments p
                 where p.consultation_id = c.id and p.status = 'pending') then 'en_revision'
    -- Sin precio no hay nada que cobrar (p. ej. el control que agenda el
    -- profesional: nace `confirmed` / `pending_payment` sin precio).
    when coalesce(c.price_at_booking, 0) <= 0 then 'sin_cargo'
    when c.scheduled_at is not null
         and c.scheduled_at < now() - interval '15 minutes' then 'vencida'
    else 'pagable'
  end;
$$;

-- ── 3. "Enviar para pagar" ───────────────────────────────────────────────
create or replace function public.enviar_para_pagar(p_consulta uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = public
as $$
declare
  c        public.consultations;
  v_estado text;
  v_dest   uuid;
  v_cant   int;
  v_ultimo timestamptz;
  max_envios constant int := 3;
begin
  select * into c from public.consultations where id = p_consulta for update;
  if not found or auth.uid() is null or c.professional_id is distinct from auth.uid() then
    raise exception 'No encontramos este turno.' using errcode = 'P0002', hint = 'turno_no_encontrado';
  end if;
  if coalesce(c.is_on_demand, false) or c.emergency_id is not null or c.medication_order_id is not null then
    raise exception 'Este turno no se paga desde el link de pago.' using errcode = 'check_violation', hint = 'turno_no_pagable';
  end if;

  v_estado := public.estado_de_pago_turno(c);
  if v_estado = 'pagada' then
    raise exception 'Este turno ya está pago.' using errcode = 'check_violation', hint = 'turno_ya_pago';
  elsif v_estado = 'cancelada' then
    raise exception 'Este turno está cancelado.' using errcode = 'check_violation', hint = 'turno_cancelado';
  elsif v_estado = 'vencida' then
    raise exception 'El horario de este turno ya pasó.' using errcode = 'check_violation', hint = 'turno_vencido';
  elsif v_estado = 'en_revision' then
    raise exception 'Hay un pago de este turno en revisión.' using errcode = 'check_violation', hint = 'turno_en_revision';
  elsif v_estado = 'sin_cargo' then
    raise exception 'Este turno no tiene un monto a cobrar.' using errcode = 'check_violation', hint = 'turno_sin_cargo';
  elsif v_estado <> 'pagable' then
    raise exception 'Este turno no se puede pagar.' using errcode = 'check_violation', hint = 'turno_no_pagable';
  end if;

  select count(*), max(created_at) into v_cant, v_ultimo
    from public.avisos_de_pago where consultation_id = c.id;
  if v_cant >= max_envios then
    raise exception 'Ya enviaste el link de pago % veces para este turno.', max_envios
      using errcode = 'check_violation', hint = 'limite_envios';
  end if;
  if v_ultimo is not null and v_ultimo > now() - interval '10 minutes' then
    raise exception 'Ya enviaste el link de pago hace menos de 10 minutos.'
      using errcode = 'check_violation', hint = 'envio_reciente';
  end if;

  -- A quién: quien pidió el turno si es el paciente o quien lo gestiona; si
  -- no (o lo creó el profesional), el paciente. El mail y el push de un
  -- familiar ya le llegan a su titular (migración 181).
  v_dest := case
    when c.solicitado_por is not null
         and c.solicitado_por is distinct from c.professional_id
         and (c.solicitado_por = c.patient_id or public.es_titular_de(c.solicitado_por, c.patient_id))
      then c.solicitado_por
    else c.patient_id
  end;

  insert into public.avisos_de_pago (consultation_id, enviado_por, destinatario)
  values (c.id, auth.uid(), v_dest);

  perform public.enviar_mail(jsonb_build_object(
    'tipo', 'pagar-turno', 'consultationId', c.id, 'userId', v_dest));
  perform public.enviar_push_tipo(
    v_dest, 'pagar-turno', jsonb_build_object('consultationId', c.id));

  return jsonb_build_object('enviados', v_cant + 1, 'restantes', max_envios - v_cant - 1);
end;
$$;

revoke all on function public.enviar_para_pagar(uuid) from public, anon;
grant execute on function public.enviar_para_pagar(uuid) to authenticated;

comment on function public.consulta_para_pagar(uuid) is
  'Migración 263: datos y estado (pagable/pagada/en_revision/sin_cargo/cancelada/vencida) de un turno para la pantalla de pago de una consulta existente. Sólo el paciente o quien lo gestiona.';
comment on function public.enviar_para_pagar(uuid) is
  'Migración 263: el profesional le manda al paciente (o a quien pidió el turno) mail + push con el link de pago. Sólo su turno, sin pagar, no cancelado ni vencido; máx. 3 envíos, 10 min entre envíos.';

-- ── Volver a "sin pagar" un turno pago no lo puede hacer un usuario ─────────
-- Antes el profesional (y el paciente) podían escribir `pending_payment` desde
-- cualquier valor, incluso `paid`: con "Enviar para pagar" eso permitía cobrar
-- dos veces el mismo turno. Ahora `pending_payment` sólo vale al crear la
-- consulta o si ya estaba sin pagar / rechazada. El resto, igual que en 254.
create or replace function public.proteger_payment_status_consultations()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if auth.role() = 'service_role' or public.get_my_role() = 'super_admin' then
    return new;
  end if;

  if coalesce(current_setting('healthier.receta_rpc', true), '') = '1'
     and new.medication_order_id is not null and new.payment_status = 'exempt' then
    return new;
  end if;

  -- Atención de una emergencia (migración 177).
  if new.emergency_id is not null and new.payment_status = 'exempt' and exists (
    select 1 from public.emergencies e
    where e.id = new.emergency_id and e.professional_id = auth.uid()
  ) then
    return new;
  end if;

  -- La bonificación es de quien paga: para la consulta de un familiar cuenta
  -- la del titular (migración 181).
  if (new.patient_id = auth.uid() or public.es_titular_de(auth.uid(), new.patient_id))
     and new.payment_status = 'exempt' then
    if exists (select 1 from public.profiles where id = auth.uid() and payment_exempt = true) then
      return new;
    end if;
    raise exception 'Esta cuenta no tiene la videollamada bonificada.'
      using errcode = '42501';
  end if;

  if tg_op = 'UPDATE' and new.payment_status = 'pending_payment'
     and old.payment_status not in ('pending_payment', 'rejected') then
    raise exception 'Este turno ya tiene un pago registrado.'
      using errcode = '42501';
  end if;

  if new.payment_status = 'pending_payment'
     and (new.patient_id = auth.uid() or new.professional_id = auth.uid()
          or public.es_titular_de(auth.uid(), new.patient_id)) then
    return new;
  end if;

  raise exception 'No autorizado para modificar el estado de pago de esta consulta.'
    using errcode = '42501';
end;
$function$;
