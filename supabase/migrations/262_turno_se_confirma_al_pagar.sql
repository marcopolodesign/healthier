-- 262 — Un turno agendado se avisa y se confirma cuando se paga, no al reservarlo.
--
-- Qué pasaba (2026-12-05/07, dos turnos reales en producción): la app creaba
-- la consulta (`pending` / `pending_payment`) antes de mirar si el paciente
-- tenía tarjeta. El insert disparaba el mail "Turno confirmado" al paciente,
-- "Nueva reserva" + push al profesional, y después la app cortaba con
-- "Agregá una tarjeta". El profesional, con el aviso en la mano, confirmaba el
-- turno a mano y quedaba `confirmed` sin cobro.
--
-- 1. Los avisos de reserva (mail `reserva` a las dos partes y push
--    `pro-consulta-nueva`) ya no salen al insertar un turno `pending` sin pagar.
--    Salen cuando el pago se aprueba (`avisar_reserva_al_pagar`, abajo).
--    Sin cambios: bonificado (nace `confirmed`/`exempt`), el que agenda el
--    profesional (nace `confirmed`), consulta inmediata, emergencia y pedido de receta.
-- 2. La base no deja confirmar (ni empezar) un turno que no está pago:
--    `exigir_pago_para_confirmar`. Service role, admin y super admin pasan
--    (crons, Edge Functions, destrabe manual).
-- 3. Al pagar sale UN solo push al profesional ("Nueva consulta reservada"):
--    `avisar_pago_recibido` no manda además "Te pagaron la consulta" cuando
--    ese mismo pago es el que convierte el turno en reserva.
--
-- Control: `node --test scripts/test-turno-sin-pago.mjs` (staging).

-- ── 1a. Mail de reserva: no al insertar un turno sin pagar ─────────────────
create or replace function public.avisar_reserva_por_mail()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if coalesce(new.is_on_demand, false) then
    if new.mail_ondemand_enviado_at is null then
      perform public.enviar_mail(jsonb_build_object('tipo', 'ondemand', 'consultationId', new.id));
      update public.consultations set mail_ondemand_enviado_at = now() where id = new.id;
    end if;
    return new;
  end if;

  -- 262: turno que todavía no se pagó. "Turno confirmado" sería falso; el mail
  -- sale cuando se aprueba el pago (`avisar_reserva_al_pagar`).
  if new.status = 'pending' and new.payment_status = 'pending_payment' then
    return new;
  end if;

  if new.mail_reserva_enviado_at is null then
    perform public.enviar_mail(jsonb_build_object('tipo', 'reserva', 'consultationId', new.id));
    update public.consultations set mail_reserva_enviado_at = now() where id = new.id;
  end if;

  return new;
end;
$function$;

-- ── 1b. Push "Nueva consulta" al profesional: tampoco ─────────────────────
create or replace function public.avisar_consulta_nueva()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if new.professional_id is null then return new; end if;

  -- Si la creó el propio profesional (agenda un turno para su paciente), el
  -- aviso no le sirve: al paciente ya se le avisa por otro lado.
  if auth.uid() = new.professional_id then return new; end if;

  -- 262: turno agendado sin pagar. El aviso sale al aprobarse el pago.
  if not coalesce(new.is_on_demand, false)
     and new.status = 'pending' and new.payment_status = 'pending_payment' then
    return new;
  end if;

  perform public.enviar_push_tipo(
    new.professional_id, 'pro-consulta-nueva', jsonb_build_object('consultationId', new.id));

  update public.consultations set pro_avisado_nueva_at = now() where id = new.id;
  return new;
end; $function$;

-- ── 1c. Los mismos avisos, cuando el pago se aprueba ──────────────────────
-- Lo dispara `mp-payment` (pago aprobado o 100% con créditos) y `mp-webhook`
-- (pago que MP aprueba más tarde): los dos dejan `paid` y pasan el turno de
-- `pending` a `confirmed` en el mismo update. Las marcas
-- (`mail_reserva_enviado_at`, `pro_avisado_nueva_at`) evitan el doble aviso
-- en los turnos que ya se avisaron al insertar (los creados antes de la 262).
-- `old.status = 'pending'` deja afuera al turno que agendó el profesional
-- (nace `confirmed` y ya se avisó al crearlo).
create or replace function public.avisar_reserva_al_pagar()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if coalesce(new.is_on_demand, false) or new.emergency_id is not null
     or new.medication_order_id is not null then
    return new;
  end if;
  if old.status is distinct from 'pending' or new.status not in ('pending', 'confirmed') then
    return new;
  end if;

  if new.mail_reserva_enviado_at is null then
    perform public.enviar_mail(jsonb_build_object('tipo', 'reserva', 'consultationId', new.id));
    update public.consultations set mail_reserva_enviado_at = now() where id = new.id;
  end if;

  if new.professional_id is not null and new.pro_avisado_nueva_at is null then
    perform public.enviar_push_tipo(
      new.professional_id, 'pro-consulta-nueva', jsonb_build_object('consultationId', new.id));
    update public.consultations set pro_avisado_nueva_at = now() where id = new.id;
  end if;

  return new;
end;
$function$;

drop trigger if exists consultations_avisar_reserva_al_pagar on public.consultations;
create trigger consultations_avisar_reserva_al_pagar
  after update of payment_status on public.consultations
  for each row
  when (new.payment_status is distinct from old.payment_status
        and new.payment_status in ('paid', 'exempt', 'in_process'))
  execute function public.avisar_reserva_al_pagar();

-- ── 2. Un turno sin pagar no se confirma ──────────────────────────────────
-- `in_process` cuenta como pago: es la reserva ya autorizada en la tarjeta
-- (consulta inmediata y pedido de farmacia). Para un turno agendado, el pago
-- que MP todavía no aprobó queda en `pending_payment` (ver `mapMpStatus` de
-- `mp-payment`), así que no lo habilita.
create or replace function public.exigir_pago_para_confirmar()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  -- Crons, Edge Functions (`confirmedPatch` de mp-payment) y super admin.
  if auth.uid() is null or auth.role() = 'service_role'
     or public.get_my_role() in ('admin', 'super_admin') then
    return new;
  end if;

  if new.status not in ('confirmed', 'in_progress') then return new; end if;
  if new.payment_status in ('paid', 'exempt', 'in_process') then return new; end if;
  -- Emergencia (177) y pedido de receta (254) tienen su propio circuito.
  if new.emergency_id is not null or new.medication_order_id is not null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- Consulta inmediata: el cobro es una pre-autorización que va aparte.
    if coalesce(new.is_on_demand, false) then return new; end if;
    -- El profesional agenda un control o reagenda: nace confirmado.
    if new.professional_id = auth.uid() then return new; end if;
  else
    if new.status is not distinct from old.status then return new; end if;
    -- Sólo se frena la salida de `pending` (el turno que reservó el paciente y
    -- no pagó). `confirmed` → `in_progress` de un turno que agendó el
    -- profesional, o la vuelta de `under_review`, siguen como estaban.
    if old.status is distinct from 'pending' then return new; end if;
    if coalesce(old.is_on_demand, false) then return new; end if;
  end if;

  raise exception 'Este turno todavía no está pago. Se confirma solo cuando el paciente paga.'
    using errcode = 'check_violation', hint = 'turno_sin_pagar';
end;
$function$;

drop trigger if exists consultations_exigir_pago_para_confirmar on public.consultations;
create trigger consultations_exigir_pago_para_confirmar
  before insert or update of status on public.consultations
  for each row
  execute function public.exigir_pago_para_confirmar();

comment on function public.exigir_pago_para_confirmar() is
  'Migración 262: un turno agendado no pasa de pending a confirmed/in_progress (ni nace confirmed por el paciente) sin payment_status paid/exempt/in_process. Service role, admin y super admin pasan.';
comment on function public.avisar_reserva_al_pagar() is
  'Migración 262: mail de reserva y push pro-consulta-nueva cuando se aprueba el pago de un turno que nació pending/pending_payment.';

-- ── 3. Un solo push al profesional cuando el pago convierte el turno en reserva
-- `consultations_avisar_pago` (091/152) y `consultations_avisar_reserva_al_pagar`
-- se disparan con el mismo UPDATE. Si el turno venía `pending`/`pending_payment`
-- y todavía no se le había avisado la reserva, el aviso es "Nueva consulta
-- reservada" (lo manda `avisar_reserva_al_pagar`); "Te pagaron" queda para el
-- turno que el profesional ya conocía (p. ej. el que él agendó).
create or replace function public.avisar_pago_recibido()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if new.professional_id is null or new.pro_avisado_pago_at is not null then
    return new;
  end if;

  -- `mp-capture` también deja `paid`, pero al CERRAR una consulta on-demand:
  -- ahí "te pagaron" llega tarde y confunde. Sólo se avisa cuando la consulta
  -- todavía está por delante.
  if new.status not in ('pending', 'confirmed') then return new; end if;

  -- Migración 262: este pago es el que la convierte en reserva → ya sale
  -- "Nueva consulta reservada"; no se duplica.
  -- Mismo criterio que `avisar_reserva_al_pagar` (incluye el reintento
  -- `rejected` → `paid`).
  if not coalesce(new.is_on_demand, false)
     and new.emergency_id is null and new.medication_order_id is null
     and old.status = 'pending'
     and old.pro_avisado_nueva_at is null then
    update public.consultations set pro_avisado_pago_at = now() where id = new.id;
    return new;
  end if;

  perform public.enviar_push_tipo(
    new.professional_id, 'pro-pago-recibido', jsonb_build_object('consultationId', new.id));

  update public.consultations set pro_avisado_pago_at = now() where id = new.id;
  return new;
end; $function$;
