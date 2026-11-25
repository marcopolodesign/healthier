#!/usr/bin/env node
// Prueba DESDE EL FRONT de "la receta la confirma la farmacia" (migración 260)
// — SÓLO STAGING.
//
//   node scripts/probar-receta-confirma-farmacia-front.mjs [base] [carpeta-capturas]
//   (base por defecto http://localhost:5193 con .env.local apuntando a staging)
//
// A · Ibu Evanol 600: el paciente pide receta y reserva con la tarjeta de
//     prueba; el médico toma el pedido; la receta (ibuprofeno 400 mg) coincide
//     sólo en la droga → "Cobrar" NO cobra: pasa a "Confirmar receta". El
//     barrido no lo cobra. El paciente ve "La farmacia está revisando tu
//     receta". La farmacia ve la receta al lado del producto y confirma → se
//     cobra; el paciente lo ve cobrado.
// B · Amoxicilina 500: receta de 875 mg → la farmacia rechaza con motivo → se
//     libera y se cancela; el paciente ve "No se te cobró nada" y el motivo.
// C · Amoxicilina 500 con receta exacta → se cobra solo, como antes.
//
// La receta emitida se SIEMBRA por script (como probar-solicitar-receta-front):
// el Recetario necesita firma, catálogo y obra social y no es lo que se prueba.
import { chromium } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { readFileSync, mkdirSync } from 'node:fs'

const BASE = process.argv[2] ?? 'http://localhost:5193'
const OUT = process.argv[3] ?? '/tmp/receta-confirma-farmacia-front'
if (/gethealthier\.vercel\.app|www\.healthier\.com\.ar/.test(BASE)) throw new Error('Esto no corre contra producción.')
mkdirSync(OUT, { recursive: true })
const SOLO = process.env.SOLO ? process.env.SOLO.split(',') : null
const corre = paso => !SOLO || SOLO.includes(paso)

const leer = ruta => {
  try {
    return Object.fromEntries(readFileSync(ruta, 'utf8').split('\n')
      .filter(l => l.includes('=') && !l.startsWith('#'))
      .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^['"]|['"]$/g, '')] }))
  } catch { return {} }
}
const env = { ...leer(`${process.env.HOME}/Local/Healthier/website/.env`), ...leer(`${process.env.HOME}/Local/.env`) }
const SB_URL = env.HEALTHIER_STAGING_SUPABASE_URL
const admin = createClient(SB_URL, env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY)
const MP_TEST_TOKEN = env.MP_ACCESS_TOKEN_SANDBOX
const FARMACIA_ID = '10000000-0000-0000-0000-000000000001'
const PRODUCTO = 'Amoxicilina 500mg x 21'
const PACIENTE = 'paciente@healthier.app'
const MEDICO = 'profesional@healthier.app'

let fallas = 0
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'} ${msg}`); if (!cond) fallas++ }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const restaurar = []
const foto = async (page, nombre) => page.screenshot({ path: `${OUT}/${nombre}.png`, fullPage: false })

async function entrarCon(page, email) {
  const { data, error } = await admin.auth.admin.generateLink({ type: 'magiclink', email })
  if (error) throw error
  await page.goto(`${BASE}/login`)
  await page.evaluate(async ({ url, anon, hash }) => {
    const r = await fetch(`${url}/auth/v1/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: anon }, body: JSON.stringify({ type: 'magiclink', token_hash: hash }) })
    const s = await r.json()
    localStorage.clear()
    localStorage.setItem(`sb-${new URL(url).hostname.split('.')[0]}-auth-token`, JSON.stringify({ access_token: s.access_token, token_type: s.token_type, expires_in: s.expires_in, expires_at: s.expires_at, refresh_token: s.refresh_token, user: s.user }))
  }, { url: SB_URL, anon: env.HEALTHIER_STAGING_SUPABASE_ANON_KEY, hash: data.properties.hashed_token })
  await page.goto(`${BASE}/login`)
  await page.waitForURL(u => !/\/login/.test(u.pathname), { timeout: 20000 })
}

const idDe = async email => (await admin.from('profiles').select('id').eq('email', email).eq('role', email === PACIENTE ? 'patient' : 'professional').order('created_at').limit(1)).data?.[0]?.id
const ultimoPedido = async pacienteId => (await admin.from('medication_orders')
  .select('id, payment_status, status, receta_estado, receta_medico_id, receta_consulta_id, total')
  .eq('patient_id', pacienteId).neq('payment_status', 'no_pagado').order('created_at', { ascending: false }).limit(1).maybeSingle()).data

/** Suelta las reservas que dejó una corrida anterior (mp-capture, con la service key). */
async function liberarPendientes(pacienteId) {
  const { data } = await admin.from('medication_orders').select('id').eq('patient_id', pacienteId).eq('payment_status', 'autorizado')
  for (const o of data ?? []) {
    await fetch(`${SB_URL}/functions/v1/mp-capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY}` },
      body: JSON.stringify({ action: 'cancel-pharmacy-order', orderId: o.id, motivo: 'Limpieza de la prueba.' }),
    })
  }
}

/** El "Tomar" de la tarjeta del paciente de la prueba (puede haber pedidos de otros). */
const tomarDelPaciente = page => page.locator('div.rounded-\\[20px\\]', { hasText: 'Paciente Demo' })
  .getByRole('button', { name: 'Tomar' }).last()

async function vaciarCarrito(pacienteId) {
  await liberarPendientes(pacienteId)
  const { data } = await admin.from('medication_orders').select('id').eq('patient_id', pacienteId).eq('payment_status', 'no_pagado').eq('status', 'pendiente')
  for (const o of data ?? []) await admin.from('medication_orders').delete().eq('id', o.id)
}

/** Bóveda → Farmacia → busca el producto → "Pedir receta". */
async function abrirHoja(page, busqueda = 'amoxicilina 500') {
  await page.goto(`${BASE}/paciente/documentos`)
  await page.getByText('Farmacia', { exact: true }).first().click()
  await page.waitForURL(/\/paciente\/farmacia/, { timeout: 15000 })
  const buscar = page.getByPlaceholder('Buscar en la farmacia')
  await buscar.click()
  await buscar.pressSequentially(busqueda, { delay: 30 })
  await page.waitForTimeout(1500)
  await page.getByRole('button', { name: /Pedir receta/ }).first().click()
  await page.getByText('Te hacemos la receta, sin costo.').waitFor({ timeout: 10000 })
  await page.waitForTimeout(900) // que termine de subir la hoja
}

/** Del carrito al pago con la tarjeta de prueba de crédito (Mastercard APRO). */
async function pagarConTarjetaDePrueba(page, prefijo) {
  await page.getByRole('button', { name: /Proceder al checkout/ }).click()
  await page.waitForURL(/\/paciente\/farmacia\/checkout/)
  await page.getByRole('button', { name: /Continuar a pago/ }).click()
  await page.waitForURL(/\/paciente\/farmacia\/pago/)
  await page.getByText(/Reservamos el pago en tu tarjeta de crédito/).waitFor({ timeout: 15000 })
  await foto(page, `${prefijo}-pago-aviso-reserva`)
  if (process.env.TARJETA === 'guardada') {
    // La tarjeta guardada (camino de "tarjeta guardada + CVV"): sólo el código.
    await page.waitForTimeout(4000)
    await page.locator('#cvv-tarjeta-guardada').fill('123')
    await page.waitForTimeout(800)
    await page.getByRole('button', { name: /Reservar y pedir receta/ }).click()
    await page.waitForURL(/\/paciente\/farmacia\/pedido\//, { timeout: 40000 })
    return
  }
  await page.getByRole('button', { name: /Agregar nueva tarjeta/i }).click()
  await page.getByLabel(/Guardar esta tarjeta/).uncheck().catch(() => {})
  await page.waitForTimeout(4000)
  const seguros = page.locator('iframe[src*="secure-fields"], iframe[name*="cardNumber"], iframe[name*="expirationDate"], iframe[name*="securityCode"]')
  await seguros.first().waitFor({ timeout: 20000 })
  const valores = ['5031755734530604', '11/30', '123']
  for (let i = 0; i < Math.min(3, await seguros.count()); i++) {
    await seguros.nth(i).contentFrame().locator('input:visible').first().fill(valores[i])
  }
  await page.locator('input[name="HOLDER_NAME"], #form-checkout__cardholderName, input[id*="cardholderName"]').first().fill('APRO')
  const doc = page.locator('input[name="IDENTIFICATION_NUMBER"], input[id*="identificationNumber"], input[placeholder="99999999"]').first()
  if (await doc.isVisible().catch(() => false)) { await doc.click(); await doc.pressSequentially('12345678', { delay: 40 }); await doc.press('Tab') }
  await page.waitForTimeout(1500)
  const mail = page.locator('input[name="EMAIL"], input[id*="email"]').first()
  if (await mail.isVisible().catch(() => false)) await mail.fill('comprador.prueba@example.com')
  const pagar = page.getByRole('button', { name: /^Pagar|Reservar y pedir receta/ }).last()
  await pagar.click()
  await page.waitForURL(/\/paciente\/farmacia\/pedido\//, { timeout: 15000 }).catch(async () => {
    await pagar.click().catch(() => {})
    await page.waitForURL(/\/paciente\/farmacia\/pedido\//, { timeout: 40000 })
  })
}

const browser = await chromium.launch()
let actual = null
const nueva = async (viewport = { width: 390, height: 844 }) => {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2 })
  const page = await ctx.newPage()
  actual = page
  page.on('pageerror', e => console.log(`   [pageerror] ${e.message}`))
  page.on('response', async r => {
    if (/functions\/v1\/mp-/.test(r.url()) && r.request().method() === 'POST') {
      console.log(`   [${r.url().split('/').pop()}] ${r.status()} ${(await r.text().catch(() => '')).slice(0, 300)}`)
    }
  })
  return page
}


const RECETAS = {
  ibuprofeno400: { medication_name: 'IBU EVANOL', nombre_droga: 'ibuprofeno', presentacion: '400 mg comp.x 20', concentration: '400 mg', quantity: '1 caja', dosage_text: '1 comprimido cada 8 horas por 5 días' },
  amoxicilina875: { medication_name: 'AMOXIDAL', nombre_droga: 'amoxicilina', presentacion: '875 mg comp.x 14', concentration: '875 mg', quantity: '1 caja', dosage_text: '1 comprimido cada 12 horas por 7 días' },
  exacta: { medication_name: 'Amoxicilina 500mg x 21', dosage_text: 'cada 8 horas', quantity: '1 caja' },
}

async function sembrarReceta(pacienteId, medicoId, datos) {
  const { data: rx, error } = await admin.from('clinical_medications').insert({
    patient_id: pacienteId, professional_id: medicoId, professional_license_type: 'MN', professional_license_number: '0',
    rcta_status: 'issued', rcta_issued_at: new Date().toISOString(), ...datos,
  }).select('id').single()
  if (error) throw error
  restaurar.push(() => admin.from('clinical_medications').update({ status: 'cancelled' }).eq('id', rx.id))
  console.log(`   · receta sembrada por script: ${datos.medication_name} ${datos.presentacion ?? ''}`)
}

/** Paciente: pide receta de un producto y reserva. Devuelve la página y el pedido. */
async function pacienteReserva(pacienteId, busqueda, prefijo) {
  await vaciarCarrito(pacienteId)
  const page = await nueva()
  await entrarCon(page, PACIENTE)
  await abrirHoja(page, busqueda)
  await page.getByRole('button', { name: 'Comprar y pedir receta' }).click()
  await page.getByRole('button', { name: /Proceder al checkout/ }).waitFor({ timeout: 15000 })
  await pagarConTarjetaDePrueba(page, prefijo)
  await page.getByText('Esperando tu receta').waitFor({ timeout: 20000 })
  return { page, pedido: await ultimoPedido(pacienteId) }
}

/** Médico: tablero → Tomar → (receta) → "Receta lista: cobrar". Devuelve el texto del aviso. */
async function medicoCobra(pacienteId, medicoId, receta, prefijo) {
  const page = await nueva({ width: 1440, height: 900 })
  await entrarCon(page, MEDICO)
  await page.getByRole('link', { name: /Pedidos de receta/ }).first().click()
  await page.waitForURL(/\/profesional\/pedidos-receta/)
  await tomarDelPaciente(page).waitFor({ timeout: 15000 })
  await tomarDelPaciente(page).click()
  await page.waitForURL(/\/profesional\/consulta\//, { timeout: 20000 })
  await page.getByText('Pedido de receta de farmacia').waitFor({ timeout: 20000 })
  await sembrarReceta(pacienteId, medicoId, receta)
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => /Receta lista: cobrar/.test(b.textContent) && !b.disabled), null, { timeout: 30000 })
  await foto(page, `${prefijo}-medico-lista-para-cobrar`)
  await page.getByRole('button', { name: /Receta lista: cobrar y enviar a la farmacia/ }).click()
  await page.waitForURL(/\/profesional\/pedidos-receta/, { timeout: 30000 })
  await page.waitForTimeout(1200)
  await foto(page, `${prefijo}-medico-despues-de-cobrar`)
  const hoy = await page.locator('body').innerText()
  await page.context().close()
  return hoy
}

async function farmaciaResuelve(pedidoId, confirmar, prefijo) {
  const far = await nueva({ width: 1440, height: 900 })
  await entrarCon(far, 'farmacia@staging.healthier.app')
  await far.getByRole('link', { name: 'Pedidos' }).first().click().catch(() => {})
  await far.waitForURL(/\/farmacia\/pedidos/)
  await far.waitForTimeout(1500)
  await foto(far, `${prefijo}-farmacia-lista`)
  const fila = far.locator('tr', { hasText: pedidoId.slice(0, 8) })
  ok(await fila.getByText('Confirmar receta').isVisible().catch(() => false), `${prefijo}: la lista de la farmacia marca "Confirmar receta"`)
  await fila.getByRole('button', { name: 'Revisar receta' }).click()
  await far.getByText('Confirmar que la receta cubre este producto').waitFor({ timeout: 15000 })
  await far.waitForTimeout(800)
  await foto(far, `${prefijo}-farmacia-confirmar`)
  const txt = await far.locator('body').innerText()
  if (confirmar) {
    await far.getByRole('button', { name: 'La receta cubre el producto' }).click()
  } else {
    await far.getByRole('button', { name: 'No lo cubre' }).click()
    await far.getByPlaceholder(/otra concentración/).fill('La receta es de 875 mg y el producto es de 500 mg.')
    await far.getByRole('button', { name: 'Rechazar', exact: true }).click()
  }
  await far.waitForTimeout(8000)
  await far.reload()
  await far.waitForTimeout(1500)
  await foto(far, `${prefijo}-farmacia-${confirmar ? 'confirmada' : 'rechazada'}`)
  await far.context().close()
  return txt
}

const estado = async id => (await admin.from('medication_orders').select('payment_status, status, receta_estado, receta_motivo_rechazo').eq('id', id).single()).data

try {
  const pacienteId = await idDe(PACIENTE)
  const medicoId = await idDe(MEDICO)
  const { data: pp } = await admin.from('professional_profiles').select('medico_healthier').eq('user_id', medicoId).single()
  if (!pp?.medico_healthier) {
    await admin.from('professional_profiles').update({ medico_healthier: true }).eq('user_id', medicoId)
    restaurar.push(() => admin.from('professional_profiles').update({ medico_healthier: false }).eq('user_id', medicoId))
  }

  const { data: yaTenia } = await admin.from('pharmacy_mp_accounts').select('pharmacy_id').eq('pharmacy_id', FARMACIA_ID).maybeSingle()
  if (!yaTenia) {
    const yo = await fetch('https://api.mercadopago.com/users/me', { headers: { Authorization: `Bearer ${MP_TEST_TOKEN}` } }).then(r => r.json())
    await admin.from('pharmacy_mp_accounts').insert({
      pharmacy_id: FARMACIA_ID, mp_user_id: String(yo.id), access_token: MP_TEST_TOKEN, active: true, live_mode: false,
      mp_nickname: 'vendedor-simulado-front', connected_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString(),
    })
    restaurar.push(() => admin.from('pharmacy_mp_accounts').delete().eq('pharmacy_id', FARMACIA_ID).eq('mp_nickname', 'vendedor-simulado-front'))
  }

  // ── A · coincide la droga → la farmacia confirma → se cobra ─────────────
  if (corre('A')) {
    const { page, pedido } = await pacienteReserva(pacienteId, 'ibu evanol', 'A')
    ok(pedido?.payment_status === 'autorizado', `A: reservado ${JSON.stringify(pedido)}`)
    const hoy = await medicoCobra(pacienteId, medicoId, RECETAS.ibuprofeno400, 'A')
    let e = await estado(pedido.id)
    ok(e.payment_status === 'autorizado' && e.receta_estado === 'farmacia_confirma', `A: "Cobrar" del médico no cobra, pasa a la farmacia: ${JSON.stringify(e)}`)
    ok(/La farmacia confirma que la receta cubre el producto/.test(hoy), 'A: el médico lo ve en "Hoy" como "La farmacia confirma…"')

    const s = await fetch(`${SB_URL}/functions/v1/mp-capture`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY}` }, body: JSON.stringify({ action: 'sweep' }) }).then(r => r.json())
    e = await estado(pedido.id)
    ok(e.payment_status === 'autorizado' && e.receta_estado === 'farmacia_confirma', `A: el barrido no lo cobra (${JSON.stringify(s?.data?.farmacia)})`)

    await page.reload()
    await page.getByText('La farmacia está revisando tu receta').waitFor({ timeout: 20000 })
    await foto(page, 'A-paciente-farmacia-revisando')
    ok(await page.getByText('Reservado, no cobrado').isVisible(), 'A: paciente ve "La farmacia está revisando tu receta · Reservado, no cobrado"')

    const txt = await farmaciaResuelve(pedido.id, true, 'A')
    ok(/ibuprofeno/i.test(txt) && /400 mg/.test(txt) && /Ibu Evanol/i.test(txt), 'A: la farmacia ve la receta (droga, 400 mg) al lado del producto')
    e = await estado(pedido.id)
    ok(e.payment_status === 'pagado' && e.receta_estado === 'resuelta', `A: la farmacia confirma → cobrado: ${JSON.stringify(e)}`)
    await page.reload()
    await page.getByText('Cobrado', { exact: true }).waitFor({ timeout: 20000 })
    await foto(page, 'A-paciente-cobrado')
    ok(true, 'A: paciente ve "Cobrado"')
    await page.context().close()
  }

  // ── B · la farmacia rechaza → liberado y cancelado con motivo ───────────
  if (corre('B')) {
    const { page, pedido } = await pacienteReserva(pacienteId, 'amoxicilina 500', 'B')
    await medicoCobra(pacienteId, medicoId, RECETAS.amoxicilina875, 'B')
    let e = await estado(pedido.id)
    ok(e.receta_estado === 'farmacia_confirma', `B: receta de 875 mg → a confirmar: ${JSON.stringify(e)}`)
    await farmaciaResuelve(pedido.id, false, 'B')
    e = await estado(pedido.id)
    ok(e.status === 'cancelado' && e.payment_status !== 'pagado' && e.receta_estado === 'rechazada', `B: rechazo → liberado: ${JSON.stringify(e)}`)
    await page.reload()
    await page.getByText('No se te cobró nada').waitFor({ timeout: 30000 })
    ok(await page.getByText(/875 mg/).first().isVisible(), 'B: paciente ve "No se te cobró nada" con el motivo')
    await foto(page, 'B-paciente-liberado')
    await page.context().close()
  }

  // ── C · exacta → se cobra sola (no cambia) ──────────────────────────────
  if (corre('C')) {
    const { page, pedido } = await pacienteReserva(pacienteId, 'amoxicilina 500', 'C')
    const hoy = await medicoCobra(pacienteId, medicoId, RECETAS.exacta, 'C')
    const e = await estado(pedido.id)
    ok(e.payment_status === 'pagado' && e.receta_estado === 'resuelta', `C: receta exacta → cobrado sin la farmacia: ${JSON.stringify(e)}`)
    ok(/Enviado a la farmacia/.test(hoy), 'C: el médico ve "Enviado a la farmacia"')
    await page.context().close()
  }
} catch (e) {
  fallas++
  console.log(`❌ ${e.message.split('\n')[0]}\n${(e.stack ?? '').split('\n').find(l => l.includes('probar-receta')) ?? ''}`)
  if (actual) await actual.screenshot({ path: `${OUT}/_error.png` }).catch(() => {})
} finally {
  for (const f of restaurar.reverse()) await Promise.resolve().then(f).catch(() => {})
  await browser.close()
}

console.log(fallas ? `\n❌ ${fallas} falla(s). Capturas en ${OUT}` : `\n✅ Todo en verde. Capturas en ${OUT}`)
process.exit(fallas ? 1 : 0)
