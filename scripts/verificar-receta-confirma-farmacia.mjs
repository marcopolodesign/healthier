#!/usr/bin/env node
/**
 * Control de "la receta la confirma la farmacia" (migración 260) — SÓLO STAGING.
 *
 *   node scripts/verificar-receta-confirma-farmacia.mjs
 *
 * Lo que tiene que seguir siendo cierto (plata del lado del servidor):
 *   1. La palabra clave de la droga matchea sin tildes ni mayúsculas, y una
 *      receta de otra droga no matchea.
 *   2. Una receta que coincide sólo en la droga NO se cobra: mp-capture contesta
 *      202 RECETA_A_CONFIRMAR_FARMACIA y el pedido pasa a 'farmacia_confirma'.
 *   3. El barrido no cobra un pedido en 'farmacia_confirma'.
 *   4. Ni el paciente ni el médico pueden confirmar (42501), ni escribir a mano
 *      la cobertura del item; la farmacia que llama a mp-capture directo tampoco
 *      logra cobrar sin confirmar.
 *   5. Rechazar exige motivo; la farmacia rechaza → 'rechazada' con el motivo.
 * No toca Mercado Pago: el pedido se siembra reservado sin pago.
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
const env = {
  ...leerEnv(join(homedir(), 'Local', 'Healthier', 'website', '.env')),
  ...leerEnv(join(homedir(), 'Local', 'Healthier', '.env')),
  ...leerEnv(join(homedir(), 'Local', '.env')),
}

const URL = env.HEALTHIER_STAGING_SUPABASE_URL
const ANON = env.HEALTHIER_STAGING_SUPABASE_ANON_KEY
const SERVICE = env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY
const MP_TEST_TOKEN = env.MP_ACCESS_TOKEN_SANDBOX
const MP_PUBLIC_KEY = env.VITE_MP_PUBLIC_KEY_SANDBOX
const COMPRADOR = 'comprador.prueba@example.com'
const FARMACIA_ID = '10000000-0000-0000-0000-000000000001'
if (!URL || !SERVICE) { console.error('Faltan HEALTHIER_STAGING_* en ~/Local/.env'); process.exit(1) }
if (URL.includes('aixjejdoofervrkggbkd')) { console.error('Esto es producción. Sólo staging.'); process.exit(1) }

const admin = createClient(URL, SERVICE, { auth: { persistSession: false } })

let fallos = 0
const ok = m => console.log(`  ✅ ${m}`)
const mal = m => { fallos++; console.log(`  ❌ ${m}`) }
const nota = m => console.log(`  ·  ${m}`)
const bloque = t => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 58 - t.length))}`)
const esperar = ms => new Promise(r => setTimeout(r, ms))
const chequear = (cond, bien, mala) => (cond ? ok(bien) : mal(mala))

/** Sesión real sin contraseña: magic link generado con la service key. */
async function sesion(email) {
  const { data, error } = await admin.auth.admin.generateLink({ type: 'magiclink', email })
  if (error) throw new Error(`magic link ${email}: ${error.message}`)
  const c = createClient(URL, ANON, { auth: { persistSession: false } })
  const { data: s, error: e2 } = await c.auth.verifyOtp({ token_hash: data.properties.hashed_token, type: 'magiclink' })
  if (e2) throw new Error(`sesión ${email}: ${e2.message}`)
  return { c, id: s.user.id, email }
}

async function llamar(quien, funcion, body) {
  const headers = { apikey: ANON, 'Content-Type': 'application/json' }
  if (quien) {
    const { data: { session } } = await quien.c.auth.getSession()
    headers.Authorization = `Bearer ${session.access_token}`
  } else headers.Authorization = `Bearer ${SERVICE}`
  const res = await fetch(`${URL}/functions/v1/${funcion}`, { method: 'POST', headers, body: JSON.stringify(body) })
  const j = await res.json().catch(() => ({}))
  return { http: res.status, data: j.data ?? null, error: j.error ?? null, code: j.code ?? null }
}


const PRODUCTO = 'f11be05f-f921-4265-b0f3-7309ec4fbe05' // Ibu Evanol 600mg Cblx20 (staging)
const borrar = []
try {
  bloque('1 · la droga')
  const { data: m1 } = await admin.rpc('farmacia_receta_misma_droga', { p_receta_texto: 'IBU EVANOL IBUPROFENO 400 mg', p_producto_match: 'ibuprofeno' })
  const { data: m2 } = await admin.rpc('farmacia_receta_misma_droga', { p_receta_texto: 'BIL 13 dehidrocolico,ac.+asoc.', p_producto_match: 'dehidrocólico' })
  const { data: m3 } = await admin.rpc('farmacia_receta_misma_droga', { p_receta_texto: 'AMOXIDAL amoxicilina 875 mg', p_producto_match: 'ibuprofeno' })
  chequear(m1 === true && m2 === true && m3 === false, 'misma droga sí, tildes da igual, otra droga no', `m1=${m1} m2=${m2} m3=${m3}`)

  const paciente = await sesion('paciente@healthier.app')
  const medico = await sesion('profesional@healthier.app')
  const farmacia = await sesion('farmacia@staging.healthier.app')

  const { data: prod } = await admin.from('pharmacy_products').select('id, name, price, medication_match').eq('id', PRODUCTO).single()
  chequear(Boolean(prod?.medication_match), `el producto tiene droga: ${prod?.medication_match}`, 'el producto de prueba no tiene medication_match')

  const { data: ord, error: oErr } = await admin.from('medication_orders').insert({
    patient_id: paciente.id, pharmacy_id: FARMACIA_ID, total: prod.price, subtotal: prod.price,
    payment_status: 'autorizado', status: 'pendiente', receta_estado: 'en_curso', receta_medico_id: medico.id,
    autorizado_at: new Date().toISOString(),
  }).select('id').single()
  if (oErr) throw new Error(`pedido: ${oErr.message}`)
  borrar.push(() => admin.from('medication_orders').delete().eq('id', ord.id))
  const { data: item, error: iErr } = await admin.from('medication_order_items').insert({
    order_id: ord.id, pharmacy_product_id: PRODUCTO, medication_name: prod.name, quantity: 1, unit_price: prod.price,
    receta_via: 'solicitar', requires_prescription: true,
  }).select('id').single()
  if (iErr) throw new Error(`item: ${iErr.message}`)
  const { data: rx, error: rErr } = await admin.from('clinical_medications').insert({
    patient_id: paciente.id, professional_id: medico.id, professional_license_type: 'MN', professional_license_number: '0',
    medication_name: 'IBU EVANOL', nombre_droga: 'ibuprofeno', presentacion: '400 mg comp.x 20', concentration: '400 mg',
    quantity: '1 caja', dosage_text: 'cada 8 horas', rcta_status: 'issued', rcta_issued_at: new Date().toISOString(),
  }).select('id').single()
  if (rErr) throw new Error(`receta: ${rErr.message}`)
  borrar.push(() => admin.from('clinical_medications').update({ status: 'cancelled' }).eq('id', rx.id))

  bloque('2 · coincide sólo la droga → no se cobra')
  const c = await llamar(null, 'mp-capture', { action: 'capture-pharmacy-order', orderId: ord.id })
  const est = async () => (await admin.from('medication_orders').select('payment_status, status, receta_estado, receta_motivo_rechazo').eq('id', ord.id).single()).data
  let e = await est()
  chequear(c.http === 202 && c.code === 'RECETA_A_CONFIRMAR_FARMACIA' && e.payment_status === 'autorizado' && e.receta_estado === 'farmacia_confirma',
    'mp-capture contesta 202 y el pedido pasa a farmacia_confirma', `capture=${JSON.stringify(c)} pedido=${JSON.stringify(e)}`)

  bloque('3 · el barrido no lo cobra')
  await llamar(null, 'mp-capture', { action: 'sweep' })
  e = await est()
  chequear(e.payment_status === 'autorizado' && e.receta_estado === 'farmacia_confirma', 'sigue reservado y esperando a la farmacia', `después del barrido: ${JSON.stringify(e)}`)

  bloque('4 · nadie más confirma')
  for (const [quien, s] of [['paciente', paciente], ['médico', medico]]) {
    const { error } = await s.c.rpc('farmacia_confirmar_cobertura_receta', { p_order: ord.id, p_confirmar: true })
    chequear(error?.code === '42501', `${quien}: no puede confirmar`, `${quien} confirmó: ${error?.message ?? 'sin error'}`)
  }
  const { data: tocado, error: pErr } = await paciente.c.from('medication_order_items')
    .update({ receta_confirmada_at: new Date().toISOString() }).eq('id', item.id).select('id')
  const { data: it2 } = await admin.from('medication_order_items').select('receta_confirmada_at, receta_cobertura').eq('id', item.id).single()
  chequear(it2.receta_confirmada_at === null && (pErr || (tocado ?? []).length === 0), 'el paciente no puede marcar la cobertura a mano',
    `el item quedó ${JSON.stringify(it2)}`)
  chequear(it2.receta_cobertura === 'a_confirmar', 'el item quedó "a confirmar"', `item: ${JSON.stringify(it2)}`)
  const cf = await llamar(farmacia, 'mp-capture', { action: 'capture-pharmacy-order', orderId: ord.id })
  e = await est()
  chequear(e.payment_status === 'autorizado', `la farmacia llamando a mp-capture directo no cobra (${cf.http})`, `se cobró: ${JSON.stringify(e)}`)
  const { data: ver, error: vErr } = await farmacia.c.rpc('farmacia_coberturas_a_confirmar', { p_order: ord.id })
  chequear(!vErr && ver?.[0]?.receta_droga === 'ibuprofeno', 'la farmacia ve la receta al lado del producto', `ver: ${vErr?.message ?? JSON.stringify(ver)}`)
  const { error: pvErr } = await paciente.c.rpc('farmacia_coberturas_a_confirmar', { p_order: ord.id })
  chequear(pvErr?.code === '42501', 'el paciente no puede leer esa vista de la farmacia', `paciente leyó: ${pvErr?.message ?? 'sin error'}`)

  bloque('5 · rechazar')
  const { error: sinMotivo } = await farmacia.c.rpc('farmacia_confirmar_cobertura_receta', { p_order: ord.id, p_confirmar: false })
  chequear(sinMotivo?.code === '22023', 'rechazar sin motivo no se puede', `sin motivo: ${sinMotivo?.message ?? 'pasó'}`)
  const { data: r, error: rjErr } = await farmacia.c.rpc('farmacia_confirmar_cobertura_receta', { p_order: ord.id, p_confirmar: false, p_motivo: 'Control automático.' })
  e = await est()
  chequear(!rjErr && r?.estado === 'rechazada' && e.receta_estado === 'rechazada' && e.receta_motivo_rechazo === 'Control automático.',
    'la farmacia rechaza con motivo', `rechazo: ${rjErr?.message ?? JSON.stringify(r)} pedido=${JSON.stringify(e)}`)
} catch (err) {
  mal(err.message)
} finally {
  for (const f of borrar.reverse()) await Promise.resolve().then(f).catch(() => {})
}
console.log(fallos ? `\n❌ ${fallos} falla(s)` : '\n✅ Todo en verde')
process.exit(fallos ? 1 : 0)
