#!/usr/bin/env node
/**
 * Control de la guardia del profesional (migración 275) — SÓLO STAGING.
 *
 *   node scripts/verificar-guardia.mjs
 *
 * Hace lo mismo que la pantalla "Consulta inmediata", **por PostgREST y con la
 * sesión del profesional** (no como postgres, como el test SQL): guarda una
 * franja que cubre ahora, prende y apaga dentro y fuera de franja, y verifica lo
 * que la base decide en cada paso. Al final deja todo como estaba.
 *
 * Por qué existe además de `supabase/tests/guardia_275.sql`: el primer intento de
 * guardar franjas desde la web falló con "DELETE requires a WHERE clause"
 * (pg_safeupdate corre sólo en las sesiones de PostgREST) y el test SQL estaba
 * en verde. Las RPC se prueban por donde las llaman los clientes.
 */
import { createClient } from '@supabase/supabase-js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const env = Object.fromEntries(readFileSync(join(homedir(), 'Local', '.env'), 'utf8').split('\n')
  .map(l => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, '')]))
const URL = env.HEALTHIER_STAGING_SUPABASE_URL
if (!URL || URL.includes('aixjejdoofervrkggbkd')) { console.error('Sólo staging.'); process.exit(1) }
const admin = createClient(URL, env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })

let fallas = 0
const ok = m => console.log(`  ✅ ${m}`)
const mal = m => { fallas++; console.log(`  ❌ ${m}`) }

const { data: link } = await admin.auth.admin.generateLink({ type: 'magiclink', email: 'profesional@healthier.app' })
const pro = createClient(URL, env.HEALTHIER_STAGING_SUPABASE_ANON_KEY, { auth: { persistSession: false } })
const { data: s } = await pro.auth.verifyOtp({ token_hash: link.properties.hashed_token, type: 'magiclink' })
const uid = s.user.id

const rpc = async (fn, args) => { const { data, error } = await pro.rpc(fn, args); if (error) throw new Error(`${fn}: ${error.message}`); return data }
const antes = await rpc('guardia_estado')
const fila = async () => (await admin.from('professional_profiles').select('is_on_demand, guardia_manual, guardia_pausa_hasta, on_demand_last_seen_at').eq('user_id', uid).single()).data

// Hora y día en Buenos Aires para una franja que cubra ahora.
const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', hour12: false, weekday: 'short' }).formatToParts(new Date())
const h = Number(parts.find(x => x.type === 'hour').value) % 24
const dia = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.find(x => x.type === 'weekday').value) + 1
const pad = n => String(n).padStart(2, '0')
const franja = { dia, desde: `${pad(Math.max(0, h - 1))}:00`, hasta: h + 2 >= 24 ? '24:00' : `${pad(h + 2)}:00` }

try {
  await rpc('guardia_guardar_franjas', { p_franjas: [] })
  await rpc('guardia_cambiar', { p_prendido: false })

  let e = await rpc('guardia_cambiar', { p_prendido: true })
  e.modo === 'manual' && (await fila()).guardia_manual ? ok('sin franjas, prender = manual sin vencimiento') : mal(`prender sin franjas: ${JSON.stringify(e)}`)
  e = await rpc('guardia_cambiar', { p_prendido: false })
  e.modo === 'apagado' && !(await fila()).is_on_demand ? ok('apagar fuera de franja = apagado') : mal(`apagar: ${JSON.stringify(e)}`)

  e = await rpc('guardia_guardar_franjas', { p_franjas: [franja] })
  e.modo === 'franja' && (await fila()).is_on_demand ? ok(`guardar la franja ${franja.desde}–${franja.hasta} por PostgREST lo deja disponible`) : mal(`guardar franja: ${JSON.stringify(e)}`)

  e = await rpc('guardia_cambiar', { p_prendido: false })
  const f = await fila()
  e.modo === 'pausa' && !f.is_on_demand && f.guardia_pausa_hasta ? ok('apagar en franja = pausa hasta el fin del bloque') : mal(`pausa: ${JSON.stringify(e)}`)
  e = await rpc('guardia_cambiar', { p_prendido: true })
  e.modo === 'franja' && !(await fila()).guardia_manual ? ok('prender en franja levanta la pausa sin pasar a manual') : mal(`reprender: ${JSON.stringify(e)}`)

  const { error } = await pro.rpc('guardia_guardar_franjas', { p_franjas: [{ dia: 2, desde: '09:00', hasta: '12:00' }, { dia: 2, desde: '11:00', hasta: '13:00' }] })
  error?.message?.includes('GUARDIA_SUPERPUESTAS') ? ok('el servidor rechaza franjas superpuestas') : mal(`superpuestas: ${error?.message ?? 'aceptó'}`)
  const { error: e2 } = await pro.from('guardia_franjas').insert({ professional_id: uid, dia: 3, desde: '09:00', hasta: '10:00' })
  e2 ? ok('el cliente no puede escribir la tabla directo') : mal('el cliente escribió guardia_franjas directo')
} catch (err) {
  mal(err.message)
} finally {
  await rpc('guardia_guardar_franjas', { p_franjas: antes?.franjas ?? [] }).catch(() => {})
  await rpc('guardia_cambiar', { p_prendido: !!antes?.disponible && antes.modo === 'manual' }).catch(() => {})
}

console.log(fallas ? `\n❌ ${fallas} falla(s) en la guardia\n` : '\n✅ Guardia en verde\n')
process.exit(fallas ? 1 : 0)
