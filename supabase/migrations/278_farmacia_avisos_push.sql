-- ============================================================
-- 278 — Avisos push a la farmacia
-- ============================================================
-- Pedido de Mateo (2026-12-19): "Tenemos que hacer que Santi de la farmacia
-- tenga la app y le lleguen las push notifications. Se va a loguear con
-- farmacia@healthier".
--
-- Hasta acá ningún trigger le avisaba nada a la farmacia: los pedidos sólo
-- disparaban avisos al paciente (152/256) y a los médicos de Healthier (256).
-- La farmacia se enteraba entrando al panel, y así se perdió el #49CA12AA
-- (la receta quedó esperando su confirmación hasta que se liberó la retención).
--
-- Dos avisos, a todas las cuentas de farmacia que pueden actuar
-- (pharmacy_admin y pharmacy_operator; pharmacy_readonly no hace nada con un
-- pedido). No hay farmacia por usuario: hoy todas ven todos los pedidos.
--
--   · 'farmacia-pedido-nuevo'      el pedido pasa a 'pagado' o 'exento'
--                                   (bonificado): ya se puede preparar.
--   · 'farmacia-confirmar-receta'  receta_estado pasa a 'farmacia_confirma'
--                                   (260): la receta no coincide exacto y la
--                                   farmacia la tiene que confirmar para cobrar.
--
-- Un carrito sin pagar (no_pagado) no avisa nunca: la misma regla que la 277
-- usa para sacarlos del panel.
--
-- El texto vive en `_shared/push/textos.ts`. Desplegar `send-push-notification`
-- ANTES de aplicar esta migración: con la función vieja los dos `tipo` nuevos
-- dan "tipo desconocido" (el pedido no se frena, el aviso no sale).
-- ============================================================

create or replace function public.avisar_pedido_a_la_farmacia()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_tipo    text;
  v_usuario uuid;
  v_antes_pago   text := case when tg_op = 'UPDATE' then old.payment_status end;
  v_antes_receta text := case when tg_op = 'UPDATE' then old.receta_estado end;
begin
  if new.payment_status in ('pagado', 'exento')
     and v_antes_pago is distinct from new.payment_status
     and coalesce(v_antes_pago, '') not in ('pagado', 'exento') then
    v_tipo := 'farmacia-pedido-nuevo';
  elsif new.receta_estado = 'farmacia_confirma'
     and v_antes_receta is distinct from 'farmacia_confirma'
     and new.payment_status = 'autorizado' then
    v_tipo := 'farmacia-confirmar-receta';
  else
    return new;
  end if;

  for v_usuario in
    select p.id from public.profiles p
     where p.role in ('pharmacy_admin', 'pharmacy_operator')
       and p.deleted_at is null
  loop
    perform public.enviar_push_tipo(v_usuario, v_tipo, jsonb_build_object('orderId', new.id));
  end loop;
  return new;
end;
$$;

comment on function public.avisar_pedido_a_la_farmacia() is
  'Push a las cuentas de farmacia: pedido pago/bonificado (farmacia-pedido-nuevo) o receta a confirmar (farmacia-confirmar-receta). Nunca por un carrito sin pagar. Migración 278.';

drop trigger if exists medication_orders_avisar_farmacia on public.medication_orders;
create trigger medication_orders_avisar_farmacia
  after insert or update of payment_status, receta_estado on public.medication_orders
  for each row execute function public.avisar_pedido_a_la_farmacia();
