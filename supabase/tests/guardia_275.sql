-- Verificación de la migración 275 — la guardia del profesional.
--
--   bash scripts/correr-test.sh guardia_275 staging
--
-- Usa SÓLO `profesional@healthier.app`. Termina SIEMPRE con un error a propósito
-- (no deja nada cambiado); el resultado viaja en el texto: `RESULTADO_275 ok` o
-- `RESULTADO_275 FALLA: …`.
do $$
declare
  v_pro    uuid;
  v_f      record;
  v_est    jsonb;
  v_falla  text := '';
  v_local  timestamp := now() at time zone 'America/Argentina/Buenos_Aires';
  v_dia    int := extract(isodow from (now() at time zone 'America/Argentina/Buenos_Aires'))::int;
  v_man    int := extract(isodow from (now() at time zone 'America/Argentina/Buenos_Aires') + interval '1 day')::int;
  v_desde  text;
  v_hasta  text;
  v_fin    timestamptz;
  v_n      int;
  v_err    text;
  v_fila   public.professional_profiles%rowtype;
begin
  select id into v_pro from public.profiles where email = 'profesional@healthier.app' and titular_id is null limit 1;
  if v_pro is null then raise exception 'RESULTADO_275 FALLA: no existe profesional@healthier.app'; end if;

  -- Franja de hoy que cubre "ahora" (de 15 en 15, sin pasar de 00:00–24:00).
  v_desde := to_char(greatest(date_trunc('day', v_local), date_trunc('hour', v_local) - interval '1 hour'), 'HH24:MI');
  v_hasta := case when date_trunc('hour', v_local) + interval '2 hours' >= date_trunc('day', v_local) + interval '1 day'
                  then '24:00' else to_char(date_trunc('hour', v_local) + interval '2 hours', 'HH24:MI') end;

  -- Arranque limpio: sin franjas, apagado.
  delete from public.guardia_franjas where professional_id = v_pro;
  update public.professional_profiles set is_on_demand = false, guardia_manual = false, guardia_pausa_hasta = null where user_id = v_pro;
  delete from public.presencia_profesional_eventos where professional_id = v_pro and registrado_at >= now();

  perform set_config('request.jwt.claims', json_build_object('sub', v_pro, 'role', 'authenticated')::text, true);
  set local role authenticated;

  -- 1 · Sin franjas: prender = manual, sin vencimiento.
  v_est := public.guardia_cambiar(true);
  if v_est->>'modo' <> 'manual' or (v_est->>'disponible')::boolean is not true then
    v_falla := v_falla || ' 1: prender sin franjas no dio manual (' || coalesce(v_est::text, 'null') || ');';
  end if;
  reset role;
  select * into v_f from public.professional_profiles where user_id = v_pro;
  if not v_f.is_on_demand or not v_f.guardia_manual or v_f.on_demand_since is null or v_f.on_demand_last_seen_at is null then
    v_falla := v_falla || ' 1: espejo mal al prender;';
  end if;
  if not exists (select 1 from public.presencia_profesional_eventos where professional_id = v_pro and evento = 'conecto' and registrado_at >= now()) then
    v_falla := v_falla || ' 1: sin evento conecto;';
  end if;

  -- 2 · Apagar fuera de franja: todo en cero, evento desconecto manual.
  set local role authenticated;
  v_est := public.guardia_cambiar(false);
  reset role;
  select * into v_f from public.professional_profiles where user_id = v_pro;
  if v_f.is_on_demand or v_f.guardia_manual or v_f.guardia_pausa_hasta is not null or v_f.on_demand_since is not null then
    v_falla := v_falla || ' 2: apagar no dejó todo apagado;';
  end if;
  if not exists (select 1 from public.presencia_profesional_eventos where professional_id = v_pro and evento = 'desconecto' and motivo = 'manual' and registrado_at >= now()) then
    v_falla := v_falla || ' 2: sin evento desconecto manual;';
  end if;

  -- 3 · Franja que cubre ahora: disponible sin tocar el switch.
  set local role authenticated;
  v_est := public.guardia_guardar_franjas(jsonb_build_array(jsonb_build_object('dia', v_dia, 'desde', v_desde, 'hasta', v_hasta)));
  reset role;
  select * into v_f from public.professional_profiles where user_id = v_pro;
  if v_est->>'modo' <> 'franja' or not v_f.is_on_demand or v_f.guardia_manual then
    v_falla := v_falla || ' 3: con franja vigente no quedó disponible (' || coalesce(v_est::text, 'null') || ');';
  end if;
  v_fin := (v_est->>'hasta')::timestamptz;
  if v_fin is null or v_fin <= now() then v_falla := v_falla || ' 3: hasta mal;'; end if;

  -- 4 · Apagar en franja: pausa hasta el fin del bloque; la semana que viene vuelve sola.
  set local role authenticated;
  v_est := public.guardia_cambiar(false);
  reset role;
  select * into v_f from public.professional_profiles where user_id = v_pro;
  if v_est->>'modo' <> 'pausa' or v_f.is_on_demand or v_f.guardia_pausa_hasta is distinct from v_fin then
    v_falla := v_falla || ' 4: apagar en franja no pausó hasta el fin (' || coalesce(v_est::text, 'null') || ');';
  end if;
  if public.guardia_disponible(v_pro, now() + interval '7 days') is not true then
    v_falla := v_falla || ' 4: la próxima franja no la vuelve a prender;';
  end if;
  if public.guardia_disponible(v_pro, v_fin + interval '1 minute') is true and v_hasta <> '24:00' then
    v_falla := v_falla || ' 4: sigue disponible después del fin de la franja;';
  end if;

  -- 5 · Prender en franja: se levanta la pausa, sin pasar a manual.
  set local role authenticated;
  v_est := public.guardia_cambiar(true);
  reset role;
  select * into v_f from public.professional_profiles where user_id = v_pro;
  if v_est->>'modo' <> 'franja' or not v_f.is_on_demand or v_f.guardia_manual or v_f.guardia_pausa_hasta is not null then
    v_falla := v_falla || ' 5: prender en franja mal (' || coalesce(v_est::text, 'null') || ');';
  end if;

  -- 6 · App vieja: escribe is_on_demand directo. Fuera de franja → manual.
  set local role authenticated;
  perform public.guardia_guardar_franjas(jsonb_build_array(jsonb_build_object('dia', v_man, 'desde', '09:00', 'hasta', '13:00')));
  update public.professional_profiles set is_on_demand = true where user_id = v_pro;
  reset role;
  select * into v_f from public.professional_profiles where user_id = v_pro;
  if v_dia <> v_man and (not v_f.is_on_demand or not v_f.guardia_manual) then
    v_falla := v_falla || ' 6: is_on_demand directo fuera de franja no quedó manual;';
  end if;
  set local role authenticated;
  update public.professional_profiles set is_on_demand = false where user_id = v_pro;
  reset role;
  select * into v_f from public.professional_profiles where user_id = v_pro;
  if v_f.is_on_demand or v_f.guardia_manual then v_falla := v_falla || ' 6: apagar directo mal;'; end if;
  if (public.guardia_estado(v_pro)->>'proxima') is null then v_falla := v_falla || ' 6: sin próxima franja;'; end if;

  -- 7 · Franjas pegadas = un bloque.
  set local role authenticated;
  perform public.guardia_guardar_franjas(jsonb_build_array(
    jsonb_build_object('dia', 1, 'desde', '09:00', 'hasta', '11:00'),
    jsonb_build_object('dia', 1, 'desde', '11:00', 'hasta', '13:00')));
  reset role;
  v_fin := public.guardia_fin_bloque(v_pro, ((date_trunc('week', v_local) + interval '7 days 10 hours') at time zone 'America/Argentina/Buenos_Aires'));
  if v_fin is distinct from ((date_trunc('week', v_local) + interval '7 days 13 hours') at time zone 'America/Argentina/Buenos_Aires') then
    v_falla := v_falla || ' 7: franjas pegadas no se unieron (' || coalesce(v_fin::text, 'null') || ');';
  end if;

  -- 8 · Validaciones del servidor.
  begin
    set local role authenticated;
    perform public.guardia_guardar_franjas('[{"dia":2,"desde":"09:00","hasta":"12:00"},{"dia":2,"desde":"11:00","hasta":"13:00"}]'::jsonb);
    reset role;
    v_falla := v_falla || ' 8: aceptó franjas superpuestas;';
  exception when others then
    reset role;
    get stacked diagnostics v_err = message_text;
    if v_err not like 'GUARDIA_SUPERPUESTAS%' then v_falla := v_falla || ' 8: error inesperado ' || v_err || ';'; end if;
  end;
  begin
    set local role authenticated;
    perform public.guardia_guardar_franjas('[{"dia":2,"desde":"09:10","hasta":"12:00"}]'::jsonb);
    reset role;
    v_falla := v_falla || ' 8: aceptó minutos sueltos;';
  exception when others then
    reset role;
    get stacked diagnostics v_err = message_text;
    if v_err not like 'GUARDIA_MINUTOS%' then v_falla := v_falla || ' 8: error inesperado ' || v_err || ';'; end if;
  end;
  begin
    set local role authenticated;
    insert into public.guardia_franjas (professional_id, dia, desde, hasta) values (v_pro, 3, '09:00', '10:00');
    reset role;
    v_falla := v_falla || ' 8: el cliente escribió la tabla directo;';
  exception when others then
    reset role;
  end;

  -- 9 · Sin franjas y sin manual: la sincronización lo deja apagado.
  set local role authenticated;
  perform public.guardia_guardar_franjas('[]'::jsonb);
  reset role;
  perform public.guardia_sincronizar(v_pro);
  select * into v_f from public.professional_profiles where user_id = v_pro;
  if v_f.is_on_demand or v_f.on_demand_since is not null then v_falla := v_falla || ' 9: quedó disponible sin franjas;'; end if;

  -- 10 · Elegibilidad del despacho: misma respuesta que la guardia.
  set local role authenticated;
  perform public.guardia_cambiar(true);
  reset role;
  select count(*) into v_n from public.professional_profiles pp
   where pp.user_id = v_pro and pp.is_verified and pp.is_active and pp.mp_connected
     and exists (select 1 from public.mp_accounts ma where ma.professional_id = v_pro and ma.active);
  if v_n = 1 and not public.puede_tomar_ondemand(v_pro, array[(select specialty from public.professional_profiles where user_id = v_pro)]) then
    v_falla := v_falla || ' 10: prendido y elegible, pero puede_tomar_ondemand dice que no;';
  end if;
  set local role authenticated;
  perform public.guardia_cambiar(false);
  reset role;
  if public.puede_tomar_ondemand(v_pro, array[(select specialty from public.professional_profiles where user_id = v_pro)]) then
    v_falla := v_falla || ' 10: apagado y puede_tomar_ondemand dice que sí;';
  end if;

  -- 12 · Guardar la ficha (upsert de Configuración con la fila entera, leída
  --      antes) NO toca la guardia. Antes apagaba el modo manual.
  set local role authenticated;
  perform public.guardia_cambiar(true);
  reset role;
  select * into v_fila from public.professional_profiles where user_id = v_pro;
  v_fila.guardia_manual := false;
  v_fila.guardia_pausa_hasta := now() + interval '1 hour';
  set local role authenticated;
  insert into public.professional_profiles (user_id, specialty, bio, guardia_manual, guardia_pausa_hasta)
    values (v_pro, v_fila.specialty, v_fila.bio, v_fila.guardia_manual, v_fila.guardia_pausa_hasta)
    on conflict (user_id) do update
      set guardia_manual = excluded.guardia_manual,
          guardia_pausa_hasta = excluded.guardia_pausa_hasta,
          bio = excluded.bio;
  update public.professional_profiles set guardia_manual = false where user_id = v_pro;
  reset role;
  select * into v_f from public.professional_profiles where user_id = v_pro;
  if not v_f.guardia_manual or not v_f.is_on_demand or v_f.guardia_pausa_hasta is not null then
    v_falla := v_falla || ' 12: guardar la ficha cambió la guardia;';
  end if;
  set local role authenticated;
  perform public.guardia_cambiar(false);
  reset role;

  -- 11 · Otro profesional no lee el estado ajeno.
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
    set local role authenticated;
    perform public.guardia_estado(v_pro);
    reset role;
    v_falla := v_falla || ' 11: un tercero leyó la guardia ajena;';
  exception when others then
    reset role;
  end;

  if v_falla = '' then raise exception 'RESULTADO_275 ok'; else raise exception 'RESULTADO_275 FALLA:%', v_falla; end if;
end $$;
