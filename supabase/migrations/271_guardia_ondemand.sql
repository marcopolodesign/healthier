-- ═══════════════════════════════════════════════════════════════════════════
-- 271 · Guardia on demand (super admin) + la vertical del "Sin disponibilidad"
-- ═══════════════════════════════════════════════════════════════════════════
--
-- Pedido de Mateo (2026-12-16, mocks aprobados en
-- docs/reports/guardia-ondemand/final-*): un calendario en
-- /super-admin/guardia que muestra, por vertical con consulta inmediata y por
-- franja, si hubo al menos un profesional conectado, y los pedidos que nadie
-- atendió.
--
-- Dos partes:
--
--   1. `recorrido_paciente.vertical` — el hito `sin_disponibilidad` (247) no
--      decía qué vertical había pedido el paciente. Desde ahora la web y la app
--      la mandan en la entrada (`vertical`) y `anotar_recorrido` la guarda si es
--      una vertical que existe (si no, null). Los hitos viejos quedan sin dato
--      (el panel los muestra en el carril "Sin dato"), salvo los de la web, cuya
--      ruta `/paciente/ondemand/<vertical>` ya la traía.
--
--   2. `guardia_ondemand(desde, hasta, incluir_prueba)` — security definer, sólo
--      super admin. Devuelve en un jsonb:
--        · verticales: las de tipo 'vertical' con consulta inmediata prendida
--          (enabled + precio), leídas de vertical_settings, con sus
--          especialidades (specialties.vertical_id; a Clínica también le suena
--          Pediatría, igual que en ondemand-despacho → TAMBIEN_SUENA).
--        · intervalos: cada conexión de un profesional que toca el rango, de
--          `conecto` al evento siguiente (`desconecto`/`vencio`), recortada al
--          rango, con las verticales que cubre.
--        · pedidos sin atender, de dos tipos:
--            'sin_disponibilidad' — hito del recorrido en consulta inmediata
--              (app:/ondemand/… o /paciente/ondemand/… en la web). El de
--              /paciente/reservar es otra cosa (turnos sin horarios) y no entra.
--              Un hito viejo de la web sin vertical que coincide con un pedido
--              del mismo paciente (−35 min…+1 min: la web lo volvía a anotar al
--              reabrir un pedido de hasta 30 min) es el "nadie aceptó" de ese
--              pedido: no se cuenta dos veces.
--            'nadie_acepto' — ondemand_requests vencido o cancelado sin que
--              nadie lo aceptara (las cancelaciones de los primeros 5 s no
--              cuentan: el paciente no llegó a esperar; mismo criterio que la 250).
--          Con "reservó turno": la primera consulta que sacó ese paciente en
--          las 24 h siguientes (fecha y estado del pago).
--      Cuentas de prueba (profiles.es_prueba, professional_profiles.solo_pruebas
--      y presencia_profesional_eventos.es_prueba) afuera, salvo incluir_prueba.
--
-- Control: `node scripts/test-guardia-ondemand.mjs` (staging).

-- ── 1. Vertical del pedido en el recorrido ───────────────────────────────────
alter table public.recorrido_paciente
  add column if not exists vertical text
  check (vertical is null or vertical ~ '^[a-z_]{2,40}$');

comment on column public.recorrido_paciente.vertical is
  'Migración 271: vertical pedida (vertical_settings.id) en el hito sin_disponibilidad de consulta inmediata. Null en hitos viejos o sin vertical.';

create or replace function public.anotar_recorrido(p_entradas jsonb)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid     uuid := auth.uid();
  v_e       jsonb;
  v_url     text;
  v_name    text;
  v_via     text;
  v_hito    text;
  v_vert    text;
  v_at      timestamptz;
  v_ult_url text;
  v_ult_hito text;
  v_ult_vert text;
  v_ult_at timestamptz;
  v_n       int := 0;
begin
  if v_uid is null then
    raise exception 'no autenticado' using errcode = '28000';
  end if;
  if p_entradas is null or jsonb_typeof(p_entradas) <> 'array'
     or jsonb_array_length(p_entradas) = 0 or jsonb_array_length(p_entradas) > 25 then
    return 0;
  end if;
  -- Sólo pacientes: el embudo es de ellos.
  if not exists (select 1 from public.profiles where id = v_uid and role = 'patient') then
    return 0;
  end if;

  for v_e in select value from jsonb_array_elements(p_entradas) loop
    if jsonb_typeof(v_e) <> 'object' then continue; end if;
    -- Defensa en el servidor (el cliente ya limpia): sin hash y, de la query,
    -- sólo utm_*. Así un token de magic link, un `code=` o un mail en la query
    -- nunca llegan a la tabla aunque un cliente viejo o modificado los mande.
    v_url  := split_part(coalesce(v_e->>'url', ''), '#', 1);
    if position('?' in v_url) > 0 then
      select split_part(v_url, '?', 1)
             || coalesce('?' || string_agg(q, '&'), '')
        into v_url
        from regexp_split_to_table(split_part(v_url, '?', 2), '&') q
       where q ~ '^utm_(source|medium|campaign|content|term|id)=[^&]{1,120}$';
    end if;
    v_url  := left(v_url, 300);
    v_name := left(coalesce(nullif(v_e->>'name', ''), v_url), 100);
    v_via  := v_e->>'via';
    v_hito := nullif(v_e->>'hito', '');
    if v_url = '' or v_via is null or v_via not in ('web', 'app') then continue; end if;
    -- Un mail en la ruta o en el nombre es un dato personal: no se guarda.
    if v_url ~ '@|%40' or v_name ~ '@' then continue; end if;
    if v_hito is not null and v_hito !~ '^[a-z_]{2,40}$' then continue; end if;

    -- 271: la vertical sólo acompaña a un hito y sólo si existe. Un valor raro
    -- no tira la entrada: se guarda sin vertical.
    v_vert := nullif(v_e->>'vertical', '');
    if v_hito is null or v_vert is null or v_vert !~ '^[a-z_]{2,40}$'
       or not exists (select 1 from public.vertical_settings where id = v_vert) then
      v_vert := null;
    end if;

    begin
      v_at := (v_e->>'at')::timestamptz;
    exception when others then
      v_at := null;
    end;
    -- La hora es del teléfono: si viene corrida (futuro o más de 2 días atrás)
    -- se usa la del servidor.
    if v_at is null or v_at > now() + interval '5 minutes' or v_at < now() - interval '2 days' then
      v_at := now();
    end if;

    -- Sin duplicados consecutivos:
    --   · pantalla: igual a la última PANTALLA (un hito en el medio no corta
    --     la racha — volver a la misma pantalla tras un hito no es nueva).
    --   · hito: igual a la última fila (el mismo hito dos veces seguidas).
    if v_hito is null then
      select url into v_ult_url from public.recorrido_paciente
       where user_id = v_uid and hito is null
       order by at desc, id desc limit 1;
      if found and v_ult_url = v_url then continue; end if;
    else
      select hito, vertical, at into v_ult_hito, v_ult_vert, v_ult_at from public.recorrido_paciente
       where user_id = v_uid
       order by at desc, id desc limit 1;
      -- Con vertical (271) cada intento cuenta: sólo se descarta el mismo
      -- hito con la misma vertical a menos de 30 s (doble disparo). Sin
      -- vertical, como siempre: el mismo hito seguido no se repite — así el
      -- hito que la web manda por `track` justo después del que lleva la
      -- vertical no duplica.
      if found and v_ult_hito is not distinct from v_hito
         and (v_vert is null
              or (v_ult_vert is not distinct from v_vert
                  and abs(extract(epoch from (v_at - v_ult_at))) < 30))
      then continue; end if;
    end if;

    insert into public.recorrido_paciente (user_id, at, url, name, via, hito, vertical)
    values (v_uid, v_at, v_url, v_name, v_via, v_hito, v_vert);
    v_n := v_n + 1;
  end loop;

  if v_n > 0 then
    delete from public.recorrido_paciente r
     where r.user_id = v_uid and r.hito is null
       and r.id not in (
         select id from public.recorrido_paciente
          where user_id = v_uid and hito is null
          order by at desc, id desc limit 100);
    -- El "Sin disponibilidad" de consulta inmediata no entra en el recorte de
    -- 50 (271): es la fuente de los pedidos sin atender de la guardia y una
    -- semana pasada no puede perder puntos. Tiene su propio tope: 200 por
    -- paciente, que alcanza para meses y no deja crecer la tabla sin fin.
    delete from public.recorrido_paciente r
     where r.user_id = v_uid and r.hito is not null
       and not (r.hito = 'sin_disponibilidad' and (r.url like 'app:/ondemand%' or r.url ~ '/paciente/ondemand(/|$)'))
       and r.id not in (
         select id from public.recorrido_paciente
          where user_id = v_uid and hito is not null
            and not (hito = 'sin_disponibilidad' and (url like 'app:/ondemand%' or url ~ '/paciente/ondemand(/|$)'))
          order by at desc, id desc limit 50);
    delete from public.recorrido_paciente r
     where r.user_id = v_uid and r.hito = 'sin_disponibilidad'
       and (r.url like 'app:/ondemand%' or r.url ~ '/paciente/ondemand(/|$)')
       and r.id not in (
         select id from public.recorrido_paciente
          where user_id = v_uid and hito = 'sin_disponibilidad'
            and (url like 'app:/ondemand%' or url ~ '/paciente/ondemand(/|$)')
          order by at desc, id desc limit 200);
  end if;

  return v_n;
end;
$$;

revoke all on function public.anotar_recorrido(jsonb) from public, anon;
grant execute on function public.anotar_recorrido(jsonb) to authenticated;

-- ── 2. RPC del panel ─────────────────────────────────────────────────────────
create or replace function public.guardia_ondemand(
  p_desde timestamptz,
  p_hasta timestamptz,
  p_incluir_prueba boolean default false
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_res jsonb;
begin
  if public.get_my_role() is distinct from 'super_admin' then
    raise exception 'sólo super admin' using errcode = '42501';
  end if;
  if p_desde is null or p_hasta is null or p_hasta <= p_desde
     or p_hasta - p_desde > interval '8 days' then
    raise exception 'rango inválido (hasta 8 días)' using errcode = '22023';
  end if;

  with
  verts as (
    select vs.id, vs.nombre, vs.color, vs.sort_order
      from vertical_settings vs
     where vs.tipo = 'vertical' and vs.enabled and vs.ondemand_price is not null
  ),
  -- Especialidad → vertical, igual que ondemand-despacho (especialidadesDe):
  -- sólo especialidades de primer nivel, y a Clínica también le suena el slug
  -- 'pediatria' (TAMBIEN_SUENA).
  esp as (
    select s.slug, s.vertical_id as vertical
      from specialties s
     where s.parent_id is null and s.vertical_id is not null
    union
    select 'pediatria', 'clinica'
  ),
  ev as (
    select e.professional_id, e.specialty, e.evento, e.momento,
           lead(e.momento) over (partition by e.professional_id order by e.momento, e.id) as siguiente
      from presencia_profesional_eventos e
      join professional_profiles pp on pp.user_id = e.professional_id
      join profiles pr on pr.id = e.professional_id
     where e.momento < p_hasta
       and e.momento >= p_desde - interval '30 days'
       and (p_incluir_prueba or (not e.es_prueba and not coalesce(pp.solo_pruebas, false) and not coalesce(pr.es_prueba, false)))
       -- Sólo quien el despacho haría sonar (verificado, activo, con MP). Es
       -- el estado de hoy, no el del momento: la base no guarda el histórico.
       and pp.is_verified and pp.is_active and pp.mp_connected
  ),
  intervalos as (
    select ev.professional_id, ev.specialty,
           ev.momento as inicio,
           -- Fin real, aunque caiga después del rango pedido (para el panel).
           coalesce((select min(e2.momento) from presencia_profesional_eventos e2
                      where e2.professional_id = ev.professional_id and e2.momento > ev.momento),
                    least(now(), coalesce(pp.on_demand_last_seen_at + interval '1 hour', now()))) as fin,
           greatest(ev.momento, p_desde) as desde,
           least(coalesce(ev.siguiente,
                          -- Conexión sin cierre todavía: hasta ahora, o hasta
                          -- que vence (último latido + 1 h) si el barrido no
                          -- llegó a anotarlo.
                          least(now(), coalesce(pp.on_demand_last_seen_at + interval '1 hour', now()))),
                 p_hasta) as hasta
      from ev
      join professional_profiles pp on pp.user_id = ev.professional_id
     where ev.evento = 'conecto'
  ),
  intervalos_ok as (
    select i.*, pr.full_name,
           coalesce((select jsonb_agg(distinct esp.vertical) from esp
                      where esp.slug = i.specialty and esp.vertical in (select id from verts)), '[]'::jsonb) as verticales
      from intervalos i
      join profiles pr on pr.id = i.professional_id
     where i.hasta > i.desde
  ),
  sin_disp as (
    select r.id::text as id, 'sin_disponibilidad'::text as tipo, r.at as momento, r.user_id as paciente_id,
           coalesce(r.vertical,
                    case when r.via = 'web' then substring(r.url from '/paciente/ondemand/([a-z_]+)') end) as vertical,
           r.vertical is not null as vertical_guardada, r.via
      from recorrido_paciente r
      join profiles pa on pa.id = r.user_id
     where r.hito = 'sin_disponibilidad'
       and r.at >= p_desde and r.at < p_hasta
       and (r.url like 'app:/ondemand%' or r.url ~ '/paciente/ondemand(/|$)')
       and (p_incluir_prueba or not coalesce(pa.es_prueba, false))
  ),
  sin_disp_ok as (
    -- Un hito WEB viejo sin vertical guardada que coincide con un pedido del
    -- mismo paciente es el "nadie aceptó" de ese pedido (la web lo anotaba
    -- con el mismo hito hasta la 271): ya cuenta por ondemand_requests. La app
    -- nunca lo hizo, así que sus hitos cuentan siempre.
    select s.* from sin_disp s
     where s.vertical_guardada
        or s.via is distinct from 'web'
        -- Desde la 271 todo "Sin disponibilidad" web real lleva la vertical: uno
        -- sin vertical es el "nadie aceptó" de un pedido (ya cuenta abajo).
        or (s.momento < timestamptz '2026-12-17 00:00-03' and not exists (
          select 1 from ondemand_requests o
           where o.patient_id = s.paciente_id
             and o.created_at between s.momento - interval '35 minutes' and s.momento + interval '1 minute'))
  ),
  nadie as (
    select o.id::text as id, 'nadie_acepto'::text as tipo, o.created_at as momento, o.patient_id as paciente_id,
           o.vertical, true as vertical_guardada
      from ondemand_requests o
      join profiles pa on pa.id = o.patient_id
     where o.accepted_by is null
       and (o.status = 'expired'
            or (o.status = 'cancelled' and coalesce(o.cancelled_at, o.created_at) > o.created_at + interval '5 seconds'))
       and o.created_at >= p_desde and o.created_at < p_hasta
       and (p_incluir_prueba or not coalesce(pa.es_prueba, false))
  ),
  pedidos as (
    select p.*, pa.full_name as paciente,
           (select jsonb_build_object('fecha', c.scheduled_at, 'creada', c.created_at,
                                      'estado', c.status, 'pago', c.payment_status,
                                      'inmediata', coalesce(c.is_on_demand, false))
              from consultations c
             where c.patient_id = p.paciente_id
               and c.created_at > p.momento
               and c.created_at <= p.momento + interval '24 hours'
             order by c.created_at
             limit 1) as reserva
      from (select id, tipo, momento, paciente_id, vertical from sin_disp_ok
            union all
            select id, tipo, momento, paciente_id, vertical from nadie) p
      join profiles pa on pa.id = p.paciente_id
  )
  select jsonb_build_object(
    'verticales', coalesce((
      select jsonb_agg(jsonb_build_object('id', v.id, 'nombre', v.nombre, 'color', v.color) order by v.sort_order, v.id)
        from verts v), '[]'::jsonb),
    'intervalos', coalesce((
      select jsonb_agg(jsonb_build_object(
               'professional_id', i.professional_id, 'nombre', i.full_name, 'specialty', i.specialty,
               'verticales', i.verticales, 'desde', i.desde, 'hasta', i.hasta, 'inicio', i.inicio, 'fin', i.fin) order by i.desde)
        from intervalos_ok i), '[]'::jsonb),
    'pedidos', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'tipo', p.tipo, 'momento', p.momento, 'paciente', p.paciente,
               -- Una vertical que ya no tiene consulta inmediata va como null
               -- ("Sin dato") para que el punto no quede sin carril.
               'vertical', case when p.vertical in (select id from verts) then p.vertical end,
               'reserva', p.reserva) order by p.momento)
        from pedidos p), '[]'::jsonb)
  ) into v_res;

  return v_res;
end;
$$;

comment on function public.guardia_ondemand(timestamptz, timestamptz, boolean) is
  'Migración 271: datos del calendario /super-admin/guardia — verticales con consulta inmediata, conexiones de profesionales y pedidos sin atender (sin_disponibilidad / nadie_acepto). Sólo super admin; rango ≤ 8 días.';

revoke all on function public.guardia_ondemand(timestamptz, timestamptz, boolean) from public, anon;
grant execute on function public.guardia_ondemand(timestamptz, timestamptz, boolean) to authenticated;
