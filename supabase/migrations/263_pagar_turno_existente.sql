-- 263 · Pagar un turno que ya existe + "Enviar para pagar" del profesional
--
-- Un turno agendado que quedó `pending_payment` (el paciente no completó el
-- pago) ahora se puede pagar después, desde `/paciente/pagar/:id` (web) o la
-- misma pantalla en la app. El profesional, desde un turno "Sin pagar", le
-- manda al paciente un mail + push con ese link.
--
-- Lo que decide el servidor:
--   · `consulta_para_pagar(id)`  — qué ve la pantalla de pago. Sólo el paciente
--     o quien lo gestiona (`puedo_actuar_como`). Devuelve el estado: pagable,
--     pagada, cancelada o vencida. El monto lo sigue decidiendo `mp-payment`
--     (lee `price_at_booking`; nunca un monto del cliente).
--   · `enviar_para_pagar(id)`    — sólo el profesional de la consulta, sólo si
--     sigue sin pagar y no está cancelada ni vencida. Máximo 3 envíos por
--     turno, con al menos 10 minutos entre uno y otro.
--
-- "Vencida" = pasaron más de 15 minutos del horario del turno. Es el mismo
-- criterio que aplica `mp-payment` antes de cobrar.

-- ── 1. Registro de envíos ────────────────────────────────────────────────
create table if not exists public.avisos_de_pago (
  id              uuid primary key default gen_random_uuid(),
  consultation_id uuid not null references public.consultations(id) on delete cascade,
  enviado_por     uuid references public.profiles(id) on delete set null,
  destinatario    uuid references public.profiles(id) on delete set null,
  created_at      timestamptz not null default now()
);
create index if not exists avisos_de_pago_consulta_idx
  on public.avisos_de_pago (consultation_id, created_at desc);

alter table public.avisos_de_pago enable row level security;
-- Sin policies de escritura: sólo se escribe desde `enviar_para_pagar`.
drop policy if exists avisos_de_pago_lectura on public.avisos_de_pago;
create policy avisos_de_pago_lectura on public.avisos_de_pago
  for select to authenticated
  using (
    exists (select 1 from public.consultations c
             where c.id = consultation_id and c.professional_id = auth.uid())
    or public.get_my_role() = 'super_admin'
  );

comment on table public.avisos_de_pago is
  'Migración 263: cada "Enviar para pagar" que el profesional le manda al paciente de un turno sin pagar. Lo escribe sólo enviar_para_pagar().';

-- ── 2. Estado de un turno para la pantalla de pago ───────────────────────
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

create or replace function public.consulta_para_pagar(p_consulta uuid)
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  c   public.consultations;
  pro record;
  pac record;
begin
  select * into c from public.consultations where id = p_consulta;
  if not found or auth.uid() is null or not public.puedo_actuar_como(c.patient_id) then
    -- Mismo error para "no existe" y "no es tuya": no se confirma qué ids existen.
    raise exception 'No encontramos este turno.' using errcode = 'P0002', hint = 'turno_no_encontrado';
  end if;

  select p.full_name, p.avatar_url, pp.specialty
    into pro
    from public.profiles p
    left join public.professional_profiles pp on pp.user_id = p.id
   where p.id = c.professional_id;
  select full_name into pac from public.profiles where id = c.patient_id;

  return jsonb_build_object(
    'id',                   c.id,
    'estado',               public.estado_de_pago_turno(c),
    'patientId',            c.patient_id,
    'patientName',          pac.full_name,
    'professionalId',       c.professional_id,
    'professionalName',     pro.full_name,
    'professionalAvatar',   pro.avatar_url,
    'specialty',            pro.specialty,
    'vertical',             c.vertical,
    'modality',             c.modality,
    'scheduledAt',          c.scheduled_at,
    'price',                c.price_at_booking,
    'isOnDemand',           coalesce(c.is_on_demand, false)
  );
end;
$$;

revoke all on function public.consulta_para_pagar(uuid) from public, anon;
grant execute on function public.consulta_para_pagar(uuid) to authenticated;
revoke all on function public.estado_de_pago_turno(public.consultations) from public, anon;
grant execute on function public.estado_de_pago_turno(public.consultations) to authenticated, service_role;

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
