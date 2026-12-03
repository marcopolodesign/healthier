#!/usr/bin/env node
/**
 * Control de "consultas cortas" (migración 259) — SÓLO STAGING.
 *
 *   node scripts/verificar-consultas-cortas.mjs
 *
 * Falla si una videoconsulta con menos de 1 minuto juntos (umbral en
 * platform_settings.revision_umbral_segundos) se cierra como `completed`.
 * Reproduce con datos de staging los dos casos reales de producción:
 *
 *   · e107e4a3 (01/12): el paciente nunca entró; la profesional entró y salió
 *     tres veces, terminó → closing → el cron la completó.
 *   · 51c075cb (03/12): juntos ~1 minuto, la profesional terminó → closing →
 *     el cron la completó. Con los tiempos reales (62–63 s) queda POR ENCIMA
 *     del umbral de 60 s: se prueba igual, para que el día que se mueva el
 *     umbral se vea acá.
 *
 * Y los bordes: 40 s juntos por el cierre del profesional, código verificado
 * con 0 s (completed), respuestas del paciente ("estuvo bien" → completed;
 * "reprogramar" → turno nuevo `confirmed` con el mismo pago), y que ni el
 * paciente ni el profesional puedan sacar una consulta de la revisión por la
 * API.
 *
 * Los eventos van con fechas inventadas en el pasado (la medición por la
 * bitácora). Las salas son inventadas, así que la medición de Daily no
 * participa: eso lo cubre `medir-tiempo-juntos` (ver catchup).
 * Borra todo lo que crea.
 */
import { createClient } from '@supabase/supabase-js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const leerEnv = (ruta) => {
  try {
    return Object.fromEntries(
      readFileSync(ruta, 'utf8').split('\n')
        .filter(l => l.includes('=') && !l.trimStart().startsWith('#'))
        .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')] }),
    )
  } catch { return {} }
}
const env = { ...leerEnv(join(homedir(), 'Local', '.env')) }
const URL = env.HEALTHIER_STAGING_SUPABASE_URL
const ANON = env.HEALTHIER_STAGING_SUPABASE_ANON_KEY
const SERVICE = env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY
if (!URL || !SERVICE || !ANON) { console.error('Faltan HEALTHIER_STAGING_* en ~/Local/.env'); process.exit(1) }
if (URL.includes('aixjejdoofervrkggbkd')) { console.error('Esto es producción. Sólo staging.'); process.exit(1) }

const admin = createClient(URL, SERVICE, { auth: { persistSession: false } })

let fallos = 0
const ok = m => console.log(`  ✅ ${m}`)
const mal = m => { fallos++; console.log(`  ❌ ${m}`) }
const nota = m => console.log(`  ·  ${m}`)

async function sesion(email) {
  const { data, error } = await admin.auth.admin.generateLink({ type: 'magiclink', email })
  if (error) throw new Error(`magic link ${email}: ${error.message}`)
  const c = createClient(URL, ANON, { auth: { persistSession: false } })
  const { data: s, error: e2 } = await c.auth.verifyOtp({ token_hash: data.properties.hashed_token, type: 'magiclink' })
  if (e2) throw new Error(`sesión ${email}: ${e2.message}`)
  return { c, id: s.user.id }
}

const creadas = []
const hace = (seg, base = Date.now()) => new Date(base - seg * 1000).toISOString()

/** Consulta de video en `closing`, con la bitácora que se le pase (seg relativos al inicio). */
async function consultaCerrando(ctx, eventos, { codigoVerificado = false, cierreHaceMin = 15, inmediata = false } = {}) {
  const inicio = Date.now() - (cierreHaceMin * 60 + 600) * 1000
  const { data: c, error } = await admin.from('consultations').insert({
    patient_id: ctx.paciente.id,
    professional_id: ctx.pro.id,
    status: 'confirmed',
    modality: 'video',
    scheduled_at: new Date(inicio).toISOString(),
    payment_status: 'exempt',
    daily_room_url: 'https://healthier.daily.co/sala-de-prueba-259',
    daily_room_name: 'sala-de-prueba-259',
    is_on_demand: inmediata,
    mail_reserva_enviado_at: new Date().toISOString(),
  }).select('id').single()
  if (error) throw new Error(`no se pudo crear la consulta: ${error.message}`)
  creadas.push(c.id)
  const filas = eventos.map(([s, actor_role, event, detail]) => ({
    consultation_id: c.id, actor_role, event, detail: detail ?? null,
    created_at: new Date(inicio + s * 1000).toISOString(),
  }))
  if (filas.length) {
    const { error: eEv } = await admin.from('consultation_events').insert(filas)
    if (eEv) throw new Error(`eventos: ${eEv.message}`)
  }
  await admin.from('consultations').update({ status: 'in_progress' }).eq('id', c.id)
  const cierre = { status: 'closing', closing_started_at: hace(cierreHaceMin * 60) }
  if (codigoVerificado) cierre.closing_code_verified_at = hace(cierreHaceMin * 60 + 30)
  const { error: eC } = await admin.from('consultations').update(cierre).eq('id', c.id)
  if (eC) throw new Error(`pasar a closing: ${eC.message}`)
  return c.id
}

const leer = async id => (await admin.from('consultations')
  .select('status, segundos_juntos, segundos_juntos_fuente, revision_motivo, revision_respuesta, scheduled_at, payment_status, completed_at')
  .eq('id', id).single()).data

/** El próximo horario libre de la agenda del profesional (lunes a viernes 15:00 ART). */
function proximoTurno(diasMin = 2) {
  const d = new Date(Date.now() + diasMin * 86400_000)
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1)
  d.setUTCHours(18, 0, 0, 0) // 15:00 en Buenos Aires
  return d.toISOString()
}

try {
  const paciente = await sesion('paciente@healthier.app')
  const pro = await sesion('profesional@healthier.app')
  const ctx = { paciente, pro }
  const { data: ps } = await admin.from('platform_settings').select('revision_umbral_segundos').eq('id', 1).single()
  nota(`umbral: ${ps?.revision_umbral_segundos} s`)

  // ── Casos que cierra el cron ─────────────────────────────────────────────
  console.log('\n── El cron cierra lo que quedó en closing')
  const nunca = await consultaCerrando(ctx, [ // como e107e4a3
    [0, 'professional', 'call_page_opened'], [4, 'professional', 'call_joined'],
    [245, 'professional', 'call_left', { intencional: false }], [250, 'professional', 'call_page_opened'],
    [438, 'professional', 'call_joined'], [639, 'professional', 'call_left', { intencional: false }],
    [642, 'professional', 'call_page_opened'], [857, 'professional', 'call_joined'],
    [1348, 'professional', 'call_left', { intencional: true }],
  ])
  const real63 = await consultaCerrando(ctx, [ // como 51c075cb
    [0, 'professional', 'call_page_opened'],
    [33, 'patient', 'call_joined'],
    [33, 'patient', 'call_participant_joined', { owner: true, participant_id: 'p-pro' }],
    [36, 'professional', 'call_joined'],
    [36, 'professional', 'call_participant_joined', { owner: false, participant_id: 'p-pac' }],
    [97, 'patient', 'call_left'],
    [98, 'professional', 'call_page_opened'],
    [104, 'professional', 'call_joined'],
    [112, 'professional', 'call_left', { intencional: true }],
  ])
  const corta40 = await consultaCerrando(ctx, [ // paciente de la app: sólo lo ve la web del profesional
    [0, 'professional', 'call_joined'],
    [10, 'professional', 'call_participant_joined', { owner: false, participant_id: 'p-pac' }],
    [50, 'professional', 'call_participant_left', { owner: false, participant_id: 'p-pac' }],
    [70, 'professional', 'call_left', { intencional: true }],
  ])
  const pestania = await consultaCerrando(ctx, [ // el paciente cierra la pestaña a los 30 s (sin call_left)
    [0, 'professional', 'call_joined'], [5, 'patient', 'call_joined'],
    [5, 'professional', 'call_participant_joined', { owner: false, participant_id: 'p-pac' }],
    [35, 'professional', 'call_participant_left', { owner: false, participant_id: 'p-pac' }],
    [600, 'professional', 'call_left', { intencional: true }],
  ])
  const larga = await consultaCerrando(ctx, [
    [0, 'professional', 'call_joined'], [5, 'patient', 'call_joined'],
    [905, 'patient', 'call_left'], [910, 'professional', 'call_left', { intencional: true }],
  ])
  const conCodigo = await consultaCerrando(ctx, [[0, 'professional', 'call_joined']], { codigoVerificado: true })

  await admin.from('consultations').update({ professional_ended_at: new Date().toISOString(), patient_ended_at: new Date().toISOString() }).eq('id', nunca)
  const { error: eCron } = await admin.rpc('cerrar_consultas_colgadas')
  if (eCron) throw new Error(`cron: ${eCron.message}`)

  const esperado = async (id, nombre, estado) => {
    const r = await leer(id)
    const det = `${r.segundos_juntos ?? '—'} s (${r.segundos_juntos_fuente ?? '—'})${r.revision_motivo ? ` · "${r.revision_motivo}"` : ''}`
    r.status === estado ? ok(`${nombre} → ${estado} · ${det}`) : mal(`${nombre} → ${r.status}, se esperaba ${estado} · ${det}`)
  }
  await esperado(nunca, 'paciente nunca entró (e107e4a3)', 'under_review')
  await esperado(real63, 'juntos ~62 s (51c075cb)', (ps?.revision_umbral_segundos ?? 60) > 62 ? 'under_review' : 'completed')
  await esperado(corta40, 'juntos 40 s, paciente desde la app', 'under_review')
  await esperado(pestania, 'paciente cerró la pestaña a los 30 s', 'under_review')
  await esperado(larga, 'juntos 15 min', 'completed')
  await esperado(conCodigo, 'código verificado, 0 s', 'completed')

  // ── El profesional cierra a mano ─────────────────────────────────────────
  console.log('\n── El profesional cierra con "cerrar sin código"')
  const aMano = await consultaCerrando(ctx, [[0, 'professional', 'call_joined'], [20, 'professional', 'call_left', { intencional: true }]], { cierreHaceMin: 1 })
  const { data: rpc, error: eRpc } = await pro.c.rpc('completar_cierre_de_consulta', {
    p_consultation_id: aMano, p_closing_notes: null, p_motivo_sin_codigo: 'El paciente no se conectó',
  })
  if (eRpc) mal(`completar_cierre_de_consulta falló: ${eRpc.message}`)
  else rpc?.status === 'under_review' ? ok('quedó under_review (el front recibe el estado real)') : mal(`quedó ${rpc?.status}`)

  // ── Nadie la saca de la revisión por la API ──────────────────────────────
  console.log('\n── La revisión no se esquiva por la API')
  for (const [quien, s] of [['paciente', paciente], ['profesional', pro]]) {
    await s.c.from('consultations').update({ status: 'completed' }).eq('id', nunca)
    ;(await leer(nunca)).status === 'under_review' ? ok(`${quien} no la pudo completar`) : mal(`${quien} la sacó de la revisión`)
  }
  await paciente.c.from('consultations').update({ revision_respuesta: 'estuvo_bien' }).eq('id', nunca)
  ;(await leer(nunca)).revision_respuesta == null ? ok('el paciente no escribe la respuesta sin la RPC') : mal('el paciente escribió revision_respuesta directo')
  const trucha = await consultaCerrando(ctx, [[0, 'professional', 'call_joined']], { cierreHaceMin: 1 })
  await pro.c.from('consultations')
    .update({ status: 'completed', segundos_juntos: 999, segundos_juntos_fuente: 'daily' }).eq('id', trucha)
  const tr = await leer(trucha)
  tr.status === 'under_review' && tr.segundos_juntos !== 999
    ? ok('el profesional no esquiva la revisión mandando segundos_juntos inventados')
    : mal(`con segundos_juntos inventados quedó ${tr.status} / ${tr.segundos_juntos}`)
  // La bitácora la sella el servidor: un "call_joined del paciente" escrito por
  // el profesional queda como del profesional y con la hora de ahora.
  const forjada = await consultaCerrando(ctx, [[0, 'professional', 'call_joined']], { cierreHaceMin: 1 })
  await pro.c.from('consultation_events').insert({
    consultation_id: forjada, actor_role: 'patient', event: 'call_joined', created_at: hace(600),
  })
  const { data: sellado } = await admin.from('consultation_events').select('actor_role, created_at')
    .eq('consultation_id', forjada).eq('event', 'call_joined').order('created_at', { ascending: false }).limit(1).single()
  sellado?.actor_role === 'professional' && Date.now() - new Date(sellado.created_at).getTime() < 60_000
    ? ok('un evento "del paciente" insertado por el profesional queda sellado como suyo y con la hora real')
    : mal(`evento forjado quedó ${JSON.stringify(sellado)}`)
  const { data: fz } = await pro.c.rpc('completar_cierre_de_consulta', { p_consultation_id: forjada, p_closing_notes: null, p_motivo_sin_codigo: 'x' })
  fz?.status === 'under_review' ? ok('…y la consulta queda a revisar igual') : mal(`con evento forjado quedó ${fz?.status}`)

  // Completar una video que nunca pasó por la llamada (confirmed → completed).
  const { data: sinLlamada } = await admin.from('consultations').insert({
    patient_id: ctx.paciente.id, professional_id: ctx.pro.id, status: 'confirmed', modality: 'video',
    scheduled_at: hace(1800), payment_status: 'exempt', mail_reserva_enviado_at: new Date().toISOString(),
  }).select('id').single()
  creadas.push(sinLlamada.id)
  await pro.c.from('consultations').update({ status: 'completed' }).eq('id', sinLlamada.id)
  const sl = await leer(sinLlamada.id)
  sl.status === 'under_review' ? ok('confirmed → completed sin llamada queda a revisar') : mal(`confirmed → completed quedó ${sl.status}`)

  const codigoTrucho = await consultaCerrando(ctx, [[0, 'professional', 'call_joined']], { cierreHaceMin: 1 })
  const { error: eCod } = await pro.c.from('consultations')
    .update({ closing_code_verified_at: new Date().toISOString() }).eq('id', codigoTrucho)
  eCod ? ok('el profesional no marca el código como verificado por la API') : mal('el profesional escribió closing_code_verified_at directo')
  const { error: eAjeno } = await pro.c.rpc('responder_revision_consulta', { p_consultation_id: nunca, p_respuesta: 'estuvo_bien' })
  eAjeno ? ok('el profesional no puede responder por el paciente') : mal('el profesional respondió la revisión')

  // ── Las respuestas del paciente ──────────────────────────────────────────
  console.log('\n── Responde el paciente')
  const { data: bien, error: eBien } = await paciente.c.rpc('responder_revision_consulta', { p_consultation_id: aMano, p_respuesta: 'estuvo_bien' })
  eBien ? mal(`"estuvo bien" falló: ${eBien.message}`)
    : bien.status === 'completed' ? ok('"No, estuvo bien" → completed') : mal(`"estuvo bien" dejó ${bien.status}`)

  const { error: eQuiere } = await paciente.c.rpc('responder_revision_consulta', { p_consultation_id: nunca, p_respuesta: 'reprogramar' })
  const trasQuiere = await leer(nunca)
  !eQuiere && trasQuiere.status === 'under_review' && trasQuiere.revision_respuesta === 'reprogramar'
    ? ok('"Sí, reprogramar" queda a revisar hasta elegir horario') : mal(`"reprogramar": ${eQuiere?.message ?? trasQuiere.status}`)

  const { error: eFuera } = await paciente.c.rpc('reprogramar_consulta_en_revision', {
    p_consultation_id: nunca, p_scheduled_at: new Date(new Date(proximoTurno()).getTime() + 6 * 3600_000).toISOString(),
  })
  eFuera ? ok(`fuera de agenda rechazado: "${eFuera.message}"`) : mal('aceptó un horario fuera de la agenda')

  const nuevo = proximoTurno()
  const { data: rep, error: eRep } = await paciente.c.rpc('reprogramar_consulta_en_revision', { p_consultation_id: nunca, p_scheduled_at: nuevo })
  if (eRep) mal(`reprogramar falló: ${eRep.message}`)
  else {
    const r = await leer(nunca)
    const { data: fin } = await admin.from('consultations').select('patient_ended_at, professional_ended_at, closing_notes').eq('id', nunca).single()
    !fin.patient_ended_at && !fin.professional_ended_at ? ok('el turno nuevo arranca sin el cierre del anterior') : mal(`quedó cierre viejo: ${JSON.stringify(fin)}`)
    r.status === 'confirmed' && new Date(r.scheduled_at).toISOString() === nuevo && r.payment_status === 'exempt'
      ? ok(`turno nuevo ${nuevo} confirmed, mismo pago (${r.payment_status})`)
      : mal(`reprogramada quedó ${r.status} ${r.scheduled_at} ${r.payment_status}`)
  }

  // ── Aviso al equipo (Nacho + info@; en staging, la casilla de prueba) ───
  console.log('\n── Lo que sólo se resuelve a mano le llega al equipo, una vez')
  const { data: psMail } = await admin.from('platform_settings').select('avisos_equipo_emails').eq('id', 1).single()
  nota(`destinatarios: ${psMail?.avisos_equipo_emails?.join(', ')}`)
  if ((psMail?.avisos_equipo_emails ?? []).some(m => /unitedhealth|arteaga/.test(m))) mal('staging tiene las casillas reales del equipo')
  const inm = await consultaCerrando(ctx, [[0, 'professional', 'call_joined']], { cierreHaceMin: 1, inmediata: true })
  await pro.c.rpc('completar_cierre_de_consulta', { p_consultation_id: inm, p_closing_notes: null, p_motivo_sin_codigo: 'x' })
  const { error: eInm } = await paciente.c.rpc('responder_revision_consulta', { p_consultation_id: inm, p_respuesta: 'reprogramar' })
  if (eInm) mal(`inmediata "reprogramar": ${eInm.message}`)
  const { data: av1 } = await admin.from('consultations').select('aviso_equipo_motivo, aviso_equipo_enviado_at').eq('id', inm).single()
  av1?.aviso_equipo_enviado_at ? ok(`inmediata con problema → aviso al equipo: "${av1.aviso_equipo_motivo}"`) : mal('la inmediata con problema no avisó al equipo')
  await paciente.c.rpc('avisar_sin_horarios_para_reprogramar', { p_consultation_id: inm })
  const { data: av2 } = await admin.from('consultations').select('aviso_equipo_enviado_at').eq('id', inm).single()
  av2?.aviso_equipo_enviado_at === av1?.aviso_equipo_enviado_at ? ok('no se duplica') : mal('el aviso se marcó dos veces')
  const { error: eAjenoAviso } = await pro.c.rpc('avisar_sin_horarios_para_reprogramar', { p_consultation_id: inm })
  eAjenoAviso ? ok('el profesional no puede disparar el aviso') : mal('el profesional disparó el aviso')
  // Los mails, en email_log (salen por pg_net: se espera un poco).
  let mails = []
  for (let i = 0; i < 20 && mails.length < 2; i++) {
    await new Promise(res => setTimeout(res, 1500))
    mails = (await admin.from('email_log').select('tipo, destinatario, estado').eq('consultation_id', inm)).data ?? []
  }
  const eq = mails.filter(m => m.tipo === 'revision-equipo')
  const pac = mails.filter(m => m.tipo === 'a-revisar')
  eq.length === 1 ? ok(`mail al equipo: ${eq.map(m => `${m.destinatario} (${m.estado})`).join(', ')}`) : mal(`mails al equipo: ${JSON.stringify(eq)}`)
  pac.length === 1 ? ok(`mail "¿Tuviste un problema?" al paciente: ${pac[0].destinatario} (${pac[0].estado})`) : mal(`mail al paciente: ${JSON.stringify(pac)}`)

  console.log('\n── Los crons de la revisión')
  const vieja = await consultaCerrando(ctx, [], { cierreHaceMin: 1 })
  await pro.c.rpc('completar_cierre_de_consulta', { p_consultation_id: vieja, p_closing_notes: null, p_motivo_sin_codigo: 'x' })
  await admin.from('consultations').update({ revision_desde: hace(8 * 86400) }).eq('id', vieja)
  await admin.rpc('completar_revisiones_sin_respuesta')
  ;(await leer(vieja)).status === 'completed' ? ok('sin respuesta en 7 días → completed') : mal('a los 7 días sin respuesta no se completó')

  const trabada = await consultaCerrando(ctx, [], { cierreHaceMin: 1 })
  await pro.c.rpc('completar_cierre_de_consulta', { p_consultation_id: trabada, p_closing_notes: null, p_motivo_sin_codigo: 'x' })
  await paciente.c.rpc('responder_revision_consulta', { p_consultation_id: trabada, p_respuesta: 'reprogramar' })
  await admin.from('consultations').update({ revision_respondida_at: hace(25 * 3600) }).eq('id', trabada)
  await admin.rpc('avisar_revisiones_trabadas')
  const { data: tr2 } = await admin.from('consultations').select('status, aviso_equipo_motivo').eq('id', trabada).single()
  tr2?.aviso_equipo_motivo && tr2.status === 'under_review'
    ? ok(`"reprogramar" sin horario a las 24 h → aviso al equipo y sigue a revisar`) : mal(`trabada: ${JSON.stringify(tr2)}`)

  const inmVieja = await consultaCerrando(ctx, [], { cierreHaceMin: 1, inmediata: true })
  await pro.c.rpc('completar_cierre_de_consulta', { p_consultation_id: inmVieja, p_closing_notes: null, p_motivo_sin_codigo: 'x' })
  await admin.from('consultations').update({ revision_desde: hace(8 * 86400) }).eq('id', inmVieja)
  await admin.rpc('completar_revisiones_sin_respuesta')
  await admin.rpc('avisar_revisiones_trabadas')
  const { data: iv } = await admin.from('consultations').select('status, aviso_equipo_motivo').eq('id', inmVieja).single()
  iv?.status === 'under_review' && iv.aviso_equipo_motivo
    ? ok('inmediata sin respuesta: no se completa sola (retención) y va al equipo') : mal(`inmediata vieja: ${JSON.stringify(iv)}`)
} catch (e) {
  mal(e.message)
} finally {
  if (creadas.length) {
    await admin.from('consultation_events').delete().in('consultation_id', creadas)
    await admin.from('email_log').delete().in('consultation_id', creadas)
    const { error } = await admin.from('consultations').delete().in('id', creadas)
    nota(error ? `no se pudieron borrar las consultas de prueba: ${error.message}` : `borradas ${creadas.length} consultas de prueba`)
  }
}

console.log(fallos ? `\n❌ ${fallos} fallo(s)` : '\n✅ Todo en orden')
process.exit(fallos ? 1 : 0)
