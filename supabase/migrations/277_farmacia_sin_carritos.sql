-- 277 — La farmacia no ve carritos ni despacha pedidos sin cobrar.
--
-- Por qué: el 2026-12-16 la farmacia marcó como "enviado" el pedido #49CA12AA
-- mientras seguía en 'no_pagado' (era el carrito del paciente). Nada lo
-- frenaba: la policy de UPDATE de la farmacia no mira el pago, la de SELECT le
-- muestra todos los carritos, y el detalle rotulaba una reserva liberada como
-- "Cobrado". Al paciente le llegó el mail "En camino" de un pedido sin pagar.
--
-- Regla de Mateo (2026-12-19): un carrito no es un pedido. Para la farmacia el
-- pedido existe recién cuando el paciente paga o reserva el pago (el intento de
-- pago que pasó: 'autorizado'). Un intento rechazado deja el carrito como
-- estaba y no llega a la farmacia. receta_estado sólo se escribe junto con la
-- reserva (mp-payment / mp-webhook), así que también marca un intento: cubre
-- las reservas liberadas, que quedan canceladas y 'no_pagado'.
-- El 2026-12-18 pasó otra vez: el carrito de un paciente que nunca intentó
-- pagar apareció en el panel y la farmacia lo pasó a "en preparación".
--
-- Tres cosas, todas sólo para los roles de farmacia (admin y super admin no
-- cambian, el service role tampoco):
--   1. Un trigger que no deja avanzar (en_preparacion / enviado / entregado)
--      un pedido que no esté 'pagado' o 'exento'. Cancelar sigue permitido.
--   2. La policy de SELECT de medication_orders deja de mostrar carritos: la
--      misma regla que "Mis pedidos" del paciente (PEDIDOS_DEL_PACIENTE en
--      medicationOrdersService.js).
--   3. Lo mismo para los ítems, que se leían aparte.
--
-- Ojo: el pedido #49CA12AA (enviado / no_pagado, sin receta) deja de verse en
-- el panel de la farmacia con el punto 2. Es a propósito.

-- 1. Sin cobro no se despacha ------------------------------------------------
create or replace function public.farmacia_no_despacha_sin_cobro()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.status in ('en_preparacion', 'enviado', 'entregado')
     and new.status is distinct from old.status
     and coalesce(new.payment_status, '') not in ('pagado', 'exento')
     and public.get_my_role() in ('pharmacy_admin', 'pharmacy_operator', 'pharmacy_readonly')
  then
    raise exception 'Este pedido no está cobrado. Sólo se preparan y envían pedidos pagados o bonificados.'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists medication_orders_farmacia_no_despacha_sin_cobro on public.medication_orders;
create trigger medication_orders_farmacia_no_despacha_sin_cobro
  before update of status on public.medication_orders
  for each row execute function public.farmacia_no_despacha_sin_cobro();

-- 2. La farmacia no ve carritos ----------------------------------------------
drop policy if exists medication_orders_pharmacy_staff_select on public.medication_orders;
create policy medication_orders_pharmacy_staff_select
  on public.medication_orders
  for select
  using (
    public.get_my_role() in ('pharmacy_admin', 'pharmacy_operator', 'pharmacy_readonly')
    and (
      payment_status in ('pagado', 'exento', 'autorizado')
      or receta_estado is not null
    )
  );

-- 3. Ni los ítems de un carrito ----------------------------------------------
drop policy if exists medication_order_items_pharmacy_staff_select on public.medication_order_items;
create policy medication_order_items_pharmacy_staff_select
  on public.medication_order_items
  for select
  using (
    public.get_my_role() in ('pharmacy_admin', 'pharmacy_operator', 'pharmacy_readonly')
    and exists (
      select 1 from public.medication_orders mo
      where mo.id = medication_order_items.order_id
        and (mo.payment_status in ('pagado', 'exento', 'autorizado') or mo.receta_estado is not null)
    )
  );
