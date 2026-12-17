-- ═══════════════════════════════════════════════════════════════════════════
-- 275 · La guardia del profesional para la consulta inmediata
-- ═══════════════════════════════════════════════════════════════════════════
--
-- Por qué (Mateo, 2026-12-16): la disponibilidad vencía sola a la hora del
-- último latido (`ON_DEMAND_PRESENCE_TTL_MS`, migraciones 066/190/233). Para
-- figurar había que tener la app abierta, así que casi nunca había médicos.
--
-- Las reglas nuevas, todas decididas acá (el cliente sólo muestra):
--   1. Franjas fijas semanales (`guardia_franjas`, ej. lun a vie 9 a 13). Dentro
--      de su franja el profesional figura disponible sin tener la app abierta.
--   2. Sin franjas, el switch manual queda prendido hasta que lo apague.
--   3. Si apaga en medio de una franja, queda apagado hasta la próxima franja
--      (`guardia_pausa_hasta` = fin del bloque actual) y ahí se prende solo.
--   4. Si prende a mano fuera de franja, queda prendido hasta que lo apague
--      (`guardia_manual`).
--   5. El reparto del despacho no cambia: el pedido les suena a todos los
--      elegibles y el primero que acepta se lo queda (191). Lo único que cambia
--      es quién es elegible: `puede_tomar_ondemand` ahora mira la guardia.
--
-- Cómo convive con lo que ya existe (los pacientes, el super admin, Customer.io,
-- el panel "Guardia on demand" y las apps viejas leen estas columnas):
--   · `is_on_demand`, `on_demand_since` y `on_demand_last_seen_at` pasan a ser
--     un ESPEJO que escribe la base: `is_on_demand` = "disponible ahora", la
--     vigencia se renueva sola (cron `guardia-sincronizar`, cada minuto) y se
--     borra al dejar de estar disponible. Todo lo que filtra por "latido de la
--     última hora" sigue funcionando sin tocarlo, con un minuto de demora como
--     máximo en los bordes de una franja.
--   · Escribir `is_on_demand` (el switch de la web y de la app, también las
--     versiones viejas) se interpreta como prender/apagar según las reglas 3 y 4
--     (trigger `guardia_aplicar`, reemplaza al de la 190).
--   · Cada cambio deja su evento en `presencia_profesional_eventos` por el
--     trigger de la 237/250, sin cambios: `conecto` al empezar a estar
--     disponible, `desconecto` al dejar de estarlo (motivo `manual` si lo hizo
--     el profesional, `otro` si fue el fin de la franja o el super admin).
--   · Quién puede tomar un pedido se calcula en el momento, sin esperar al
--     espejo: `guardia_disponible()`.
--
-- Control: `supabase/tests/guardia_275.sql` y `scripts/verificar-ondemand.mjs`.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 1. Datos ─────────────────────────────────────────────────────────────────

create table if not exists public.guardia_franjas (
  id               uuid primary key default gen_random_uuid(),
  professional_id  uuid not null references public.profiles(id) on delete cascade,
  -- ISO: 1 = lunes … 7 = domingo.
  dia              smallint not null check (dia between 1 and 7),
  desde            time not null,
  hasta            time not null,
  created_at       timestamptz not null default now(),
  check (desde < hasta),
  check (hasta <= time '24:00')
);

create index if not exists guardia_franjas_pro_idx on public.guardia_franjas (professional_id, dia);

comment on table public.guardia_franjas is
  'Franjas semanales de guardia para la consulta inmediata (hora de Buenos Aires). Se escriben sólo con guardia_guardar_franjas().';

alter table public.guardia_franjas enable row level security;

drop policy if exists guardia_franjas_select on public.guardia_franjas;
create policy guardia_franjas_select on public.guardia_franjas
  for select to authenticated
  using (professional_id = auth.uid() or public.get_my_role() in ('admin', 'super_admin'));

-- Escritura sólo por la función (valida y resincroniza en la misma transacción).
revoke all on public.guardia_franjas from anon, authenticated;
grant select on public.guardia_franjas to authenticated;

alter table public.professional_profiles
  add column if not exists guardia_manual      boolean not null default false,
  add column if not exists guardia_pausa_hasta timestamptz;

comment on column public.professional_profiles.guardia_manual is
  'Consulta inmediata prendida a mano: sigue prendida hasta que la apague (no vence). La escribe el trigger guardia_aplicar.';
comment on column public.professional_profiles.guardia_pausa_hasta is
  'La apagó en medio de una franja: no figura hasta este momento (fin del bloque), después la próxima franja la vuelve a prender.';
comment on column public.professional_profiles.is_on_demand is
  'Disponible ahora para consulta inmediata (espejo que escribe la base desde la 275: franja vigente o switch manual, menos el apagado temporal). Escribirlo es prender/apagar el switch.';

-- ── 2. El cálculo ────────────────────────────────────────────────────────────

-- Las franjas como intervalos concretos, desde el día anterior a `p_desde`
-- hasta `p_dias` días después (el día anterior cubre una franja que llega a las
-- 24:00 y se une con una que arranca a las 00:00).
create or replace function public.guardia_intervalos(p_user uuid, p_desde timestamptz, p_dias integer default 8)
returns table (ini timestamptz, fin timestamptz)
language sql
stable
security definer
set search_path to 'public'
as $$
  with dias as (
    select d::date as fecha
      from generate_series(
        (p_desde at time zone 'America/Argentina/Buenos_Aires')::date - 1,
        (p_desde at time zone 'America/Argentina/Buenos_Aires')::date + p_dias,
        interval '1 day') d
  )
  select (dias.fecha + f.desde) at time zone 'America/Argentina/Buenos_Aires',
         (dias.fecha + f.hasta) at time zone 'America/Argentina/Buenos_Aires'
    from dias
    join guardia_franjas f
      on f.professional_id = p_user
     and f.dia = extract(isodow from dias.fecha)::smallint
   order by 1;
$$;

-- Fin del bloque de franjas que contiene `p_ahora` (franjas pegadas cuentan
-- como una sola). NULL = fuera de franja.
create or replace function public.guardia_fin_bloque(p_user uuid, p_ahora timestamptz default now())
returns timestamptz
language plpgsql
stable
security definer
set search_path to 'public'
as $$
declare
  r     record;
  v_fin timestamptz;
begin
  for r in select * from public.guardia_intervalos(p_user, p_ahora, 8) order by ini loop
    if v_fin is null then
      if r.ini <= p_ahora and r.fin > p_ahora then v_fin := r.fin; end if;
    elsif r.ini <= v_fin and r.fin > v_fin then
      v_fin := r.fin;
    end if;
  end loop;
  return v_fin;
end;
$$;

-- Inicio de la próxima franja que todavía no empezó (después del bloque actual
-- si está dentro de uno).
create or replace function public.guardia_proxima(p_user uuid, p_ahora timestamptz default now())
returns timestamptz
language sql
stable
security definer
set search_path to 'public'
as $$
  select min(i.ini)
    from public.guardia_intervalos(p_user, p_ahora, 8) i
   where i.ini > coalesce(public.guardia_fin_bloque(p_user, p_ahora), p_ahora);
$$;

-- La regla, en un solo lugar: switch manual, o dentro de franja sin pausa.
create or replace function public.guardia_disponible(p_user uuid, p_ahora timestamptz default now())
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select coalesce(pp.guardia_manual, false)
      or (public.guardia_fin_bloque(p_user, p_ahora) is not null
          and (pp.guardia_pausa_hasta is null or pp.guardia_pausa_hasta <= p_ahora))
    from professional_profiles pp
   where pp.user_id = p_user;
$$;

revoke all on function public.guardia_intervalos(uuid, timestamptz, integer) from public, anon, authenticated;
revoke all on function public.guardia_fin_bloque(uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.guardia_proxima(uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.guardia_disponible(uuid, timestamptz) from public, anon, authenticated;

-- ── 3. Prender / apagar (el switch) ──────────────────────────────────────────
-- Reemplaza a `consulta_inmediata_late_al_prender` (190). Cualquier escritura de
-- `is_on_demand` que no venga de la sincronización es el switch:
--   · prender dentro de franja  → se levanta la pausa (sigue la franja);
--   · prender fuera de franja   → manual, sin vencimiento;
--   · apagar                    → sin manual y, dentro de franja, pausa hasta
--                                 el fin del bloque.
-- Después `is_on_demand` y la vigencia se recalculan con la regla, así que el
-- valor que mandó el cliente nunca queda escrito tal cual.
create or replace function public.guardia_aplicar()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_fin   timestamptz;
  v_disp  boolean;
  v_antes boolean := (tg_op = 'UPDATE' and coalesce(old.is_on_demand, false));
begin
  if coalesce(current_setting('healthier.guardia_sync', true), '') = 'on' then
    return new;
  end if;

  v_fin := public.guardia_fin_bloque(new.user_id, now());

  -- `guardia_manual` y `guardia_pausa_hasta` las escriben sólo las RPC de la
  -- guardia (marcan `healthier.guardia_rpc`). Cualquier otro guardado de la ficha
  -- —el upsert de Configuración manda la fila entera, leída quizá hace rato— las
  -- trae de vuelta como estaban: si no, guardar Tarifas apagaba la guardia.
  if coalesce(current_setting('healthier.guardia_rpc', true), '') <> 'on' then
    if tg_op = 'UPDATE' then
      new.guardia_manual      := old.guardia_manual;
      new.guardia_pausa_hasta := old.guardia_pausa_hasta;
    else
      new.guardia_manual      := false;
      new.guardia_pausa_hasta := null;
    end if;
  end if;

  -- Escribir `is_on_demand` es el switch (las apps viejas prenden/apagan así).
  -- En un INSERT sólo cuenta prender: un alta con el valor por defecto no es "apagar".
  if (tg_op = 'INSERT' and coalesce(new.is_on_demand, false))
     or (tg_op = 'UPDATE' and new.is_on_demand is distinct from old.is_on_demand) then
    if coalesce(new.is_on_demand, false) then
      new.guardia_pausa_hasta := null;
      if v_fin is null then new.guardia_manual := true; end if;
    else
      new.guardia_manual := false;
      new.guardia_pausa_hasta := v_fin;
    end if;
  end if;

  v_disp := coalesce(new.guardia_manual, false)
         or (v_fin is not null and (new.guardia_pausa_hasta is null or new.guardia_pausa_hasta <= now()));
  new.is_on_demand := v_disp;

  if v_disp and not v_antes then
    new.on_demand_since        := now();
    new.on_demand_last_seen_at := now();
  elsif v_disp then
    new.on_demand_since        := coalesce(new.on_demand_since, now());
    new.on_demand_last_seen_at := now();
  else
    new.on_demand_since        := null;
    new.on_demand_last_seen_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists professional_profiles_prender_es_latir on public.professional_profiles;
drop trigger if exists professional_profiles_guardia on public.professional_profiles;
create trigger professional_profiles_guardia
  before insert or update of is_on_demand, guardia_manual, guardia_pausa_hasta on public.professional_profiles
  for each row execute function public.guardia_aplicar();

-- ── 4. El espejo (cron cada minuto + después de guardar franjas) ─────────────
create or replace function public.guardia_sincronizar(p_user uuid default null)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_n integer;
begin
  perform set_config('healthier.guardia_sync', 'on', true);

  with calc as (
    select pp.user_id, coalesce(public.guardia_disponible(pp.user_id, now()), false) as disp
      from professional_profiles pp
     where (p_user is null or pp.user_id = p_user)
       and (pp.is_on_demand
            or pp.guardia_manual
            or pp.guardia_pausa_hasta is not null
            or pp.on_demand_since is not null
            or pp.on_demand_last_seen_at is not null
            or exists (select 1 from guardia_franjas f where f.professional_id = pp.user_id))
  )
  update professional_profiles pp
     set is_on_demand           = c.disp,
         on_demand_since        = case
                                    when c.disp and not pp.is_on_demand then now()
                                    when c.disp then coalesce(pp.on_demand_since, now())
                                    else null
                                  end,
         on_demand_last_seen_at = case when c.disp then now() else null end,
         guardia_pausa_hasta    = case when pp.guardia_pausa_hasta <= now() then null else pp.guardia_pausa_hasta end
    from calc c
   where pp.user_id = c.user_id
     and (c.disp is distinct from pp.is_on_demand
          or (c.disp and (pp.on_demand_since is null
                          or pp.on_demand_last_seen_at is null
                          or pp.on_demand_last_seen_at < now() - interval '10 minutes'))
          or (not c.disp and (pp.on_demand_since is not null or pp.on_demand_last_seen_at is not null))
          or pp.guardia_pausa_hasta <= now());
  get diagnostics v_n = row_count;

  perform set_config('healthier.guardia_sync', 'off', true);
  return v_n;
end;
$$;

revoke all on function public.guardia_sincronizar(uuid) from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('guardia-sincronizar')
      where exists (select 1 from cron.job where jobname = 'guardia-sincronizar');
    perform cron.schedule('guardia-sincronizar', '* * * * *', $cron$select public.guardia_sincronizar()$cron$);
    -- Ya no hay vencimiento: el aviso "en 10 minutos dejás de aparecer" no
    -- tiene sentido (y con la vigencia renovada por la base nunca saldría).
    perform cron.unschedule('avisar-disponibilidad-por-vencer')
      where exists (select 1 from cron.job where jobname = 'avisar-disponibilidad-por-vencer');
  end if;
end;
$$;

-- `professional_offline()` borraba la vigencia sin tocar el switch (066). Queda
-- sin efecto: el switch es la única forma de apagar.
create or replace function public.professional_offline()
returns void
language plpgsql
security invoker
as $$
begin
  -- No-op a propósito. Las apps anteriores a la guardia la llamaban cuando
  -- leían el switch apagado (incluso por un error de red): con el modelo nuevo
  -- eso pausaba la franja. Apagar es `guardia_cambiar(false)`.
  return;
end;
$$;

-- ── 5. Lo que usan las pantallas ─────────────────────────────────────────────

-- El estado para la barra del Inicio (app) y la línea del Inicio (web). Todo
-- calculado acá: el cliente no decide nada, sólo lo dibuja.
--   modo: 'franja' (disponible hasta `hasta`), 'manual' (sin vencimiento),
--         'pausa' (la apagó en franja; vuelve en `proxima`), 'apagado'.
create or replace function public.guardia_estado(p_user uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $$
declare
  v_user   uuid := coalesce(p_user, auth.uid());
  v_pp     record;
  v_fin    timestamptz;
  v_prox   timestamptz;
  v_hoy    smallint := extract(isodow from (now() at time zone 'America/Argentina/Buenos_Aires'))::smallint;
  v_modo   text;
begin
  if v_user is null then return null; end if;
  if v_user is distinct from auth.uid()
     and coalesce(public.get_my_role(), '') not in ('admin', 'super_admin')
     and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'guardia_estado: sin permiso' using errcode = '42501';
  end if;

  select guardia_manual, guardia_pausa_hasta into v_pp from professional_profiles where user_id = v_user;
  if not found then return null; end if;

  v_fin  := public.guardia_fin_bloque(v_user, now());
  v_prox := public.guardia_proxima(v_user, now());

  v_modo := case
    when v_pp.guardia_manual then 'manual'
    when v_fin is not null and (v_pp.guardia_pausa_hasta is null or v_pp.guardia_pausa_hasta <= now()) then 'franja'
    when v_fin is not null then 'pausa'
    else 'apagado'
  end;

  return jsonb_build_object(
    'disponible', v_modo in ('manual', 'franja'),
    'modo', v_modo,
    'hasta', case when v_modo = 'franja' then v_fin end,
    'proxima', v_prox,
    'ahora', to_char(now() at time zone 'America/Argentina/Buenos_Aires', 'HH24:MI'),
    'dia', v_hoy,
    'franjas', coalesce((
      select jsonb_agg(jsonb_build_object('dia', f.dia, 'desde', to_char(f.desde, 'HH24:MI'),
                                          'hasta', case when f.hasta = time '24:00' then '24:00' else to_char(f.hasta, 'HH24:MI') end)
                       order by f.dia, f.desde)
        from guardia_franjas f where f.professional_id = v_user), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.guardia_estado(uuid) from public, anon;
grant execute on function public.guardia_estado(uuid) to authenticated, service_role;

-- El switch. Es lo mismo que escribir `is_on_demand` (las apps viejas lo hacen
-- así y sigue valiendo), pero devuelve el estado ya calculado.
create or replace function public.guardia_cambiar(p_prendido boolean)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if auth.uid() is null then raise exception 'guardia_cambiar: sin sesión' using errcode = '42501'; end if;
  -- Primero el espejo al día: en el primer minuto de una franja (antes del cron)
  -- is_on_demand todavía dice false y "apagar" no habría puesto la pausa.
  perform public.guardia_sincronizar(auth.uid());
  perform set_config('healthier.guardia_rpc', 'on', true);
  -- Forzar la acción aunque el espejo ya tenga ese valor (ej. "prender" dentro
  -- de franja en pausa, donde is_on_demand ya está en false y pasa a true).
  update professional_profiles
     set is_on_demand = p_prendido
   where user_id = auth.uid()
     and is_on_demand is distinct from p_prendido;
  -- Prender fuera de franja estando ya disponible por la franja: no hay cambio
  -- de valor, pero el profesional pidió quedar prendido sin vencimiento.
  if p_prendido then
    update professional_profiles
       set guardia_manual = true
     where user_id = auth.uid()
       and not guardia_manual
       and public.guardia_fin_bloque(auth.uid(), now()) is null;
  end if;
  perform set_config('healthier.guardia_rpc', 'off', true);
  return public.guardia_estado(auth.uid());
end;
$$;

revoke all on function public.guardia_cambiar(boolean) from public, anon;
grant execute on function public.guardia_cambiar(boolean) to authenticated;

-- Guarda la semana entera de una vez (el botón "Guardar" del editor).
-- `p_franjas`: [{ "dia": 1, "desde": "09:00", "hasta": "13:00" }, …]
create or replace function public.guardia_guardar_franjas(p_franjas jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_user uuid := auth.uid();
  e      jsonb;
  v_dia  smallint;
  v_d    time;
  v_h    time;
begin
  if v_user is null then raise exception 'guardia_guardar_franjas: sin sesión' using errcode = '42501'; end if;
  if not exists (select 1 from professional_profiles where user_id = v_user) then
    raise exception 'guardia_guardar_franjas: sólo profesionales' using errcode = '42501';
  end if;
  if p_franjas is null or jsonb_typeof(p_franjas) <> 'array' then
    raise exception 'GUARDIA_FORMATO: se esperaba una lista de franjas' using errcode = '22023';
  end if;
  if jsonb_array_length(p_franjas) > 42 then
    raise exception 'GUARDIA_FORMATO: demasiadas franjas' using errcode = '22023';
  end if;

  create temp table if not exists _guardia_nuevas (dia smallint, desde time, hasta time) on commit drop;
  -- `where true`: por PostgREST corre pg_safeupdate, que rechaza un DELETE sin
  -- WHERE ("DELETE requires a WHERE clause") — el test SQL no lo ve.
  delete from _guardia_nuevas where true;

  for e in select * from jsonb_array_elements(p_franjas) loop
    begin
      v_dia := (e->>'dia')::smallint;
      v_d   := (e->>'desde')::time;
      v_h   := (e->>'hasta')::time;
    exception when others then
      raise exception 'GUARDIA_FORMATO: franja inválida' using errcode = '22023';
    end;
    if v_dia is null or v_dia not between 1 and 7 or v_d is null or v_h is null then
      raise exception 'GUARDIA_FORMATO: franja inválida' using errcode = '22023';
    end if;
    if extract(minute from v_d)::int % 15 <> 0 or extract(minute from v_h)::int % 15 <> 0
       or extract(second from v_d) <> 0 or extract(second from v_h) <> 0 then
      raise exception 'GUARDIA_MINUTOS: las franjas van de 15 en 15 minutos' using errcode = '22023';
    end if;
    if v_d >= v_h then
      raise exception 'GUARDIA_ORDEN: el fin de la franja tiene que ser posterior al inicio' using errcode = '22023';
    end if;
    insert into _guardia_nuevas values (v_dia, v_d, v_h);
  end loop;

  if exists (
    select 1 from _guardia_nuevas a join _guardia_nuevas b
      on a.dia = b.dia and a.ctid <> b.ctid and a.desde < b.hasta and b.desde < a.hasta
  ) then
    raise exception 'GUARDIA_SUPERPUESTAS: hay franjas superpuestas en el mismo día' using errcode = '22023';
  end if;

  -- Un guardado por vez por profesional (web y app a la vez dejaban la unión).
  perform 1 from professional_profiles where user_id = v_user for update;
  delete from guardia_franjas where professional_id = v_user;
  insert into guardia_franjas (professional_id, dia, desde, hasta)
  select v_user, dia, desde, hasta from _guardia_nuevas;

  -- La pausa era del bloque viejo: si las franjas cambian, deja de valer lo que
  -- no siga cayendo dentro de una franja nueva.
  -- La pausa dura hasta el fin del bloque NUEVO (o se va si ya no hay bloque).
  perform set_config('healthier.guardia_rpc', 'on', true);
  update professional_profiles
     set guardia_pausa_hasta = public.guardia_fin_bloque(v_user, now())
   where user_id = v_user
     and guardia_pausa_hasta is not null;
  perform set_config('healthier.guardia_rpc', 'off', true);

  perform public.guardia_sincronizar(v_user);
  return public.guardia_estado(v_user);
end;
$$;

revoke all on function public.guardia_guardar_franjas(jsonb) from public, anon;
grant execute on function public.guardia_guardar_franjas(jsonb) to authenticated;

-- ── 6. Quién puede tomar un pedido ───────────────────────────────────────────
-- Igual que la 193, con la guardia en lugar del latido de la última hora. Lo usa
-- la RLS de `ondemand_requests`, `accept_ondemand_request` y el aviso.
create or replace function public.puede_tomar_ondemand(p_user uuid, p_especialidades text[])
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from professional_profiles pp
     where pp.user_id = p_user
       and pp.specialty = any (p_especialidades)
       and pp.is_verified = true
       and pp.is_active = true
       and pp.mp_connected = true
       and public.guardia_disponible(pp.user_id, now())
       and exists (select 1 from mp_accounts ma where ma.professional_id = p_user and ma.active)
  );
$$;

comment on function public.puede_tomar_ondemand(uuid, text[]) is
  'Elegible para un pedido on-demand: verificado, activo, cuenta de MP activa y de guardia ahora (franja o switch manual, menos el apagado temporal — 275).';

-- Para `ondemand-despacho` ("¿hay alguien?" antes de guardar la tarjeta): la
-- misma regla que el aviso, en vez de repetirla en TypeScript.
create or replace function public.contar_elegibles_ondemand(p_especialidades text[], p_excluir uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::integer
    from professional_profiles pp
   where pp.user_id <> p_excluir
     and pp.specialty = any (p_especialidades)
     and public.puede_tomar_ondemand(pp.user_id, p_especialidades);
$$;

revoke all on function public.contar_elegibles_ondemand(text[], uuid) from public, anon, authenticated;
grant execute on function public.contar_elegibles_ondemand(text[], uuid) to service_role;

-- El aviso del pedido: urgente (canal propio en Android, time-sensitive en iOS),
-- con el texto del catálogo (`pro-consulta-inmediata`). El reparto no cambia:
-- a todos los elegibles a la vez.
create or replace function public.avisar_pedido_ondemand()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pro record;
  v_n   integer := 0;
begin
  for v_pro in
    select pp.user_id from professional_profiles pp
     where pp.user_id <> new.patient_id
       and public.puede_tomar_ondemand(pp.user_id, new.especialidades)
  loop
    perform public.enviar_push_tipo(
      v_pro.user_id,
      'pro-consulta-inmediata',
      jsonb_build_object('requestId', new.id, 'vertical', new.vertical, 'expiraEn', new.expires_at)
    );
    v_n := v_n + 1;
  end loop;

  update ondemand_requests set avisados = v_n where id = new.id;
  return new;
end;
$$;

-- ── 7. Los que ya estaban ────────────────────────────────────────────────────
-- Quien tenía la vigencia viva queda prendido a mano (sin vencimiento, como pidió
-- Mateo). Quien tenía el switch prendido pero ya vencido no estaba disponible
-- para nadie: se apaga, no se le inventa una disponibilidad que no declaró.
do $$
begin
  perform set_config('healthier.guardia_rpc', 'on', true);
  update public.professional_profiles
     set guardia_manual = true
   where is_on_demand
     and on_demand_last_seen_at >= now() - interval '1 hour'
     -- re-aplicar la migración no convierte en manual a quien ya usa franjas
     and not exists (select 1 from public.guardia_franjas f where f.professional_id = user_id);
  
  update public.professional_profiles
     set is_on_demand = false
   where is_on_demand
     and not guardia_manual
     and public.guardia_fin_bloque(user_id, now()) is null;  -- re-aplicar la migración no pausa a quien está en franja
  perform set_config('healthier.guardia_rpc', 'off', true);
end;
$$;
