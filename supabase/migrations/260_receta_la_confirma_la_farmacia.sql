-- ============================================================
-- 260 — "Solicitar receta": si la receta no coincide exacto con el producto,
--        lo confirma la farmacia
-- ============================================================
-- Pedido de Mateo (2026-12-04): "no tiene que coincidir al 100%. Si la receta
-- no coincide exacto con el producto, lo decide un operario de la farmacia."
--
-- Hasta ahora un item "solicitar" (254) sólo quedaba cubierto si la receta del
-- médico coincidía con el producto en droga, concentración y envase
-- (`farmacia_receta_matchea`). Con el catálogo de la farmacia eso casi nunca
-- pasa (la concentración del producto no siempre está escrita igual), y el
-- pedido se quedaba trabado: el médico no podía cobrar y nadie lo destrababa.
--
-- Ahora hay dos niveles:
--   · Coincide exacto      → se cobra solo, como hoy.
--   · Coincide sólo la droga (`medication_match`) → el pedido pasa a
--     `receta_estado = 'farmacia_confirma'`: la farmacia ve la receta al lado
--     del producto y confirma (se cobra) o rechaza (se libera y se cancela,
--     con motivo para el paciente). El barrido de mp-capture NO lo cobra.
--
-- 🔴 Plata del lado del servidor: el front no decide nada. La confirmación la
--   escribe sólo `farmacia_confirmar_cobertura_receta` (valida el rol), las
--   columnas nuevas las protege un trigger, y mp-capture re-valida todo antes
--   de cobrar (un item sin confirmar contesta sin tocar la plata).
-- ============================================================

-- ── 1 · Estado nuevo del pedido ─────────────────────────────────────────────
alter table public.medication_orders
  drop constraint if exists medication_orders_receta_estado_check,
  add constraint medication_orders_receta_estado_check
    check (receta_estado is null or receta_estado in
      ('pendiente', 'en_curso', 'farmacia_confirma', 'resuelta', 'rechazada'));

comment on column public.medication_orders.receta_estado is
  'Pedidos con items receta_via: pendiente (nadie lo tomó) · en_curso (un médico lo tomó) · farmacia_confirma (la receta coincide en la droga pero no exacto: la farmacia confirma que cubre el producto) · resuelta (receta lista y cobrado) · rechazada (no corresponde recetar, o la farmacia rechazó).';

-- ── 2 · Items: cómo quedó cubierto ──────────────────────────────────────────
alter table public.medication_order_items
  add column if not exists receta_cobertura      text,
  add column if not exists receta_confirmada_at  timestamptz,
  add column if not exists receta_confirmada_por uuid references public.profiles(id);

alter table public.medication_order_items
  drop constraint if exists medication_order_items_receta_cobertura_check,
  add constraint medication_order_items_receta_cobertura_check
    check (receta_cobertura is null or receta_cobertura = 'a_confirmar');

comment on column public.medication_order_items.receta_cobertura is
  'Item "solicitar" atado a una receta que coincide sólo en la droga: a_confirmar. null = coincide exacto (o no está atado). La escribe sólo farmacia_atar_items_solicitados.';
comment on column public.medication_order_items.receta_confirmada_at is
  'Cuándo la farmacia confirmó que la receta cubre este producto. La escribe sólo farmacia_confirmar_cobertura_receta.';

create or replace function public.proteger_cobertura_de_items()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if auth.uid() is null
     or auth.role() = 'service_role'
     or coalesce(current_setting('healthier.receta_rpc', true), '') = '1' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.receta_cobertura is null and new.receta_confirmada_at is null and new.receta_confirmada_por is null then
      return new;
    end if;
  elsif new.receta_cobertura        is not distinct from old.receta_cobertura
    and new.receta_confirmada_at    is not distinct from old.receta_confirmada_at
    and new.receta_confirmada_por   is not distinct from old.receta_confirmada_por then
    return new;
  end if;
  raise exception 'La cobertura de la receta la escribe sólo el servidor.' using errcode = '42501';
end;
$$;

drop trigger if exists medication_order_items_proteger_cobertura on public.medication_order_items;
create trigger medication_order_items_proteger_cobertura
  before insert or update of receta_cobertura, receta_confirmada_at, receta_confirmada_por
  on public.medication_order_items
  for each row execute function public.proteger_cobertura_de_items();

-- ── 3 · ¿Coincide la droga? ─────────────────────────────────────────────────
-- Misma regla de palabra clave que `farmacia_receta_matchea` (cada término de
-- `medication_match`, separado por coma, tiene que aparecer en el texto de la
-- receta), sin mayúsculas ni tildes, y SIN exigir concentración ni envase: eso
-- lo confirma la farmacia.
create or replace function public.farmacia_receta_misma_droga(p_receta_texto text, p_producto_match text)
returns boolean
language sql
immutable
as $$
  select exists (
    select 1
      from unnest(string_to_array(
             translate(lower(coalesce(p_producto_match, '')), 'áéíóúüñ', 'aeiouun'), ',')) kw
     where length(btrim(kw)) >= 4
       and position(btrim(kw) in translate(lower(coalesce(p_receta_texto, '')), 'áéíóúüñ', 'aeiouun')) > 0
  )
$$;

-- Texto de una línea de receta: el mismo que arma `farmacia_recetas_de`.
create or replace function public.farmacia_texto_de_receta(p_cm uuid)
returns text
language sql
stable
security definer
set search_path to 'public'
as $$
  select concat_ws(' ', cm.medication_name, cm.nombre_droga, cm.presentacion, cm.presentation, cm.concentration)
    from public.clinical_medications cm where cm.id = p_cm
$$;
revoke all on function public.farmacia_texto_de_receta(uuid) from public, anon, authenticated;
grant execute on function public.farmacia_texto_de_receta(uuid) to service_role;

-- ── 4 · Atar: exacto primero, si no por la droga ────────────────────────────
-- Lo confirmado por la farmacia no se re-ata (sigue valiendo mientras la
-- receta siga vigente: lo re-valida `farmacia_items_receta_sin_resolver`). Si
-- todo quedó cubierto y algo es "a confirmar", el pedido pasa a
-- 'farmacia_confirma'.
create or replace function public.farmacia_atar_items_solicitados(p_order uuid)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_patient uuid;
  v_estado  text;
  v_item    record;
  v_cm      uuid;
  v_match   text;
  v_faltan  integer := 0;
begin
  select patient_id, receta_estado into v_patient, v_estado
    from public.medication_orders where id = p_order;
  if v_patient is null then return 0; end if;

  perform set_config('healthier.receta_rpc', '1', true);

  update public.medication_order_items
     set clinical_medication_id = null, receta_cobertura = null
   where order_id = p_order and receta_via = 'solicitar' and receta_confirmada_at is null;

  for v_item in
    select * from public.medication_order_items
     where order_id = p_order and receta_via = 'solicitar' and receta_confirmada_at is null
     order by created_at, id
  loop
    -- a) exacto
    select r.clinical_medication_id into v_cm
      from public.farmacia_recetas_de(v_patient, p_order) r
     where r.estado = 'vigente'
       and v_item.pharmacy_product_id = any (r.producto_ids)
       and r.max_envases - coalesce((
             select sum(x.quantity) from public.medication_order_items x
              where x.order_id = p_order
                and x.clinical_medication_id = r.clinical_medication_id
                and x.id <> v_item.id), 0) >= v_item.quantity
     order by r.emitida_at desc
     limit 1;

    if v_cm is not null then
      update public.medication_order_items set clinical_medication_id = v_cm where id = v_item.id;
      continue;
    end if;

    -- b) sólo la droga → lo confirma la farmacia
    select p.medication_match into v_match
      from public.pharmacy_products p where p.id = v_item.pharmacy_product_id;

    if v_match is not null then
      select r.clinical_medication_id into v_cm
        from public.farmacia_recetas_de(v_patient, p_order) r
       where r.estado = 'vigente'
         and public.farmacia_receta_misma_droga(public.farmacia_texto_de_receta(r.clinical_medication_id), v_match)
         and r.max_envases - coalesce((
               select sum(x.quantity) from public.medication_order_items x
                where x.order_id = p_order
                  and x.clinical_medication_id = r.clinical_medication_id
                  and x.id <> v_item.id), 0) >= v_item.quantity
       order by r.emitida_at desc
       limit 1;
    end if;

    if v_cm is null then
      v_faltan := v_faltan + 1;
    else
      update public.medication_order_items
         set clinical_medication_id = v_cm, receta_cobertura = 'a_confirmar'
       where id = v_item.id;
    end if;
  end loop;

  if v_faltan = 0
     and v_estado in ('pendiente', 'en_curso')
     and exists (select 1 from public.medication_order_items i
                  where i.order_id = p_order and i.receta_cobertura = 'a_confirmar'
                    and i.receta_confirmada_at is null) then
    update public.medication_orders set receta_estado = 'farmacia_confirma'
     where id = p_order and payment_status = 'autorizado';
  end if;

  return v_faltan;
end;
$$;

revoke all on function public.farmacia_atar_items_solicitados(uuid) from public, anon, authenticated;
grant execute on function public.farmacia_atar_items_solicitados(uuid) to service_role;

-- ── 5 · Qué falta para cobrar ───────────────────────────────────────────────
create or replace function public.farmacia_items_receta_sin_resolver(p_order uuid)
returns table (item_id uuid, medication_name text, motivo text)
language sql
stable
security definer
set search_path to 'public'
as $$
  with o as (
    select patient_id from public.medication_orders where id = p_order
  ),
  r as (
    select * from public.farmacia_recetas_de((select patient_id from o), p_order)
     where estado = 'vigente'
  ),
  it as (
    select i.* from public.medication_order_items i
     where i.order_id = p_order and i.receta_via is not null
  )
  select it.id, it.medication_name, 'subida_sin_aprobar'
    from it
   where it.receta_via = 'subida' and it.receta_aprobada_at is null
  union all
  select it.id, it.medication_name, 'sin_receta'
    from it
   where it.receta_via = 'solicitar'
     and not exists (
       select 1 from r
        where r.clinical_medication_id = it.clinical_medication_id
          and (it.pharmacy_product_id = any (r.producto_ids) or it.receta_cobertura = 'a_confirmar')
     )
  union all
  select it.id, it.medication_name, 'farmacia_confirma'
    from it
   where it.receta_via = 'solicitar'
     and it.receta_cobertura = 'a_confirmar'
     and it.receta_confirmada_at is null
  union all
  select null::uuid, r.medication_name, 'excede_envases'
    from r
    join (select clinical_medication_id, sum(quantity) as q from it
           where receta_via = 'solicitar' and clinical_medication_id is not null group by 1) s
      on s.clinical_medication_id = r.clinical_medication_id
   where s.q > r.max_envases
$$;

revoke all on function public.farmacia_items_receta_sin_resolver(uuid) from public, anon, authenticated;
grant execute on function public.farmacia_items_receta_sin_resolver(uuid) to service_role;

-- Lo que mira el médico para habilitar "Cobrar": cubierto exacto o por la droga.
create or replace function public.farmacia_solicitados_cubiertos(p_order uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select not exists (
    select 1
      from public.medication_order_items i
      join public.medication_orders mo on mo.id = i.order_id
      left join public.pharmacy_products p on p.id = i.pharmacy_product_id
     where i.order_id = p_order and i.receta_via = 'solicitar'
       and not exists (
         select 1 from public.farmacia_recetas_de(mo.patient_id, p_order) r
          where r.estado = 'vigente'
            and (i.pharmacy_product_id = any (r.producto_ids)
                 or (p.medication_match is not null
                     and public.farmacia_receta_misma_droga(
                           public.farmacia_texto_de_receta(r.clinical_medication_id), p.medication_match)))
       )
  )
$$;

-- ── 6 · La farmacia: ver y resolver ─────────────────────────────────────────
create or replace function public.farmacia_coberturas_a_confirmar(p_order uuid)
returns table (
  item_id uuid,
  producto text,
  producto_presentacion text,
  cantidad integer,
  confirmada_at timestamptz,
  receta_medicamento text,
  receta_droga text,
  receta_presentacion text,
  receta_concentracion text,
  receta_cantidad text,
  receta_indicacion text,
  profesional text,
  emitida_at timestamptz,
  verificador text,
  pdf_url text
)
language plpgsql
stable
security definer
set search_path to 'public'
as $$
begin
  if public.get_my_role() not in ('pharmacy_admin', 'pharmacy_operator', 'pharmacy_readonly', 'admin', 'super_admin') then
    raise exception 'No autorizado.' using errcode = '42501';
  end if;
  return query
    select i.id,
           i.medication_name,
           i.presentation,
           i.quantity,
           i.receta_confirmada_at,
           cm.medication_name,
           cm.nombre_droga,
           coalesce(cm.presentacion, cm.presentation),
           cm.concentration,
           cm.quantity,
           cm.dosage_text,
           pf.full_name,
           coalesce((cm.vigencia_desde::timestamp at time zone 'America/Argentina/Buenos_Aires'), cm.rcta_issued_at, cm.created_at),
           cm.rcta_verificador,
           cm.rcta_pdf_url
      from public.medication_order_items i
      join public.medication_orders mo on mo.id = i.order_id
      join public.clinical_medications cm on cm.id = i.clinical_medication_id
      left join public.profiles pf on pf.id = cm.professional_id
     where i.order_id = p_order
       and i.receta_cobertura = 'a_confirmar'
       and mo.payment_status in ('autorizado', 'pagado')
     order by i.created_at, i.id;
end;
$$;

revoke all on function public.farmacia_coberturas_a_confirmar(uuid) from public, anon;
grant execute on function public.farmacia_coberturas_a_confirmar(uuid) to authenticated;

create or replace function public.farmacia_confirmar_cobertura_receta(
  p_order     uuid,
  p_confirmar boolean,
  p_motivo    text default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_ord    public.medication_orders%rowtype;
  v_motivo text := nullif(btrim(coalesce(p_motivo, '')), '');
begin
  if public.get_my_role() not in ('pharmacy_admin', 'pharmacy_operator', 'admin', 'super_admin') then
    raise exception 'No autorizado.' using errcode = '42501';
  end if;

  select * into v_ord from public.medication_orders where id = p_order for update;
  if not found or v_ord.payment_status <> 'autorizado' or v_ord.status <> 'pendiente'
     or v_ord.receta_estado is distinct from 'farmacia_confirma' then
    raise exception 'Este pedido no está esperando que la farmacia confirme la receta.'
      using errcode = 'P0002', hint = 'pedido_no_disponible';
  end if;
  if not exists (select 1 from public.medication_order_items i
                  where i.order_id = p_order and i.receta_cobertura = 'a_confirmar'
                    and i.receta_confirmada_at is null) then
    raise exception 'Este pedido no tiene recetas para confirmar.' using errcode = 'P0002';
  end if;

  perform set_config('healthier.receta_rpc', '1', true);

  if not p_confirmar then
    if v_motivo is null then
      raise exception 'Dejá el motivo del rechazo.' using errcode = '22023';
    end if;
    update public.medication_orders
       set receta_estado = 'rechazada', receta_motivo_rechazo = v_motivo
     where id = p_order;  -- el trigger de la 254 libera la retención y cancela
    return jsonb_build_object('estado', 'rechazada');
  end if;

  update public.medication_order_items
     set receta_confirmada_at = now(), receta_confirmada_por = auth.uid()
   where order_id = p_order and receta_cobertura = 'a_confirmar' and receta_confirmada_at is null;

  -- Vuelve al estado de antes para que el cobro (y el barrido, si la llamada se
  -- pierde) lo tome. mp-capture re-valida todo: si falta algo, no cobra.
  update public.medication_orders
     set receta_estado = case when receta_medico_id is not null then 'en_curso' else 'pendiente' end
   where id = p_order;

  perform public.llamar_edge_function('mp-capture',
    jsonb_build_object('action', 'capture-pharmacy-order', 'orderId', p_order));

  return jsonb_build_object('estado', 'confirmada_cobrando');
end;
$$;

revoke all on function public.farmacia_confirmar_cobertura_receta(uuid, boolean, text) from public, anon;
grant execute on function public.farmacia_confirmar_cobertura_receta(uuid, boolean, text) to authenticated;

-- ── 7 · La receta subida también se puede resolver en 'farmacia_confirma' ────
-- (pedido mixto: el médico ya hizo su receta y la farmacia tiene las dos cosas
-- para mirar). Igual a la 258, con el estado nuevo en la lista.
create or replace function public.farmacia_resolver_receta_subida(
  p_order   uuid,
  p_aprobar boolean,
  p_motivo  text default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_ord     public.medication_orders%rowtype;
  v_motivo  text := nullif(btrim(coalesce(p_motivo, '')), '');
  v_solic   boolean;
begin
  if public.get_my_role() not in ('pharmacy_admin', 'pharmacy_operator', 'admin', 'super_admin') then
    raise exception 'No autorizado.' using errcode = '42501';
  end if;

  select * into v_ord from public.medication_orders where id = p_order for update;
  if not found or v_ord.payment_status <> 'autorizado' or v_ord.status <> 'pendiente'
     or v_ord.receta_estado not in ('pendiente', 'en_curso', 'farmacia_confirma') then
    raise exception 'Este pedido no está esperando una receta.' using errcode = 'P0002', hint = 'pedido_no_disponible';
  end if;
  if not exists (select 1 from public.medication_order_items i
                  where i.order_id = p_order and i.receta_via = 'subida' and i.receta_aprobada_at is null) then
    raise exception 'Este pedido no tiene recetas subidas para resolver.' using errcode = 'P0002';
  end if;

  perform set_config('healthier.receta_rpc', '1', true);

  if not p_aprobar then
    if v_motivo is null then
      raise exception 'Dejá el motivo del rechazo.' using errcode = '22023';
    end if;
    update public.medication_orders
       set receta_estado = 'rechazada', receta_motivo_rechazo = v_motivo
     where id = p_order;
    return jsonb_build_object('estado', 'rechazada');
  end if;

  update public.medication_order_items
     set receta_aprobada_at = now()
   where order_id = p_order and receta_via = 'subida' and receta_aprobada_at is null;

  v_solic := exists (select 1 from public.medication_order_items i
                      where i.order_id = p_order and i.receta_via = 'solicitar');

  perform public.llamar_edge_function('mp-capture',
    jsonb_build_object('action', 'capture-pharmacy-order', 'orderId', p_order));

  if v_solic then
    return jsonb_build_object('estado', 'aprobada_esperando_medico');
  end if;
  return jsonb_build_object('estado', 'aprobada_cobrando');
end;
$$;

revoke all on function public.farmacia_resolver_receta_subida(uuid, boolean, text) from public, anon;
grant execute on function public.farmacia_resolver_receta_subida(uuid, boolean, text) to authenticated;

-- ── 8 · Avisos y tablero del médico ─────────────────────────────────────────
-- Volver de 'farmacia_confirma' a 'en_curso' no es "un médico tomó tu pedido".
create or replace function public.avisar_pedido_al_paciente()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.receta_estado = 'en_curso' and old.receta_estado is distinct from 'en_curso'
     and old.receta_estado is distinct from 'farmacia_confirma' then
    perform public.enviar_push_tipo(
      new.patient_id, 'pedido-receta-tomado',
      jsonb_build_object('orderId', new.id)
    );
    return new;
  end if;

  if new.payment_status = 'pagado'
     and old.payment_status is distinct from 'pagado' then
    perform public.enviar_push_tipo(
      new.patient_id,
      case when old.payment_status = 'autorizado' then 'pedido-receta-lista' else 'pedido-confirmado' end,
      jsonb_build_object('orderId', new.id)
    );
    return new;
  end if;

  if new.status is distinct from old.status
     and new.status in ('enviado', 'entregado', 'cancelado') then
    perform public.enviar_push_tipo(
      new.patient_id,
      case when new.status = 'cancelado' and old.payment_status = 'autorizado'
           then 'pedido-receta-liberado' else 'pedido-' || new.status end,
      jsonb_build_object('orderId', new.id)
    );
  end if;
  return new;
end;
$$;

-- "Hoy" del médico: lo que mandó a la farmacia a confirmar también lo resolvió él.
create or replace function public.medico_pedidos_de_receta_hoy()
returns table (order_id uuid, receta_estado text, resuelto_at timestamptz, paciente_nombre text,
               paciente_telefono text, items jsonb, total numeric, motivo text)
language plpgsql
stable
security definer
set search_path to 'public'
as $$
declare
  v_desde timestamptz := date_trunc('day', now() at time zone 'America/Argentina/Buenos_Aires')
                         at time zone 'America/Argentina/Buenos_Aires';
begin
  if auth.uid() is null or not public.es_medico_healthier(auth.uid()) then
    raise exception 'No autorizado.' using errcode = '42501';
  end if;

  return query
    select mo.id,
           mo.receta_estado,
           coalesce(mo.receta_resuelta_at, mo.updated_at),
           pf.full_name,
           pf.phone,
           (select coalesce(jsonb_agg(jsonb_build_object(
                     'nombre', i.medication_name,
                     'presentacion', i.presentation,
                     'cantidad', i.quantity,
                     'via', i.receta_via) order by i.created_at), '[]'::jsonb)
              from public.medication_order_items i where i.order_id = mo.id),
           mo.total,
           mo.receta_motivo_rechazo
      from public.medication_orders mo
      join public.profiles pf on pf.id = mo.patient_id
     where mo.receta_medico_id = auth.uid()
       and mo.receta_estado in ('resuelta', 'rechazada', 'farmacia_confirma')
       and coalesce(mo.receta_resuelta_at, mo.updated_at) >= v_desde
     order by 3 desc;
end;
$$;
