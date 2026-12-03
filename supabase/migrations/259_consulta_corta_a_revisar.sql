-- ─────────────────────────────────────────────────────────────────────────────
-- 259 · Videoconsulta de menos de 2 minutos juntos → "a revisar", no `completed`
--       (Mateo, 2026-12-03)
--
-- Casos reales en producción:
--   · 51c075cb (03/12): la profesional entró sin cámara; la paciente estuvo
--     ~1 minuto, no la vio ni la escuchó y se fue. La profesional apretó
--     terminar → `closing` → el cron la cerró `completed`. Cobrada sin atención.
--   · e107e4a3 (01/12): el paciente NUNCA entró a la llamada (Daily sólo tiene
--     a la profesional, en 3 sesiones). Mismo final: `closing` → `completed`.
--
-- Regla (spec de Mateo, ajustada el mismo día):
--   · Si profesional y paciente estuvieron juntos en la llamada menos del
--     umbral (120 s; arrancó en 1 minuto y Mateo lo subió el mismo día porque
--     51c075cb tuvo 62–63 s) — incluye 0: el paciente nunca entró, la consulta no pasa a
--     `completed`: pasa a `under_review` ("a revisar"), visible en
--     /super-admin/consultas con el motivo.
--   · Si el código de cierre fue verificado, hubo atención real: no se marca.
--   · Presencial y emergencias quedan afuera (no hay llamada que medir).
--   · Al paciente se le pregunta "¿Tuviste un problema? ¿Necesitás
--     reprogramar?" (en la web, en la app y por mail). "No, estuvo bien" →
--     `completed`. "Sí, reprogramar" → elige otro horario con el mismo
--     profesional y el turno vuelve a `confirmed` con el MISMO pago (es la
--     misma fila: no se cobra de nuevo ni se mueve plata).
--   · Nada automático con la plata: `under_review` no devuelve, no captura y
--     no cuenta en las ganancias del profesional (filtran `completed`).
--
-- Dónde se decide: en la base. Un trigger BEFORE UPDATE OF status intercepta
-- TODA llegada a `completed` desde `in_progress`/`closing` —el cron
-- `cerrar_consultas_colgadas`, `completar_cierre_de_consulta` del profesional,
-- o un UPDATE por la API— y la desvía a `under_review`. El front no decide
-- nada. Sólo admin/super admin cierran a mano sin desvío (es su escape).
--
-- Cómo se mide "juntos" (`segundos_juntos`):
--   1. Daily `/meetings?room=` (servidor, no lo puede tocar ningún cliente):
--      la Edge Function `medir-tiempo-juntos` lo pide apenas la consulta pasa a
--      `closing` y lo guarda con fuente 'daily'. El cron cierra `closing` 10
--      minutos después, así que en el camino normal la medición ya está.
--   2. Si todavía no hay medición de Daily, se calcula con la bitácora
--      (`consultation_events`): intervalos de cada lado (call_joined →
--      siguiente evento de ese lado) más lo que ve la web del profesional del
--      otro participante (call_participant_joined/left con owner=false), que
--      cubre al paciente de la app aunque la app no registre sus eventos.
--   Si después llega la medición de Daily y contradice a la de la bitácora, la
--   Edge Function corrige (ver el comentario allí).
--
-- El umbral vive en platform_settings.revision_umbral_segundos (120) para poder
-- moverlo sin migración.
-- ─────────────────────────────────────────────────────────────────────────────

-- ── 1 · Estado nuevo y transiciones ─────────────────────────────────────────
alter table public.consultations drop constraint if exists consultations_status_check;
alter table public.consultations add constraint consultations_status_check
  check (status in (
    'pending', 'confirmed', 'in_progress', 'closing', 'pending_pro_close',
    'completed', 'cancelled', 'no_show', 'expired', 'under_review'
  ));

create or replace function public.transicion_consulta_valida(p_desde text, p_hasta text)
returns boolean
language sql
immutable
as $$
  select (p_desde, p_hasta) in (
    ('pending',     'confirmed'),
    ('pending',     'cancelled'),
    ('pending',     'expired'),
    ('pending',     'in_progress'),
    ('confirmed',   'in_progress'),
    ('confirmed',   'cancelled'),
    ('confirmed',   'expired'),
    ('confirmed',   'no_show'),
    ('confirmed',   'completed'),
    ('in_progress', 'completed'),
    ('in_progress', 'cancelled'),
    ('in_progress', 'no_show'),
    ('in_progress', 'closing'),
    ('closing',     'completed'),
    -- 259: el cierre de una videoconsulta de menos de 1 minuto juntos se desvía
    ('in_progress', 'under_review'),
    ('closing',     'under_review'),
    ('confirmed',   'under_review'),  -- video completada sin pasar por la llamada
    -- 259: la salida de la revisión (sólo por `responder_revision_consulta` /
    -- `reprogramar_consulta_en_revision`, o admin; lo exige el trigger de abajo)
    ('under_review', 'completed'),
    ('under_review', 'confirmed'),
    ('under_review', 'cancelled'),
    ('pending_pro_close', 'completed'),
    ('pending_pro_close', 'cancelled')
  );
$$;

-- ── 2 · Columnas ────────────────────────────────────────────────────────────
alter table public.consultations
  add column if not exists segundos_juntos            int,
  add column if not exists segundos_juntos_fuente     text,
  add column if not exists segundos_juntos_medido_at  timestamptz,
  add column if not exists revision_motivo            text,
  add column if not exists revision_desde             timestamptz,
  add column if not exists revision_respuesta         text,
  add column if not exists revision_respondida_at     timestamptz,
  add column if not exists revision_resuelta_at       timestamptz,
  -- Aviso al equipo cuando la revisión sólo se resuelve a mano (ver §7quater).
  add column if not exists aviso_equipo_motivo        text,
  add column if not exists aviso_equipo_enviado_at    timestamptz;

alter table public.consultations drop constraint if exists consultations_revision_respuesta_check;
alter table public.consultations add constraint consultations_revision_respuesta_check
  check (revision_respuesta is null or revision_respuesta in ('reprogramar', 'estuvo_bien'));
alter table public.consultations drop constraint if exists consultations_segundos_juntos_fuente_check;
alter table public.consultations add constraint consultations_segundos_juntos_fuente_check
  check (segundos_juntos_fuente is null or segundos_juntos_fuente in ('daily', 'eventos'));

comment on column public.consultations.segundos_juntos is
  'Migración 259. Segundos que profesional y paciente estuvieron a la vez en la videollamada. Fuente en segundos_juntos_fuente (daily = API de Daily, eventos = bitácora).';
comment on column public.consultations.revision_motivo is
  'Migración 259. Por qué la consulta quedó a revisar (under_review) en vez de completed. Visible en /super-admin/consultas.';
comment on column public.consultations.revision_respuesta is
  'Migración 259. Respuesta del paciente a "¿Tuviste un problema? ¿Necesitás reprogramar?": reprogramar | estuvo_bien.';

-- A quién se le avisa cuando algo de esta feature se resuelve a mano (Mateo,
-- 2026-12-03: "a Nacho y al info de United sí o sí"). En staging se pisa con
-- una casilla de prueba: nunca se les manda desde staging.
alter table public.platform_settings
  add column if not exists avisos_equipo_emails text[] not null default '{}';
alter table public.platform_settings alter column avisos_equipo_emails set default '{}';
-- Las casillas reales sólo en producción (la base cuyas funciones viven en
-- aixjejdoofervrkggbkd); cualquier otra base —staging, una preview, una nueva—
-- queda con la casilla de prueba. Sólo si todavía no se cargó nada a mano.
do $$
declare
  v_base text;
begin
  select decrypted_secret into v_base from vault.decrypted_secrets where name = 'functions_base_url' limit 1;
  update public.platform_settings
     set avisos_equipo_emails = case
           when coalesce(v_base, '') like '%aixjejdoofervrkggbkd%'
             then array['arteaga.ignacio95@gmail.com', 'info@unitedhealth.com.ar']
           else array['healthier@marcopolo.agency']
         end
   where id = 1 and avisos_equipo_emails = '{}';
exception when others then
  raise warning 'avisos_equipo_emails: no se pudo leer el entorno (%); queda vacío', sqlerrm;
end;
$$;
comment on column public.platform_settings.avisos_equipo_emails is
  'Migración 259. Destinatarios del mail revision-equipo (consultas a revisar que necesitan acción del equipo).';

-- 120 s (Mateo, 2026-12-03): con 60 no entraba 51c075cb (62–63 s juntos).
alter table public.platform_settings
  add column if not exists revision_umbral_segundos int not null default 120;
alter table public.platform_settings alter column revision_umbral_segundos set default 120;
update public.platform_settings set revision_umbral_segundos = 120 where id = 1 and revision_umbral_segundos = 60;
comment on column public.platform_settings.revision_umbral_segundos is
  'Migración 259. Una videoconsulta con menos de estos segundos juntos queda a revisar en vez de completed.';

-- ── 3 · Medición por la bitácora ────────────────────────────────────────────
create or replace function public.segundos_juntos_por_eventos(p_consultation_id uuid)
returns int
language sql
stable
security definer
set search_path to 'public'
as $$
  with c as (
    select id, closing_started_at, revision_resuelta_at from public.consultations where id = p_consultation_id
  ),
  ev as (
    select e.created_at as t,
           case when e.actor_role in ('patient', 'titular') then 'patient'
                when e.actor_role = 'professional' then 'professional' end as lado,
           e.event,
           e.detail
      from public.consultation_events e
     where e.consultation_id = p_consultation_id
       and e.event in ('call_page_opened', 'call_joined', 'call_left',
                       'call_participant_joined', 'call_participant_left')
       -- Tras reprogramar, sólo cuenta la llamada nueva.
       and e.created_at > coalesce((select revision_resuelta_at from c), '-infinity'::timestamptz)
  ),
  -- Fin de un intervalo propio: el siguiente evento de ese lado que lo corta
  -- (salió, recargó la página o volvió a entrar), si no el arranque del
  -- cierre, si no ahora.
  propio as (
    select a.lado,
           tstzrange(a.t, greatest(a.t, coalesce(
             (select min(b.t) from ev b
               where b.t > a.t
                 and ((b.lado = a.lado and b.event in ('call_left', 'call_page_opened', 'call_joined'))
                      -- el paciente que cierra la pestaña no manda call_left: lo
                      -- corta lo que vio la web del profesional (owner=false).
                      or (a.lado = 'patient' and b.event = 'call_participant_left'
                          and coalesce((b.detail->>'owner')::boolean, false) = false))),
             (select closing_started_at from c),
             now())), '[]') as r
      from ev a
     where a.event = 'call_joined' and a.lado is not null
  ),
  -- Lo que ve la web del profesional del OTRO participante (owner=false = el
  -- paciente). Cubre al paciente de la app, que no escribe la bitácora.
  visto as (
    select 'patient'::text as lado,
           tstzrange(a.t, greatest(a.t, coalesce(
             (select min(b.t) from ev b
               where b.t > a.t
                 and ((b.event = 'call_participant_left' and coalesce((b.detail->>'owner')::boolean, false) = false)
                      or (b.lado = 'professional' and b.event in ('call_left', 'call_page_opened')))),
             (select closing_started_at from c),
             now())), '[]') as r
      from ev a
     where a.event = 'call_participant_joined'
       and a.lado = 'professional'
       and coalesce((a.detail->>'owner')::boolean, true) = false
  ),
  todo as (select * from propio union all select * from visto),
  lados as (
    select range_agg(r) filter (where lado = 'patient')      as pac,
           range_agg(r) filter (where lado = 'professional') as pro
      from todo
  )
  select coalesce((
    select sum(extract(epoch from (upper(x) - lower(x))))::int
      from lados, unnest(coalesce(lados.pac * lados.pro, '{}'::tstzmultirange)) as x
  ), 0);
$$;

revoke all on function public.segundos_juntos_por_eventos(uuid) from public, anon, authenticated;

-- ── 4 · El desvío: completed → under_review ─────────────────────────────────
create or replace function public.revisar_cierre_corto()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_uid     uuid := auth.uid();
  v_admin   boolean := false;
  v_rpc     boolean := coalesce(current_setting('healthier.revision_rpc', true), '') = '1';
  v_umbral  int;
  v_seg     int;
  v_fuente  text;
begin
  if new.status is not distinct from old.status then
    return new;
  end if;
  if v_uid is not null then
    v_admin := coalesce(public.get_my_role(), '') in ('admin', 'super_admin');
  end if;

  -- La medición y la revisión no las escribe un cliente: si vienen en el mismo
  -- UPDATE que cambia el estado (p.ej. status='completed' con
  -- segundos_juntos=999, fuente='daily'), se descartan antes de decidir.
  if v_uid is not null and not v_admin and not v_rpc then
    new.segundos_juntos           := old.segundos_juntos;
    new.segundos_juntos_fuente    := old.segundos_juntos_fuente;
    new.segundos_juntos_medido_at := old.segundos_juntos_medido_at;
    new.revision_motivo           := old.revision_motivo;
    new.revision_desde            := old.revision_desde;
    new.revision_respuesta        := old.revision_respuesta;
    new.revision_respondida_at    := old.revision_respondida_at;
    new.revision_resuelta_at      := old.revision_resuelta_at;
    new.aviso_equipo_motivo       := old.aviso_equipo_motivo;
    new.aviso_equipo_enviado_at   := old.aviso_equipo_enviado_at;
  end if;

  -- Salir de la revisión: sólo por las RPC de abajo, el servidor o un admin.
  -- Se ignora en vez de cortar: `finalize_consultation` del paciente (cierre en
  -- dos manos) intenta completarla al volver de la llamada, y un error ahí le
  -- deshacía también el `patient_ended_at`.
  if old.status = 'under_review' and v_uid is not null and not v_admin and not v_rpc then
    new.status := old.status;
    return new;
  end if;

  -- Nadie la manda a revisión a mano salvo admin (el desvío lo hace este trigger).
  if new.status = 'under_review' and v_uid is not null and not v_admin then
    raise exception 'Transición de estado inválida: % → under_review', old.status
      using errcode = 'check_violation';
  end if;

  -- El desvío. Admin/super admin cierran a mano sin desvío: es su escape.
  if new.status = 'completed'
     -- `confirmed` también: una videoconsulta que se completa sin haber pasado
     -- por la llamada es justamente la que no se prestó.
     and old.status in ('in_progress', 'closing', 'confirmed')
     and not v_admin
     and coalesce(new.modality, 'video') <> 'presencial'
     and new.emergency_id is null
     -- El guardado (lo escribe verificar_codigo_de_cierre); el del mismo UPDATE no cuenta.
     and old.closing_code_verified_at is null then

    select coalesce(revision_umbral_segundos, 120) into v_umbral from public.platform_settings where id = 1;
    v_umbral := coalesce(v_umbral, 120);

    if new.segundos_juntos_fuente = 'daily' and new.segundos_juntos is not null then
      v_seg := new.segundos_juntos;
      v_fuente := 'daily';
    else
      v_seg := public.segundos_juntos_por_eventos(new.id);
      v_fuente := 'eventos';
      new.segundos_juntos := v_seg;
      new.segundos_juntos_fuente := v_fuente;
      new.segundos_juntos_medido_at := now();
    end if;

    if v_seg < v_umbral then
      new.status := 'under_review';
      new.completed_at := null;
      new.revision_desde := now();
      new.revision_respuesta := null;
      new.revision_respondida_at := null;
      new.revision_resuelta_at := null;
      new.aviso_equipo_motivo := null;
      new.aviso_equipo_enviado_at := null;
      new.revision_motivo := case
        when v_seg = 0 then 'El paciente no estuvo en la llamada junto al profesional'
        else format('Estuvieron juntos %s segundos en la llamada', v_seg)
      end;
    end if;
  end if;

  return new;
end;
$$;

comment on function public.revisar_cierre_corto() is
  'Migración 259. Desvía a under_review el cierre (→ completed) de una videoconsulta con menos de platform_settings.revision_umbral_segundos juntos y sin código verificado; protege la salida de under_review.';

-- Nombre con "a_" adelante: los BEFORE triggers corren en orden alfabético y
-- éste tiene que correr ANTES que `consultations_validar_transicion`, para que
-- la validación vea el estado final (closing → under_review).
drop trigger if exists consultations_a_revision_corta on public.consultations;
create trigger consultations_a_revision_corta
  before update of status on public.consultations
  for each row execute function public.revisar_cierre_corto();

-- Las columnas de revisión y de medición no las escribe un cliente.
create or replace function public.proteger_columnas_de_revision()
returns trigger
language plpgsql
-- SECURITY INVOKER a propósito: `current_user` es 'authenticated' en un UPDATE
-- directo por la API y el dueño de la función adentro de una RPC SECURITY
-- DEFINER (verificar_codigo_de_cierre, las de esta migración, el cron). Así se
-- distingue al cliente sin depender de flags.
set search_path to 'public'
as $$
begin
  if current_user not in ('authenticated', 'anon')
     or coalesce(public.get_my_role(), '') in ('admin', 'super_admin') then
    return new;
  end if;
  -- El desvío (consultations_a_revision_corta) ya puso la medición y la
  -- revisión en lo guardado o en lo que calculó él; acá sólo se frena lo que un
  -- cliente intente escribir por su cuenta, incluido el código verificado.
  if (new.closing_code_verified_at is distinct from old.closing_code_verified_at)
     or ((new.segundos_juntos is distinct from old.segundos_juntos
          or new.segundos_juntos_fuente is distinct from old.segundos_juntos_fuente
          or new.revision_motivo is distinct from old.revision_motivo
          or new.revision_desde is distinct from old.revision_desde
          or new.revision_respuesta is distinct from old.revision_respuesta
          or new.revision_respondida_at is distinct from old.revision_respondida_at
          or new.revision_resuelta_at is distinct from old.revision_resuelta_at
          or new.aviso_equipo_motivo is distinct from old.aviso_equipo_motivo
          or new.aviso_equipo_enviado_at is distinct from old.aviso_equipo_enviado_at)
         and not (new.status is distinct from old.status
                  and old.status in ('in_progress', 'closing', 'confirmed')
                  and new.status in ('completed', 'under_review'))) then
    raise exception 'Esos datos de la consulta no se pueden cambiar.'
      using errcode = 'check_violation', hint = 'revision_protegida';
  end if;
  return new;
end;
$$;

-- "zz_": corre después del desvío (alfabético), así ve lo que escribió.
drop trigger if exists consultations_zz_proteger_revision on public.consultations;
create trigger consultations_zz_proteger_revision
  before update on public.consultations
  for each row execute function public.proteger_columnas_de_revision();

-- ── 5 · Medir con Daily apenas se corta la llamada ──────────────────────────
create or replace function public.pedir_medicion_de_llamada()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  perform public.llamar_edge_function('medir-tiempo-juntos',
    jsonb_build_object('consultationId', new.id));
  return new;
end;
$$;
revoke all on function public.pedir_medicion_de_llamada() from public, anon, authenticated;

drop trigger if exists consultations_medir_llamada on public.consultations;
create trigger consultations_medir_llamada
  after update of status on public.consultations
  for each row
  -- `completed` también: un cierre directo desde in_progress (el profesional o
  -- el cron) se decide con la bitácora, y Daily corrige después si hace falta.
  when (old.status is distinct from new.status
        and (new.status in ('closing', 'under_review')
             or (new.status = 'completed' and old.status in ('in_progress', 'closing', 'confirmed')))
        and new.daily_room_name is not null
        and coalesce(new.modality, 'video') <> 'presencial')
  execute function public.pedir_medicion_de_llamada();

-- ── 6 · Avisar al paciente: mail con la pregunta ────────────────────────────
create or replace function public.avisar_consulta_a_revisar()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  perform public.enviar_mail(jsonb_build_object(
    'tipo', 'a-revisar',
    'consultationId', new.id
  ));
  return new;
end;
$$;
revoke all on function public.avisar_consulta_a_revisar() from public, anon, authenticated;

drop trigger if exists consultations_mail_a_revisar on public.consultations;
create trigger consultations_mail_a_revisar
  after update of status on public.consultations
  for each row
  when (new.status = 'under_review' and old.status is distinct from 'under_review')
  execute function public.avisar_consulta_a_revisar();

-- ── 6bis · La bitácora la sella el servidor ─────────────────────────────────
-- Un cliente no elige su rol ni la hora: el rol sale de quién es en la consulta
-- y la hora es la del servidor. Sin esto, el profesional podía insertar un
-- `call_joined` "del paciente" con fecha vieja y esquivar la revisión.
-- SECURITY INVOKER: `current_user` es 'authenticated' sólo en el insert directo
-- por la API; los triggers y RPC del servidor pasan sin tocar.
create or replace function public.sellar_evento_de_consulta()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_pro uuid;
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  new.created_at := now();
  new.actor_id := auth.uid();
  select professional_id into v_pro from public.consultations where id = new.consultation_id;
  new.actor_role := case when v_pro is not null and v_pro = auth.uid() then 'professional' else 'patient' end;
  return new;
end;
$$;

drop trigger if exists consultation_events_sellar on public.consultation_events;
create trigger consultation_events_sellar
  before insert on public.consultation_events
  for each row execute function public.sellar_evento_de_consulta();

-- ── 7quater · Aviso al equipo: lo que sólo se resuelve a mano ───────────────
-- Una vez por consulta (la marca `aviso_equipo_enviado_at` es la que evita el
-- duplicado). No se avisa por el simple paso a "a revisar": eso espera al
-- paciente. Sí cuando:
--   · el paciente quiere reprogramar una inmediata (no tiene agenda);
--   · quiere reprogramar y el profesional no tiene agenda cargada;
--   · quiere reprogramar y no encontró horario en 14 días (lo reporta su
--     pantalla con `avisar_sin_horarios_para_reprogramar`);
--   · dijo que quiere reprogramar y a las 24 h todavía no eligió horario.
create or replace function public.avisar_equipo_revision(p_consultation_id uuid, p_motivo text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_ok boolean;
begin
  perform set_config('healthier.revision_rpc', '1', true);
  update public.consultations
     set aviso_equipo_motivo = p_motivo,
         aviso_equipo_enviado_at = now()
   where id = p_consultation_id
     and status = 'under_review'
     and aviso_equipo_enviado_at is null
  returning true into v_ok;
  perform set_config('healthier.revision_rpc', '', true);
  if coalesce(v_ok, false) then
    perform public.enviar_mail(jsonb_build_object('tipo', 'revision-equipo', 'consultationId', p_consultation_id));
  end if;
end;
$$;
revoke all on function public.avisar_equipo_revision(uuid, text) from public, anon, authenticated;

-- La llama la pantalla del paciente cuando el selector no encontró ningún
-- horario. Sólo puede marcar su propia consulta, a revisar y con "reprogramar":
-- lo peor que puede hacer es mandarle un mail al equipo, una vez.
create or replace function public.avisar_sin_horarios_para_reprogramar(p_consultation_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_row public.consultations%rowtype;
begin
  select * into v_row from public.consultations where id = p_consultation_id;
  if not found or auth.uid() is null
     or (v_row.patient_id is distinct from auth.uid()
         and not public.es_titular_de(auth.uid(), v_row.patient_id)) then
    raise exception 'No autorizado';
  end if;
  if v_row.status = 'under_review' and v_row.revision_respuesta = 'reprogramar' then
    perform public.avisar_equipo_revision(p_consultation_id,
      'Quiere reprogramar y el profesional no tiene horarios libres en los próximos 14 días');
  end if;
end;
$$;
revoke all on function public.avisar_sin_horarios_para_reprogramar(uuid) from public, anon;
grant execute on function public.avisar_sin_horarios_para_reprogramar(uuid) to authenticated;

-- Cron: "quiere reprogramar" sin horario elegido a las 24 h.
create or replace function public.avisar_revisiones_trabadas()
returns int
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_id uuid;
  v_n int := 0;
begin
  for v_id in
    select id from public.consultations
     where status = 'under_review'
       and revision_respuesta = 'reprogramar'
       and aviso_equipo_enviado_at is null
       and revision_respondida_at < now() - interval '24 hours'
  loop
    perform public.avisar_equipo_revision(v_id, 'Quiere reprogramar y en 24 horas no eligió un horario');
    v_n := v_n + 1;
  end loop;
  -- Inmediata a revisar sin respuesta a los 3 días: la retención de la tarjeta
  -- vence a los ~7 y no se completa sola (ver completar_revisiones_sin_respuesta).
  for v_id in
    select id from public.consultations
     where status = 'under_review'
       and coalesce(is_on_demand, false)
       and revision_respuesta is null
       and aviso_equipo_enviado_at is null
       and revision_desde < now() - interval '3 days'
  loop
    perform public.avisar_equipo_revision(v_id, 'Consulta inmediata a revisar sin respuesta del paciente: la retención de la tarjeta vence en pocos días');
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;
revoke all on function public.avisar_revisiones_trabadas() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and not exists (select 1 from cron.job where jobname = 'avisar-revisiones-trabadas') then
    perform cron.schedule('avisar-revisiones-trabadas', '41 * * * *',
      $cron$select public.avisar_revisiones_trabadas()$cron$);
  end if;
end;
$$;

-- ── 7 · La respuesta del paciente ───────────────────────────────────────────
create or replace function public.responder_revision_consulta(
  p_consultation_id uuid,
  p_respuesta       text
)
returns public.consultations
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_row public.consultations%rowtype;
begin
  if p_respuesta not in ('reprogramar', 'estuvo_bien') then
    raise exception 'Respuesta inválida' using errcode = 'check_violation';
  end if;
  select * into v_row from public.consultations where id = p_consultation_id for update;
  if not found then
    raise exception 'Consulta no encontrada';
  end if;
  if auth.uid() is null
     or (v_row.patient_id is distinct from auth.uid()
         and not public.es_titular_de(auth.uid(), v_row.patient_id)) then
    raise exception 'No autorizado';
  end if;
  if v_row.status <> 'under_review' then
    raise exception 'Esta consulta ya no está en revisión.'
      using errcode = 'check_violation', hint = 'revision_cerrada';
  end if;

  perform set_config('healthier.revision_rpc', '1', true);

  if p_respuesta = 'estuvo_bien' then
    update public.consultations
       set status                 = 'completed',
           completed_at           = coalesce(completed_at, now()),
           revision_respuesta     = 'estuvo_bien',
           revision_respondida_at = now(),
           revision_resuelta_at   = now(),
           updated_at             = now()
     where id = p_consultation_id
    returning * into v_row;
  else
    -- Queda a revisar hasta que elija el horario nuevo.
    update public.consultations
       set revision_respuesta     = 'reprogramar',
           revision_respondida_at = now(),
           updated_at             = now()
     where id = p_consultation_id
    returning * into v_row;
  end if;

  perform set_config('healthier.revision_rpc', '', true);

  insert into public.consultation_events (consultation_id, actor_id, actor_role, event, detail)
  values (p_consultation_id, auth.uid(), 'patient', 'revision_respondida',
          jsonb_build_object('respuesta', p_respuesta));

  -- Lo que no se puede resolver solo: al equipo, ya.
  if p_respuesta = 'reprogramar' then
    if coalesce(v_row.is_on_demand, false) then
      perform public.avisar_equipo_revision(p_consultation_id,
        'Consulta inmediata: el paciente tuvo un problema y hay que resolverlo a mano');
    elsif not exists (select 1 from public.professional_schedules s where s.professional_id = v_row.professional_id) then
      perform public.avisar_equipo_revision(p_consultation_id,
        'Quiere reprogramar y el profesional no tiene agenda cargada');
    end if;
  end if;

  return v_row;
end;
$$;

revoke all on function public.responder_revision_consulta(uuid, text) from public, anon;
grant execute on function public.responder_revision_consulta(uuid, text) to authenticated;

-- El horario nuevo, con el mismo profesional y el mismo pago. La validación de
-- la agenda (franja, slot, libre, futuro) la hace el trigger de la 257, que
-- corre con el uid del paciente: esta función no la reescribe.
create or replace function public.reprogramar_consulta_en_revision(
  p_consultation_id uuid,
  p_scheduled_at    timestamptz
)
returns public.consultations
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_row public.consultations%rowtype;
  v_anterior timestamptz;
begin
  select * into v_row from public.consultations where id = p_consultation_id for update;
  if not found then
    raise exception 'Consulta no encontrada';
  end if;
  if auth.uid() is null
     or (v_row.patient_id is distinct from auth.uid()
         and not public.es_titular_de(auth.uid(), v_row.patient_id)) then
    raise exception 'No autorizado';
  end if;
  if v_row.status <> 'under_review' then
    raise exception 'Esta consulta ya no está en revisión.'
      using errcode = 'check_violation', hint = 'revision_cerrada';
  end if;
  if coalesce(v_row.is_on_demand, false) then
    -- Una inmediata no tiene agenda: la resuelve soporte.
    raise exception 'Esta consulta no se puede reprogramar desde acá. Escribinos y lo resolvemos.'
      using errcode = 'check_violation', hint = 'revision_inmediata';
  end if;

  v_anterior := v_row.scheduled_at;
  perform set_config('healthier.revision_rpc', '1', true);

  -- Primero vuelve a ser un turno vivo y se limpia lo de la llamada anterior;
  -- después se mueve el horario, así la 257 lo valida como cualquier turno.
  update public.consultations
     set status                   = 'confirmed',
         revision_respuesta       = 'reprogramar',
         revision_respondida_at   = coalesce(revision_respondida_at, now()),
         revision_resuelta_at     = now(),
         closing_started_at       = null,
         closing_notes            = null,
         closing_skipped_code_reason = null,
         closing_code_verified_at = null,
         closing_code_attempts    = 0,
         patient_ended_at         = null,
         professional_ended_at    = null,
         patient_waiting_since    = null,
         patient_admitted_at      = null,
         started_at               = null,
         completed_at             = null,
         duration_minutes         = null,
         segundos_juntos          = null,
         segundos_juntos_fuente   = null,
         segundos_juntos_medido_at = null,
         aviso_equipo_motivo      = null,
         aviso_equipo_enviado_at  = null,
         daily_room_url           = null,
         daily_room_name          = null,
         updated_at               = now()
   where id = p_consultation_id;

  update public.consultations
     set scheduled_at = p_scheduled_at,
         updated_at   = now()
   where id = p_consultation_id
  returning * into v_row;

  perform set_config('healthier.revision_rpc', '', true);

  insert into public.consultation_events (consultation_id, actor_id, actor_role, event, detail)
  values (p_consultation_id, auth.uid(), 'patient', 'revision_reprogramada',
          jsonb_build_object('anterior', v_anterior, 'nuevo', p_scheduled_at));

  perform public.enviar_mail(jsonb_build_object(
    'tipo', 'reprogramada', 'consultationId', p_consultation_id, 'anterior', v_anterior));

  return v_row;
end;
$$;

revoke all on function public.reprogramar_consulta_en_revision(uuid, timestamptz) from public, anon;
grant execute on function public.reprogramar_consulta_en_revision(uuid, timestamptz) to authenticated;

-- ── 7bis · Sin el push "el profesional confirmó tu turno" al reprogramar ────
-- Volver de la revisión a `confirmed` no es una confirmación del profesional:
-- el aviso que corresponde es el mail `reprogramada`. Misma función que la
-- 198/150, con la salida temprana para ese caso.
create or replace function public.avisar_estado_al_paciente()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if new.patient_id is null then return new; end if;
  if old.status = 'under_review' then return new; end if;
  if new.status = 'confirmed' then
    -- Consulta inmediata: "confirmada" no es un turno; ya se avisó al aceptar.
    if coalesce(new.is_on_demand, false) then return new; end if;
    perform public.enviar_push_tipo(
      new.patient_id, 'turno-confirmado', jsonb_build_object('consultationId', new.id));
  elsif new.status = 'in_progress' then
    perform public.enviar_push_tipo(
      new.patient_id, 'profesional-listo', jsonb_build_object('consultationId', new.id));
  end if;
  return new;
end; $function$;

-- ── 7ter · Sin respuesta en 7 días → completada (Mateo, 2026-12-03) ─────────
-- Si el paciente no contesta la pregunta, la consulta no queda a revisar para
-- siempre. Sólo las que nadie contestó: "quiere reprogramar" sin horario
-- elegido la sigue soporte a mano. No mueve plata: completar es lo que habría
-- pasado sin la revisión.
create or replace function public.completar_revisiones_sin_respuesta()
returns int
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_n int;
begin
  with hechas as (
    update public.consultations
       set status = 'completed',
           completed_at = coalesce(completed_at, now()),
           revision_resuelta_at = now(),
           -- Sin el mail de resumen una semana tarde de algo que quizás no pasó.
           mail_post_enviado_at = coalesce(mail_post_enviado_at, now()),
           updated_at = now()
     where status = 'under_review'
       and revision_respuesta is null
       and revision_desde < now() - interval '7 days'
       -- La inmediata tiene la tarjeta retenida y MP la suelta a los ~7 días:
       -- completarla ahí dispararía un cobro que ya no existe. Va al equipo
       -- antes (ver avisar_revisiones_trabadas).
       and not coalesce(is_on_demand, false)
    returning id
  )
  select count(*) into v_n from hechas;
  return v_n;
end;
$$;
revoke all on function public.completar_revisiones_sin_respuesta() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and not exists (select 1 from cron.job where jobname = 'completar-revisiones-sin-respuesta') then
    perform cron.schedule('completar-revisiones-sin-respuesta', '23 * * * *',
      $cron$select public.completar_revisiones_sin_respuesta()$cron$);
  end if;
end;
$$;

-- ── 8 · El cron que cierra lo colgado, agendado en todos los entornos ───────
-- (staging no lo tenía: la 089 lo agenda sólo si pg_cron ya estaba).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and not exists (select 1 from cron.job where jobname = 'cerrar-consultas-colgadas') then
    perform cron.schedule(
      'cerrar-consultas-colgadas',
      '*/15 * * * *',
      $cron$select public.cerrar_consultas_colgadas()$cron$
    );
  end if;
end;
$$;
