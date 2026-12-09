/**
 * Control (migración 264, revisión 5): un turno no se cobra dos veces y la
 * consulta inmediata no queda trabada con una pre-autorización en revisión.
 *
 *   (a) con un cobro en curso (toma viva en `cobros_en_curso`) mp-payment
 *       responde 409 y no crea ningún pago; una toma vieja (> 3 min) no traba.
 *   (b) dos pedidos simultáneos sobre el mismo turno: a lo sumo uno llega a
 *       Mercado Pago (el otro, 409 "en curso" o "ya está pago").
 *   (c) si falla la lectura de pagos existentes, no se cobra (control estático
 *       del código: no hay forma de romper esa lectura desde afuera).
 *   (d) consulta inmediata: una pre-autorización que MP deja `pending`
 *       (sandbox, titular "CONT") se cancela en MP y el reintento con otra
 *       tarjeta ("APRO") reserva; la vieja queda `cancelled`.
 *   (e) mp-capture cancel-auth libera una pre-autorización `pending`.
 *
 * Corre contra STAGING con el sandbox de MP. Siembra un vendedor sandbox para
 * la profesional demo y lo borra al final.
 *
 *   set -a; . ~/Local/.env; set +a; node --test scripts/test-cobro-un-intento.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const URL_ = process.env.HEALTHIER_STAGING_SUPABASE_URL
const SERVICE = process.env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY
const ANON = process.env.HEALTHIER_STAGING_SUPABASE_ANON_KEY
const PRO = '85b520a4-dfda-41ea-9b9e-9e999b92f664' // profesional@healthier.app (staging)
const PACIENTE_EMAIL = 'paciente@healthier.app'
const envWeb = (() => {
  try {
    return Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')
      .filter((l) => l.includes('=') && !l.startsWith('#'))
      .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^["']|["']$/g, '')] }))
  } catch { return {} }
})()
const MP_TOKEN = process.env.MP_ACCESS_TOKEN_SANDBOX ?? envWeb.MP_ACCESS_TOKEN_SANDBOX
const MP_PK = process.env.VITE_MP_PUBLIC_KEY_SANDBOX ?? envWeb.VITE_MP_PUBLIC_KEY_SANDBOX
const sinCred = !URL_ || !SERVICE || !ANON ? 'sin credenciales de staging' : false
const sinMp = sinCred || (!MP_TOKEN || !MP_PK ? 'sin claves sandbox de MP' : false)

const h = (k) => ({ apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' })
async function rest(path, init = {}) {
  const r = await fetch(`${URL_}/rest/v1/${path}`, { ...init, headers: { ...h(SERVICE), Prefer: 'return=representation', ...(init.headers ?? {}) } })
  const t = await r.text()
  if (!r.ok) throw new Error(`${r.status} ${t}`)
  return t ? JSON.parse(t) : null
}
async function sesion(email) {
  const g = await fetch(`${URL_}/auth/v1/admin/generate_link`, { method: 'POST', headers: h(SERVICE), body: JSON.stringify({ type: 'magiclink', email }) }).then((r) => r.json())
  const s = await fetch(`${URL_}/auth/v1/verify`, { method: 'POST', headers: h(ANON), body: JSON.stringify({ type: 'magiclink', token_hash: g.hashed_token ?? g.properties?.hashed_token }) }).then((r) => r.json())
  return s.access_token
}
async function fn(nombre, jwt, body) {
  const r = await fetch(`${URL_}/functions/v1/${nombre}`, { method: 'POST', headers: { apikey: ANON, Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, body: await r.json().catch(() => null) }
}
async function tokenDeTarjeta(titular) {
  const r = await fetch(`https://api.mercadopago.com/v1/card_tokens?public_key=${MP_PK}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ card_number: '5031755734530604', expiration_month: 11, expiration_year: 2030, security_code: '123',
      cardholder: { name: titular, identification: { type: 'DNI', number: '12345678' } } }),
  }).then((x) => x.json())
  if (!r.id) throw new Error(`card_token: ${JSON.stringify(r)}`)
  return r.id
}
const enDias = (d, hh) => { const t = new Date(Date.now() + d * 86400000); t.setUTCHours(hh, 0, 0, 0); return t.toISOString() }

async function turno(paciente, extra = {}) {
  const [c] = await rest('consultations', { method: 'POST', body: JSON.stringify({
    patient_id: paciente, professional_id: PRO, modality: 'video', status: 'pending', payment_status: 'pending_payment',
    price_at_booking: 1000, scheduled_at: enDias(6, 13), ...extra,
  }) })
  return c.id
}

test('un turno: un cobro a la vez (a, b, c)', { skip: sinCred }, async () => {
  const [{ id: paciente }] = await rest(`profiles?select=id&email=eq.${PACIENTE_EMAIL}`)
  const jwt = await sesion(PACIENTE_EMAIL)
  const ids = []
  try {
    // (a) toma viva → 409, sin pagos
    const a = await turno(paciente); ids.push(a)
    await rest('cobros_en_curso', { method: 'POST', body: JSON.stringify({ consultation_id: a }) })
    const r1 = await fn('mp-payment', jwt, { consultationId: a, useCredits: false })
    assert.equal(r1.status, 409, `(a) con un cobro en curso no se cobra: ${JSON.stringify(r1.body)}`)
    assert.match(String(r1.body?.error), /en curso/)
    assert.equal((await rest(`payments?select=id&consultation_id=eq.${a}`)).length, 0, '(a) no se creó ningún pago')
    // toma vieja → no traba (llega a validar los datos de tarjeta: 400) y se suelta
    await rest(`cobros_en_curso?consultation_id=eq.${a}`, { method: 'PATCH', body: JSON.stringify({ tomado_at: new Date(Date.now() - 5 * 60000).toISOString() }) })
    const r2 = await fn('mp-payment', jwt, { consultationId: a, useCredits: false })
    assert.equal(r2.status, 400, `(a) una toma vieja no traba el turno: ${JSON.stringify(r2.body)}`)
    assert.equal((await rest(`cobros_en_curso?select=consultation_id&consultation_id=eq.${a}`)).length, 0, '(a) la toma se suelta al terminar')

    // (b) dos pedidos a la vez: nunca dos que pasen la toma y queden con pago
    const b = await turno(paciente, { scheduled_at: enDias(6, 14) }); ids.push(b)
    const rs = await Promise.all([1, 2, 3].map(() => fn('mp-payment', jwt, { consultationId: b, useCredits: false })))
    const pasaron = rs.filter((r) => r.status !== 409)
    assert.ok(pasaron.length >= 1, '(b) al menos uno avanza')
    assert.ok(rs.every((r) => [400, 409].includes(r.status)), `(b) estados: ${rs.map((r) => r.status)}`)
    assert.equal((await rest(`cobros_en_curso?select=consultation_id&consultation_id=eq.${b}`)).length, 0, '(b) la toma quedó suelta')
  } finally {
    if (ids.length) {
      await rest(`payments?consultation_id=in.(${ids.join(',')})`, { method: 'DELETE' }).catch(() => {})
      await rest(`cobros_en_curso?consultation_id=in.(${ids.join(',')})`, { method: 'DELETE' }).catch(() => {})
      await rest(`consultations?id=in.(${ids.join(',')})`, { method: 'DELETE' }).catch(() => {})
    }
  }

  // (c) control estático: la lectura de pagos existentes corta ante error
  const src = readFileSync(new URL('../supabase/functions/mp-payment/index.ts', import.meta.url), 'utf8')
  const i = src.indexOf("const { data: pagosVivos, error: vivosErr }")
  assert.ok(i > 0, '(c) mp-payment lee los pagos existentes con su error')
  const tramo = src.slice(i, i + 900)
  assert.match(tramo, /if \(vivosErr\)[\s\S]*status: 500/, '(c) si la lectura falla, responde 500 sin cobrar')
  assert.ok(src.indexOf("rpc('tomar_cobro'") < i, '(c) la lectura va después de tomar el cobro')
})

test('consulta inmediata: reintento con una pre-autorización en revisión (d, e)', { skip: sinMp }, async () => {
  const [{ id: paciente }] = await rest(`profiles?select=id&email=eq.${PACIENTE_EMAIL}`)
  const jwt = await sesion(PACIENTE_EMAIL)
  const yo = await fetch('https://api.mercadopago.com/users/me', { headers: { Authorization: `Bearer ${MP_TOKEN}` } }).then((r) => r.json())
  const ya = await rest(`mp_accounts?select=professional_id&professional_id=eq.${PRO}&active=eq.true`)
  const sembre = ya.length === 0
  if (sembre) {
    await rest('mp_accounts', { method: 'POST', body: JSON.stringify({ professional_id: PRO, mp_user_id: String(yo.id), access_token: MP_TOKEN, active: true,
      live_mode: false, mp_nickname: 'vendedor-simulado-cobro-un-intento', connected_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString() }) })
  }
  const ids = []
  const pagarOD = async (id, titular) => fn('mp-payment', jwt, {
    consultationId: id, authorizeOnly: true, useCredits: false, paymentMethodId: 'master',
    cardToken: await tokenDeTarjeta(titular), payerEmail: PACIENTE_EMAIL, payerDocType: 'DNI', payerDocNumber: '12345678',
  })
  try {
    // (d)
    const d = await turno(paciente, { is_on_demand: true, scheduled_at: new Date().toISOString(), status: 'pending' }); ids.push(d)
    const p1 = await pagarOD(d, 'CONT')
    assert.equal(p1.body?.data?.status, 'pending', `(d) la primera pre-autorización queda en revisión: ${JSON.stringify(p1.body)}`)
    const p2 = await pagarOD(d, 'APRO')
    assert.equal(p2.status, 200, `(d) el reintento con otra tarjeta no se traba: ${JSON.stringify(p2.body)}`)
    assert.equal(p2.body?.data?.status, 'authorized', '(d) el reintento reserva')
    const pagos = await rest(`payments?select=status,mp_payment_id&consultation_id=eq.${d}&order=created_at`)
    assert.deepEqual(pagos.map((p) => p.status), ['cancelled', 'authorized'], '(d) la reserva vieja queda cancelada, la nueva retenida')
    const enMp = await fetch(`https://api.mercadopago.com/v1/payments/${pagos[0].mp_payment_id}`, { headers: { Authorization: `Bearer ${MP_TOKEN}` } }).then((r) => r.json())
    assert.equal(enMp.status, 'cancelled', '(d) en Mercado Pago la reserva vieja también está cancelada')
    const lib = await fn('mp-capture', jwt, { action: 'cancel-auth', consultationId: d })
    assert.equal(lib.status, 200, `(d) limpieza: se libera la reserva nueva: ${JSON.stringify(lib.body)}`)

    // (e)
    const e = await turno(paciente, { is_on_demand: true, scheduled_at: new Date().toISOString(), status: 'pending' }); ids.push(e)
    const q1 = await pagarOD(e, 'CONT')
    assert.equal(q1.body?.data?.status, 'pending', `(e) pre-autorización en revisión: ${JSON.stringify(q1.body)}`)
    const q2 = await fn('mp-capture', jwt, { action: 'cancel-auth', consultationId: e })
    assert.equal(q2.status, 200, `(e) cancel-auth libera una pre-autorización en revisión: ${JSON.stringify(q2.body)}`)
    const [pe] = await rest(`payments?select=status&consultation_id=eq.${e}`)
    assert.equal(pe.status, 'cancelled', '(e) queda cancelada')
  } finally {
    if (ids.length) {
      await rest(`patient_credits?consultation_id=in.(${ids.join(',')})`, { method: 'DELETE' }).catch(() => {})
      await rest(`payments?consultation_id=in.(${ids.join(',')})`, { method: 'DELETE' }).catch(() => {})
      await rest(`cobros_en_curso?consultation_id=in.(${ids.join(',')})`, { method: 'DELETE' }).catch(() => {})
      await rest(`consultations?id=in.(${ids.join(',')})`, { method: 'DELETE' }).catch(() => {})
    }
    if (sembre) await rest(`mp_accounts?professional_id=eq.${PRO}&mp_nickname=eq.vendedor-simulado-cobro-un-intento`, { method: 'DELETE' }).catch(() => {})
  }
})
