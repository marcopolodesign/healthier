#!/usr/bin/env node
/**
 * Chequeo de la consulta inmediata (on-demand).
 *
 *   node scripts/verificar-ondemand.mjs            # producción + staging
 *   node scripts/verificar-ondemand.mjs produccion # sólo producción
 *   node scripts/verificar-ondemand.mjs staging    # sólo staging
 *
 * **Le hace a la base exactamente la misma pregunta que hace el paciente**: por
 * cada vertical habilitada, ¿cuántos profesionales entran hoy al pool? Si la
 * respuesta es cero, la consulta inmediata está muerta para esa especialidad
 * aunque toda la app esté en verde.
 *
 * **Por qué existe.** El 2026-09-03 el on-demand estaba roto y nada avisaba: el
 * switch del profesional decía "Estás disponible", el build pasaba y no había
 * un solo error en ningún lado. El pool no mira `is_on_demand` (la intención)
 * sino `on_demand_last_seen_at` (la vigencia, 1 hora), y esa nunca se escribía:
 * prender el switch no arrancaba el latido hasta recargar la página. Le pasaba
 * a la cuenta demo y a una profesional real. Peor: como el pool venía siempre
 * vacío, la pantalla del paciente nunca llegaba al checkout y ahí había un
 * segundo bug —un crash de la pantalla entera— que era **inalcanzable** y por
 * eso invisible. Una feature muerta esconde todo lo que está detrás de ella.
 *
 * Por eso este chequeo no pregunta "¿deployó bien?" sino "¿alguien puede usarlo
 * ahora mismo?", y por eso conviene correrlo **todos los días**, no sólo
 * después de un deploy: la vigencia vence sola con el paso del tiempo.
 *
 * **Desde la guardia (migración 275, 2026-12-17)** la disponibilidad ya no vence
 * sola: la decide la base con las franjas semanales y el switch manual, e
 * `is_on_demand` + la vigencia son un espejo que renueva el cron
 * `guardia-sincronizar` cada minuto. Con la 275 aplicada, el chequeo además se
 * pone en rojo ante lo que rompería eso en silencio: el cron parado o fallando,
 * y el espejo desfasado de la regla (`guardia_disponible`) por más de 2 minutos.
 * "Nadie de guardia" sigue siendo un aviso, no una falla.
 *
 * Sólo lee. No escribe una sola fila, no toca Mercado Pago, no crea consultas.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const env = Object.fromEntries(
  readFileSync(join(homedir(), 'Local', '.env'), 'utf8')
    .split('\n').map(l => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2]])
)

const ENTORNOS = {
  produccion: { ref: 'aixjejdoofervrkggbkd' },
  staging:    { ref: 'itjhrvlzuqvyhqtffumc' },
}

// Espejo de `professionalService.search({ onDemand: true, onlyLive: true })` +
// `isPayable()` de `lib/onDemandPool.js`. Si allá cambia un filtro, acá también.
const SQL_POOL = `
  select vs.id                                                as vertical,
         vs.ondemand_price                                    as precio,
         count(pp.user_id) filter (
           where pp.is_verified
             and pp.is_active
             and pp.is_on_demand
             and pp.mp_connected
             and pp.on_demand_last_seen_at > now() - interval '1 hour'
         )                                                    as vivos,
         count(pp.user_id) filter (
           where pp.is_verified and pp.is_active and pp.is_on_demand
         )                                                    as declarados,
         count(pp.user_id) filter (
           where pp.is_verified and pp.is_active and pp.is_on_demand
             and pp.on_demand_last_seen_at is null
         )                                                    as sin_latido
    from vertical_settings vs
    left join specialties e on e.vertical_id = vs.id and e.parent_id is null
    left join professional_profiles pp on pp.specialty = e.slug
   where vs.enabled
   group by vs.id, vs.ondemand_price, vs.sort_order
   order by vs.sort_order
`

// El desfasaje que causó el incidente: intención declarada sin vigencia.
const SQL_SIN_VIGENCIA = `
  select p.email, pp.specialty
    from professional_profiles pp
    join profiles p on p.id = pp.user_id
   where pp.is_on_demand
     and pp.is_verified
     and pp.is_active
     and pp.on_demand_last_seen_at is null
   order by p.email
`

// ¿Está la 275? Sin ella (producción antes del pase) no hay guardia que revisar.
const SQL_TIENE_GUARDIA = `select to_regprocedure('public.guardia_disponible(uuid,timestamptz)') is not null as hay`

// El espejo contra la regla. Se ignoran los últimos 2 minutos (el cron corre
// cada minuto, así que en el borde de una franja puede haber un minuto de atraso).
const SQL_DESFASADOS = `
  select p.email, pp.specialty, pp.is_on_demand,
         public.guardia_disponible(pp.user_id, now()) as regla,
         public.guardia_disponible(pp.user_id, now() - interval '2 minutes') as regla_antes,
         pp.on_demand_last_seen_at
    from professional_profiles pp
    join profiles p on p.id = pp.user_id
   where (pp.is_on_demand is distinct from public.guardia_disponible(pp.user_id, now())
          and pp.is_on_demand is distinct from public.guardia_disponible(pp.user_id, now() - interval '2 minutes'))
      or (pp.is_on_demand and (pp.on_demand_last_seen_at is null
                               or pp.on_demand_last_seen_at < now() - interval '15 minutes'))
   order by p.email
`

const SQL_CRON = `
  select j.active,
         (select max(d.start_time) from cron.job_run_details d where d.jobid = j.jobid and d.status = 'succeeded') as ultimo_ok,
         (select d.status || ': ' || coalesce(d.return_message, '') from cron.job_run_details d
           where d.jobid = j.jobid order by d.start_time desc limit 1) as ultimo
    from cron.job j where j.jobname = 'guardia-sincronizar'
`

let fallas = 0
const ok   = (m) => console.log(`   ✅ ${m}`)
const mal  = (m) => { fallas++; console.log(`   ❌ ${m}`) }
const aviso = (m) => console.log(`   ⚠️  ${m}`)
const nota = (m) => console.log(`   ·  ${m}`)

async function consultar(ref, query) {
  const r = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.SUPABASE_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query }),
  })
  const cuerpo = await r.json()
  if (!Array.isArray(cuerpo)) throw new Error(JSON.stringify(cuerpo).slice(0, 200))
  return cuerpo
}

async function revisar(nombre, { ref }) {
  console.log(`\n═══ ${nombre.toUpperCase()} ═══`)

  // ── 1) La pregunta del paciente: ¿hay alguien para atenderme? ─────────────
  console.log('\n▸ Pool por vertical (lo que ve el paciente al pedir consulta inmediata)')
  let pool
  try {
    pool = await consultar(ref, SQL_POOL)
  } catch (e) {
    return mal(`no se pudo consultar el pool: ${e.message}`)
  }

  if (!pool.length) {
    aviso('no hay ninguna vertical habilitada para on-demand — nada que ofrecer')
  }

  /*
   * Sólo una de estas tres situaciones es un bug, y la distinción es la razón
   * de ser del script: **un chequeo que está en rojo siempre no lo mira nadie**,
   * que es exactamente cómo se pierden los incidentes que esto viene a evitar.
   *
   *  - Nadie prendió el switch → aviso. Es una decisión de las personas, no una
   *    falla del software. Con un pool de un médico, es lo normal de madrugada.
   *  - Prendido y la vigencia venció hace rato → aviso. Antes de la 275 era el
   *    TTL de una hora; con la guardia, el espejo lo revisa `revisarGuardia`.
   *  - Prendido y la vigencia **nunca se escribió** (`NULL`) → ❌ falla. Ése es
   *    el bug del 2026-09-03: el profesional cree que está disponible, y no hay
   *    forma de que el paciente lo vea nunca, ni esperando.
   */
  for (const v of pool) {
    const vivos = Number(v.vivos)
    const declarados = Number(v.declarados)
    const sinLatido = Number(v.sin_latido)
    if (vivos > 0) {
      ok(`${v.vertical}: ${vivos} disponible(s) ahora · $${v.precio ?? '—'}`)
    } else if (sinLatido > 0) {
      mal(`${v.vertical}: ${sinLatido} con el switch prendido y la vigencia SIN ESCRIBIR — ` +
          'creen estar disponibles y el paciente no los va a ver nunca (bug, no espera)')
    } else if (declarados > 0) {
      aviso(`${v.vertical}: 0 ahora — ${declarados} con el switch prendido y sin vigencia en la última hora`)
    } else {
      aviso(`${v.vertical}: nadie con el switch prendido — no hay a quién ofrecerle al paciente`)
    }
  }

  // ── 2) El desfasaje que lo causó ──────────────────────────────────────────
  console.log('\n▸ Profesionales con el switch prendido y sin vigencia')
  let huerfanos
  try {
    huerfanos = await consultar(ref, SQL_SIN_VIGENCIA)
  } catch (e) {
    return mal(`no se pudo consultar la vigencia: ${e.message}`)
  }

  if (!huerfanos.length) {
    ok('ninguno — a todos los que dicen estar disponibles se les escribió el latido')
  } else {
    // No suma falla propia: la falla real ya la reporta el pool de arriba. Acá
    // se nombra a quién le está pasando, que es lo accionable.
    aviso(`${huerfanos.length} con "Estás disponible" en su panel y sin latido — invisibles para el paciente:`)
    for (const h of huerfanos) nota(`${h.email} (${h.specialty})`)
    nota('se curan solos la próxima vez que abran su panel con el switch prendido')
  }

  try {
    await revisarGuardia(ref)
  } catch (e) {
    mal(`no se pudo revisar la guardia: ${e.message}`)
  }
}

async function revisarGuardia(ref) {
  const [{ hay }] = await consultar(ref, SQL_TIENE_GUARDIA)
  if (!hay) return nota('sin la migración 275 (guardia) en esta base — se revisa sólo la vigencia de 1 hora')

  console.log('\n▸ Guardia (275): el cron que mantiene el espejo')
  const cron = await consultar(ref, SQL_CRON)
  if (!cron.length) mal('no existe el cron guardia-sincronizar — las franjas no prenden ni apagan a nadie')
  else if (!cron[0].active) mal('el cron guardia-sincronizar está desactivado')
  else if (!cron[0].ultimo_ok || Date.now() - new Date(cron[0].ultimo_ok).getTime() > 5 * 60_000) {
    mal(`el cron guardia-sincronizar no corre bien hace más de 5 min (último: ${cron[0].ultimo ?? 'nunca'})`)
  } else ok('guardia-sincronizar corrió bien en los últimos 5 minutos')

  console.log('\n▸ Guardia (275): espejo contra la regla')
  const desf = await consultar(ref, SQL_DESFASADOS)
  if (!desf.length) ok('todos los profesionales figuran como dice su guardia')
  else {
    mal(`${desf.length} con la disponibilidad desfasada de su guardia (el paciente ve otra cosa que la regla):`)
    for (const d of desf) nota(`${d.email} (${d.specialty}) · figura ${d.is_on_demand ? 'disponible' : 'no disponible'}, la regla dice ${d.regla ? 'disponible' : 'no disponible'}`)
  }
}

const pedido = process.argv[2]
for (const [nombre, cfg] of Object.entries(ENTORNOS)) {
  if (pedido && pedido !== nombre) continue
  await revisar(nombre, cfg)
}

console.log(fallas === 0
  ? '\n✅ La consulta inmediata tiene con quién atender.\n'
  : `\n❌ ${fallas} falla(s) en la consulta inmediata (ver arriba).\n`)
process.exit(fallas === 0 ? 0 : 1)
