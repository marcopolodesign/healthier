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
  'Migración 263: datos y estado (pagable/pagada/cancelada/vencida) de un turno para la pantalla de pago de una consulta existente. Sólo el paciente o quien lo gestiona.';
comment on function public.enviar_para_pagar(uuid) is
  'Migración 263: el profesional le manda al paciente (o a quien pidió el turno) mail + push con el link de pago. Sólo su turno, sin pagar, no cancelado ni vencido; máx. 3 envíos, 10 min entre envíos.';
