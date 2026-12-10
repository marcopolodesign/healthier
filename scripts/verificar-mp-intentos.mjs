#!/usr/bin/env node
/**
 * verificar-mp-intentos.mjs — control de "conectar Mercado Pago" (migración 270).
 *
 *   node scripts/verificar-mp-intentos.mjs            # staging (default)
 *   node scripts/verificar-mp-intentos.mjs produccion # sólo con OK de Mateo
 *
 * Qué prueba, contra la función deployada (no contra el código local):
 *   1. authorize desde la app de Android pidiendo `vuelta: "app"` anota un
 *      intento (origen app_android, vuelta app, iniciado).
 *   2. el callback con un code inválido vuelve a healthier://mp-conectado con
 *      mp_error=token_exchange y cierra ESE intento como error.
 *   3. authorize desde la web + MP devolviendo ?error=access_denied vuelve al
 *      dashboard web con mp_error=mp_denegado y cierra el intento (mp:access_denied).
 *   4. un intento sin vuelta queda 'iniciado' (el super admin lo ve "sin vuelta").
 *   5. un profesional NO puede escribir en la tabla (sólo la función).
 *   7. doble toque (mismo state): igual cierra uno y vuelve a la app.
 *   6. con dos intentos abiertos (app y después web), el callback del VIEJO
 *      cierra ese y vuelve adonde pidió él (la app), no el último.
 * Borra al final las filas que creó. Nunca canjea un code real ni toca mp_accounts.
 *
 * Por qué existe: el 2026-12-09 un profesional no pudo conectar desde la app de
 * Android y no quedaba ningún rastro de sus 7 intentos.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const env = Object.fromEntries(
  readFileSync(join(homedir(), 'Local', '.env'), 'utf8')
    .split('\n').map(l => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2]])
)

const ENTORNOS = {
  staging: { ref: 'itjhrvlzuqvyhqtffumc', cuenta: { email: 'clinica@staging.healthier.app', password: 'staging' } },
  produccion: { ref: 'aixjejdoofervrkggbkd', cuenta: { email: 'profesional@healthier.app', password: 'profesional' } },
}
const nombre = process.argv[2] ?? 'staging'
const E = ENTORNOS[nombre]
if (!E) { console.error(`Entorno desconocido: ${nombre}`); process.exit(2) }
const URL_BASE = `https://${E.ref}.supabase.co`
const FN = `${URL_BASE}/functions/v1/mp-connect`

const UA_ANDROID_APP = 'Mozilla/5.0 (Linux; Android 17; Pixel 10 Pro; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140 Mobile Safari/537.36 HealthierApp HealthierMpAuth/1'
const UA_WEB = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36'

let fallas = 0
const ok = (cond, msg, extra = '') => {
  console.log(`   ${cond ? '✅' : '❌'} ${msg}${extra ? ` — ${extra}` : ''}`)
  if (!cond) fallas++
}

async function apiKeys() {
  const r = await fetch(`https://api.supabase.com/v1/projects/${E.ref}/api-keys`, {
    headers: { Authorization: `Bearer ${env.SUPABASE_ACCESS_TOKEN}` },
  })
  const keys = await r.json()
  return { anon: keys.find(k => k.name === 'anon')?.api_key, service: keys.find(k => k.name === 'service_role')?.api_key }
}

const { anon, service } = await apiKeys()
const rest = (path, init = {}, key = service, jwt = service) =>
  fetch(`${URL_BASE}/rest/v1/${path}`, { ...init, headers: { apikey: key, Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) } })

const sesion = await fetch(`${URL_BASE}/auth/v1/token?grant_type=password`, {
  method: 'POST', headers: { apikey: anon, 'Content-Type': 'application/json' },
  body: JSON.stringify(E.cuenta),
}).then(r => r.json())
if (!sesion.access_token) { console.error('No se pudo abrir la sesión del profesional de prueba'); process.exit(2) }
const proId = sesion.user.id
const inicio = new Date().toISOString()

async function authorize(ua, vuelta) {
  const r = await fetch(FN, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sesion.access_token}`, apikey: anon, 'Content-Type': 'application/json', 'User-Agent': ua },
    body: JSON.stringify(vuelta ? { action: 'authorize', vuelta } : { action: 'authorize' }),
  })
  const j = await r.json().catch(() => ({}))
  return j?.data?.url ? new URL(j.data.url).searchParams.get('state') : null
}
const ultimoIntento = async () =>
  (await rest(`mp_conexion_intentos?professional_id=eq.${proId}&order=iniciado_at.desc&limit=1`).then(r => r.json()))[0]

console.log(`\n═══ ${nombre.toUpperCase()} — intentos de conectar Mercado Pago ═══\n`)

// 1 + 2 — app de Android, vuelta a la app, code inválido
const state1 = await authorize(UA_ANDROID_APP, 'app')
ok(!!state1, 'authorize con sesión devuelve la URL de Mercado Pago')
let fila = await ultimoIntento()
ok(fila?.origen === 'app_android' && fila?.vuelta === 'app' && fila?.estado === 'iniciado',
  'el intento queda anotado: app Android, vuelve a la app, iniciado', JSON.stringify({ origen: fila?.origen, vuelta: fila?.vuelta, estado: fila?.estado }))
const cb1 = await fetch(`${FN}?code=TG-codigo-invalido&state=${encodeURIComponent(state1)}`, { redirect: 'manual' })
const loc1 = cb1.headers.get('location') ?? ''
ok(cb1.status === 302 && loc1.startsWith('healthier://mp-conectado?') && loc1.includes('mp_error=token_exchange'),
  'callback con code inválido → vuelve a la app con mp_error=token_exchange', loc1)
fila = await ultimoIntento()
ok(fila?.estado === 'error' && fila?.error === 'token_exchange' && !!fila?.volvio_at, 'el intento se cierra como error token_exchange')

// 3 — web, Mercado Pago devuelve sin autorizar
const state2 = await authorize(UA_WEB)
fila = await ultimoIntento()
ok(fila?.origen === 'web' && fila?.vuelta === 'web', 'desde la web: origen web, vuelve a la web')
const cb2 = await fetch(`${FN}?error=access_denied&state=${encodeURIComponent(state2)}`, { redirect: 'manual' })
const loc2 = cb2.headers.get('location') ?? ''
ok(cb2.status === 302 && loc2.includes('/profesional/dashboard?') && loc2.includes('mp_error=mp_denegado'),
  'MP vuelve con ?error=access_denied → dashboard web con mp_error=mp_denegado', loc2)
fila = await ultimoIntento()
ok(fila?.estado === 'error' && fila?.error === 'mp:access_denied', 'el intento se cierra como error mp:access_denied')

// 4 — sin vuelta
await authorize(UA_WEB)
fila = await ultimoIntento()
ok(fila?.estado === 'iniciado' && !fila?.volvio_at, 'un intento sin vuelta queda iniciado (super admin: "sin vuelta" pasada la hora)')

// 5 — el profesional no escribe en la tabla
const ins = await rest('mp_conexion_intentos', { method: 'POST', body: JSON.stringify({ professional_id: proId, origen: 'web' }) }, anon, sesion.access_token)
ok(ins.status === 401 || ins.status === 403, 'un profesional no puede insertar intentos', `HTTP ${ins.status}`)
const propios = await rest(`mp_conexion_intentos?professional_id=eq.${proId}&select=id&iniciado_at=gte.${inicio}`, {}, anon, sesion.access_token).then(r => r.json())
ok(Array.isArray(propios) && propios.length >= 3, 'el profesional sí lee sus propios intentos', `${propios?.length ?? 0} filas`)

// 6 — dos intentos abiertos: el callback cierra el suyo, no el último
// (el state se firma con el segundo de vencimiento: con 1,1 s de por medio son distintos)
const stateApp = await authorize(UA_ANDROID_APP, 'app')
await new Promise(r => setTimeout(r, 1100))
await authorize(UA_WEB)
const cb6 = await fetch(`${FN}?error=access_denied&state=${encodeURIComponent(stateApp)}`, { redirect: 'manual' })
const loc6 = cb6.headers.get('location') ?? ''
ok(loc6.startsWith('healthier://mp-conectado?'), 'con otro intento abierto después, el callback vuelve adonde pidió el suyo (app)', loc6)
const dos = await rest(`mp_conexion_intentos?professional_id=eq.${proId}&order=iniciado_at.desc&limit=2&select=vuelta,estado`).then(r => r.json())
ok(dos[0]?.vuelta === 'web' && dos[0]?.estado === 'iniciado' && dos[1]?.vuelta === 'app' && dos[1]?.estado === 'error',
  'se cierra el intento de la app y el de la web sigue abierto', JSON.stringify(dos))

// 7 — doble toque desde la app: los dos intentos suelen caer en el mismo
// segundo y compartir state; el callback igual cierra uno y vuelve a la app.
const [s7] = await Promise.all([authorize(UA_ANDROID_APP, 'app'), authorize(UA_ANDROID_APP, 'app')])
const cb7 = await fetch(`${FN}?error=access_denied&state=${encodeURIComponent(s7)}`, { redirect: 'manual' })
const loc7 = cb7.headers.get('location') ?? ''
const cerrados7 = await rest(`mp_conexion_intentos?professional_id=eq.${proId}&vuelta=eq.app&estado=eq.error&error=eq.mp:access_denied&iniciado_at=gte.${inicio}&select=id`).then(r => r.json())
ok(loc7.startsWith('healthier://mp-conectado?') && cerrados7.length === 2,
  'doble toque: vuelve a la app y cierra uno de los dos', `${loc7} · ${cerrados7.length - 1} cerrado(s)`)

// Limpieza
await rest(`mp_conexion_intentos?professional_id=eq.${proId}&iniciado_at=gte.${inicio}`, { method: 'DELETE' })

console.log(fallas ? `\n❌ ${fallas} control(es) en rojo.\n` : '\n✅ Intentos de conexión: todo en orden.\n')
process.exit(fallas ? 1 : 0)
