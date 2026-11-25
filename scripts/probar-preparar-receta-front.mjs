#!/usr/bin/env node
// Prueba DESDE EL FRONT de "Preparar receta" — SÓLO STAGING (emite contra homologación).
//
//   node scripts/probar-preparar-receta-front.mjs [base] [carpeta-capturas]
//   (base por defecto http://localhost:5193 con .env.local apuntando a staging)
//   SOLO=A, SOLO=B o SOLO=C (2 productos) para correr un caso. SOLO_PACIENTE=1 sólo deja un pedido reservado.
//
// A · Acemuk Día/Noche (caso real del pedido 49ca12aa de prod): el paciente pide
//     receta y reserva; el médico toma el pedido, toca "Preparar receta", el
//     Recetario queda armado con ACEMUK DIA Y NOCHE comp.eferv.x 16; toca
//     "Emitir receta"; "Receta lista" se habilita; cobrar → lo confirma la farmacia.
// B · Ibu Evanol 600 (médico a 390 px, como en la app): cubre exacto → se cobra.
// C · 2 productos: "1 de 2" → "Guardar y seguir" → "Emitir receta" emite los dos juntos.
// D · Más de 3 envases: "Preparar receta" no arma nada y explica por qué.
// E · Consulta que ya tiene una receta (el médico emitió otra a mano): "Preparar
//     receta" avisa y no abre nada.
import { chromium } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { readFileSync, mkdirSync } from 'node:fs'

const BASE = process.argv[2] ?? 'http://localhost:5193'
const OUT = process.argv[3] ?? '/tmp/preparar-receta-front'
// Lista blanca: local (apuntando a la base de staging) o staging. Nada más:
// emite recetas y reserva con tarjeta.
const host = new URL(BASE).hostname
const esLocal = ['localhost', '127.0.0.1'].includes(host)
if (!esLocal && host !== 'staging.healthier.com.ar' && !/^gethealthier-staging[\w-]*\.vercel\.app$/.test(host)) {
  throw new Error(`Esto corre sólo contra local o staging, no contra ${host}.`)
}
if (esLocal && !readFileSync('.env.local', 'utf8').includes('itjhrvlzuqvyhqtffumc')) {
  throw new Error('El .env.local no apunta a la base de staging.')
}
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

/**
 * Las recetas que emiten estas pruebas (las del médico de prueba a este
 * paciente en las últimas horas) se dan de baja: con una receta vigente la farmacia muestra "Agregar" en vez de
 * "Pedir receta" y la corrida siguiente no puede pedir receta.
 */
async function bajarRecetasDePrueba(pacienteId) {
  await admin.from('clinical_medications').update({ status: 'cancelled' })
    .eq('patient_id', pacienteId).eq('professional_id', await idDe(MEDICO)).eq('status', 'active').gte('created_at', new Date(Date.now() - 6 * 3600e3).toISOString())
}

async function vaciarCarrito(pacienteId) {
  await bajarRecetasDePrueba(pacienteId)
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



/** Paciente: pide receta de un producto y reserva. Devuelve el pedido. */
async function pacienteReserva(pacienteId, busqueda, prefijo) {
  await vaciarCarrito(pacienteId)
  const page = await nueva()
  await entrarCon(page, PACIENTE)
  // Uno o varios productos: cada uno se suma al mismo carrito (vive en la base).
  for (const b of [busqueda].flat()) {
    await abrirHoja(page, b)
    await page.getByRole('button', { name: 'Comprar y pedir receta' }).click()
    await page.getByRole('button', { name: /Proceder al checkout/ }).waitFor({ timeout: 15000 })
  }
  await pagarConTarjetaDePrueba(page, prefijo)
  await page.getByText('Esperando tu receta').waitFor({ timeout: 20000 })
  await page.context().close()
  return ultimoPedido(pacienteId)
}

/**
 * Médico: tablero → Tomar → "Preparar receta" → revisa el formulario armado →
 * "Emitir receta" (emisión real contra HOMOLOGACIÓN) → "Receta lista: cobrar".
 */
async function medicoPreparaYEmite({ prefijo, producto, esperado, viewport }) {
  const page = await nueva(viewport)
  await entrarCon(page, MEDICO)
  if (viewport.width >= 1024) {
    await page.getByRole('link', { name: /Pedidos de receta/ }).first().click()
  } else {
    await page.goto(`${BASE}/profesional/pedidos-receta`)
  }
  await page.waitForURL(/\/profesional\/pedidos-receta/)
  await tomarDelPaciente(page).waitFor({ timeout: 15000 })
  await tomarDelPaciente(page).click()
  await page.waitForURL(/\/profesional\/consulta\//, { timeout: 20000 })
  await page.getByText('Pedido de receta de farmacia').waitFor({ timeout: 20000 })
  ok(!/\/videollamada/.test(page.url()), `${prefijo}: todo desde la consulta, sin entrar a la videollamada`)
  await foto(page, `${prefijo}-1-tarjeta`)

  await page.getByRole('button', { name: 'Preparar receta' }).click()
  await page.getByText('Receta del pedido de farmacia').waitFor({ timeout: 30000 })
  await page.waitForTimeout(1200) // el scroll suave hasta el botón
  await foto(page, `${prefijo}-2-recetario-armado`)
  const form = page.locator('div', { has: page.getByText('Receta del pedido de farmacia') }).last()
  const texto = await form.innerText()
  ok(texto.toLowerCase().includes(esperado.nombre.toLowerCase()) && texto.includes(`cód. ${esperado.regNo}`), `${prefijo}: ${producto} → ${esperado.nombre} (cód. ${esperado.regNo}) elegido del vademécum`)
  ok(await page.locator('input[placeholder="Ej: 30 comp., 1 frasco"]').inputValue() === esperado.cantidad, `${prefijo}: cantidad "${esperado.cantidad}"`)
  ok(await page.locator('input[placeholder="Ej: 1 comprimido, 5ml, 10mg/kg"]').inputValue() === 'Según indicación médica', `${prefijo}: indicación por defecto`)
  const emitir = page.getByRole('button', { name: 'Emitir receta', exact: true })
  ok(await emitir.isVisible() && await emitir.evaluate(b => { const r = b.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight }), `${prefijo}: el botón "Emitir receta" queda a la vista`)
  ok(!(await page.getByRole('button', { name: /Receta lista: cobrar/ }).isEnabled()), `${prefijo}: antes de emitir, cobrar sigue apagado`)

  await emitir.click()
  await page.getByText(/Receta electrónica emitida|Receta emitida con/).first().waitFor({ timeout: 90000 })
  await page.waitForTimeout(800)
  await foto(page, `${prefijo}-3-emitida`)
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => /Receta lista: cobrar/.test(b.textContent) && !b.disabled), null, { timeout: 30000 })
  await page.getByRole('button', { name: /Receta lista: cobrar/ }).scrollIntoViewIfNeeded()
  await foto(page, `${prefijo}-4-lista-para-cobrar`)
  ok(true, `${prefijo}: "Receta lista: cobrar" se habilitó con la receta emitida`)
  await page.getByRole('button', { name: /Receta lista: cobrar y enviar a la farmacia/ }).click()
  const aviso = await page.locator('body').getByText(/La farmacia confirma|Cobrado\. El pedido/).first().textContent({ timeout: 30000 }).catch(() => '')
  await page.waitForURL(/\/profesional\/pedidos-receta/, { timeout: 30000 }).catch(() => {})
  await foto(page, `${prefijo}-5-despues-de-cobrar`)
  await page.context().close()
  return aviso
}

const pacienteId = await idDe(PACIENTE)
// SOLO_PACIENTE=1: sólo deja un pedido de Acemuk Día/Noche reservado (para
// recorrer el lado del médico a mano, por ejemplo en la app). No lo libera.
if (process.env.SOLO_PACIENTE) {
  const pedido = await pacienteReserva(pacienteId, 'acemuk dia', 'P')
  console.log(`Pedido reservado: ${pedido?.id} (${pedido?.payment_status})`)
  await browser.close()
  process.exit(pedido?.payment_status === 'autorizado' ? 0 : 1)
}
try {
  if (corre('A')) {
    // A · El caso real (pedido 49ca12aa de prod): Acemuk Día/Noche, sin
    // concentración → la receta lo cubre por la droga → lo confirma la farmacia.
    const pedido = await pacienteReserva(pacienteId, 'acemuk dia', 'A')
    ok(pedido?.payment_status === 'autorizado', `A: pedido reservado (${pedido?.id?.slice(0, 8)})`)
    const aviso = await medicoPreparaYEmite({
      prefijo: 'A', producto: 'Acemuk Dia/noche Comp Ef X16', viewport: { width: 1440, height: 900 },
      esperado: { nombre: 'Acemuk Dia Y Noche', regNo: '44683', cantidad: '1 envase' },
    })
    const fin = await ultimoPedido(pacienteId)
    ok(/La farmacia confirma/.test(aviso) && fin.receta_estado === 'farmacia_confirma' && fin.payment_status === 'autorizado',
      `A: cobrar → pasa a la farmacia para confirmar (estado ${fin.receta_estado}, pago ${fin.payment_status})`)
    await liberarPendientes(pacienteId)
  }
  if (corre('B')) {
    // B · Ibu Evanol 600: el vademécum trae la concentración → cubre exacto → se cobra.
    // Médico en ancho de teléfono (como la WebView de la app).
    const pedido = await pacienteReserva(pacienteId, 'ibu evanol 600', 'B')
    ok(pedido?.payment_status === 'autorizado', `B: pedido reservado (${pedido?.id?.slice(0, 8)})`)
    const aviso = await medicoPreparaYEmite({
      prefijo: 'B', producto: 'Ibu Evanol 600mg Cblx20', viewport: { width: 390, height: 844 },
      esperado: { nombre: 'Ibu Evanol 600', regNo: '63201', cantidad: '1 envase' },
    })
    await sleep(3000)
    const fin = await ultimoPedido(pacienteId)
    ok(/Cobrado/.test(aviso) && fin.payment_status === 'pagado', `B: cobrar → cobrado sin pasar por la farmacia (pago ${fin.payment_status}, estado ${fin.receta_estado})`)
  }
  if (corre('C')) {
    // C · Pedido con 2 productos (Acemuk Día/Noche + Ibu Evanol 600): "1 de 2" →
    // "Guardar y seguir" → "2 de 2" → "Emitir receta" emite los dos juntos.
    // Después, cambiar de pestaña del Recetario no tiene que volver a abrir el
    // formulario armado (riesgo de una segunda receta).
    const desdeC = new Date().toISOString()
    const pedido = await pacienteReserva(pacienteId, ['acemuk dia', 'ibu evanol 600'], 'C')
    ok(pedido?.payment_status === 'autorizado', `C: pedido de 2 productos reservado (${pedido?.id?.slice(0, 8)})`)
    const page = await nueva({ width: 1440, height: 900 })
    await entrarCon(page, MEDICO)
    await page.getByRole('link', { name: /Pedidos de receta/ }).first().click()
    await page.waitForURL(/\/profesional\/pedidos-receta/)
    await tomarDelPaciente(page).waitFor({ timeout: 15000 })
    await tomarDelPaciente(page).click()
    await page.waitForURL(/\/profesional\/consulta\//, { timeout: 20000 })
    await page.getByText('Pedido de receta de farmacia').waitFor({ timeout: 20000 })
    await page.getByRole('button', { name: 'Preparar receta' }).click()
    await page.getByText(/Receta del pedido de farmacia · 1 de 2/).waitFor({ timeout: 30000 })
    await page.waitForTimeout(1000)
    await foto(page, 'C-1-paso-1')
    ok(true, 'C: formulario armado "1 de 2"')
    await page.getByRole('button', { name: 'Guardar y seguir' }).click()
    await page.getByText(/Receta del pedido de farmacia · 2 de 2/).waitFor({ timeout: 20000 })
    await page.waitForTimeout(1000)
    await foto(page, 'C-2-paso-2')
    ok(true, 'C: "Guardar y seguir" pasa a "2 de 2"')
    await page.getByRole('button', { name: 'Emitir receta', exact: true }).click()
    await page.getByText(/Receta electrónica emitida|Receta emitida con/).first().waitFor({ timeout: 90000 })
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => /Receta lista: cobrar/.test(b.textContent) && !b.disabled), null, { timeout: 30000 })
    await foto(page, 'C-3-emitida')
    const { data: filas } = await admin.from('clinical_medications').select('reg_no, rcta_status, rcta_prescription_id')
      .eq('patient_id', pacienteId).eq('professional_id', await idDe(MEDICO)).eq('status', 'active').gte('created_at', desdeC)
    const deC = (filas ?? []).filter(f => ['44683', '63201'].includes(String(f.reg_no)))
    ok(deC.length === 2 && deC.every(f => f.rcta_status === 'issued') && new Set(deC.map(f => f.rcta_prescription_id)).size === 1,
      `C: los 2 medicamentos emitidos en una sola receta (${deC.map(f => `${f.reg_no}:${f.rcta_status}`).join(', ')})`)
    // Cambiar de pestaña y volver: el formulario armado no reaparece.
    await page.getByRole('button', { name: /Estudios/ }).first().click()
    await page.waitForTimeout(800)
    await page.getByRole('button', { name: /Medicamentos/ }).first().click()
    await page.waitForTimeout(2500)
    ok(!(await page.getByText(/Receta del pedido de farmacia/).isVisible().catch(() => false)),
      'C: volver a la pestaña Medicamentos no reabre el formulario armado')
    await foto(page, 'C-4-tras-cambiar-pestana')
    await page.getByRole('button', { name: /Receta lista: cobrar y enviar a la farmacia/ }).click()
    const aviso = await page.locator('body').getByText(/La farmacia confirma|Cobrado\. El pedido/).first().textContent({ timeout: 30000 }).catch(() => '')
    await page.context().close()
    const fin = await ultimoPedido(pacienteId)
    ok(!!aviso && ['farmacia_confirma', 'resuelta'].includes(fin.receta_estado),
      `C: cobrar → ${aviso?.trim().slice(0, 60)} (estado ${fin.receta_estado}, pago ${fin.payment_status})`)
    await liberarPendientes(pacienteId)
  }
  if (corre('D')) {
    // D · Más de 3 envases. La cantidad se sube en la base después de reservar
    // (sólo para armar el caso; el médico no cobra): ninguna receta lo cubre.
    const pedido = await pacienteReserva(pacienteId, 'acemuk dia', 'D')
    ok(pedido?.payment_status === 'autorizado', `D: pedido reservado (${pedido?.id?.slice(0, 8)})`)
    await admin.from('medication_order_items').update({ quantity: 4 }).eq('order_id', pedido.id).eq('receta_via', 'solicitar')
    const page = await nueva({ width: 1440, height: 900 })
    await entrarCon(page, MEDICO)
    await page.getByRole('link', { name: /Pedidos de receta/ }).first().click()
    await page.waitForURL(/\/profesional\/pedidos-receta/)
    await tomarDelPaciente(page).waitFor({ timeout: 15000 })
    await tomarDelPaciente(page).click()
    await page.waitForURL(/\/profesional\/consulta\//, { timeout: 20000 })
    await page.getByText('Pedido de receta de farmacia').waitFor({ timeout: 20000 })
    await page.getByRole('button', { name: 'Preparar receta' }).click()
    const aviso = await page.getByText(/una receta cubre hasta 3 envases/i).first().textContent({ timeout: 20000 }).catch(() => '')
    await page.waitForTimeout(1500)
    await foto(page, 'D-1-mas-de-3-envases')
    ok(/4 envases/.test(aviso), `D: aviso al médico — "${aviso.trim().slice(0, 90)}…"`)
    ok(!(await page.getByText(/Receta del pedido de farmacia/).isVisible().catch(() => false)), 'D: no se arma ninguna receta')
    await page.context().close()
    await liberarPendientes(pacienteId)
  }
  if (corre('E')) {
    const pedido = await pacienteReserva(pacienteId, 'acemuk dia', 'E')
    ok(pedido?.payment_status === 'autorizado', `E: pedido reservado (${pedido?.id?.slice(0, 8)})`)
    const page = await nueva({ width: 1440, height: 900 })
    await entrarCon(page, MEDICO)
    await page.getByRole('link', { name: /Pedidos de receta/ }).first().click()
    await page.waitForURL(/\/profesional\/pedidos-receta/)
    await tomarDelPaciente(page).waitFor({ timeout: 15000 })
    await tomarDelPaciente(page).click()
    await page.waitForURL(/\/profesional\/consulta\//, { timeout: 20000 })
    await page.getByText('Pedido de receta de farmacia').waitFor({ timeout: 20000 })
    // El médico emite a mano otra cosa (amoxicilina) desde el Recetario.
    const buscar = page.getByPlaceholder(/Buscá en el vademécum/)
    await buscar.waitFor({ timeout: 20000 })
    await buscar.click()
    await buscar.pressSequentially('amoxicilina', { delay: 40 })
    await page.locator('li button').first().waitFor({ timeout: 20000 })
    await page.locator('li button').first().click()
    await page.locator('input[placeholder="Ej: 1 comprimido, 5ml, 10mg/kg"]').fill('1 comprimido')
    await page.getByRole('button', { name: /Guardar medicación/ }).click()
    await page.getByRole('button', { name: 'Emitir receta', exact: true }).click()
    await page.getByText(/Receta electrónica emitida|Receta emitida con/).first().waitFor({ timeout: 90000 })
    await page.waitForTimeout(1000)
    ok(true, 'E: el médico emitió una receta a mano en la consulta')
    await page.getByRole('button', { name: 'Preparar receta' }).scrollIntoViewIfNeeded()
    await page.getByRole('button', { name: 'Preparar receta' }).click()
    const aviso = await page.getByText('Esta consulta ya tiene una receta. Revisala en el Recetario.').first().textContent({ timeout: 15000 }).catch(() => '')
    await page.waitForTimeout(1500)
    await foto(page, 'E-1-ya-tiene-receta')
    ok(!!aviso, 'E: "Preparar receta" avisa que la consulta ya tiene una receta')
    ok(!(await page.getByText(/Receta del pedido de farmacia/).isVisible().catch(() => false)), 'E: no se abre el formulario armado')
    await page.context().close()
    await liberarPendientes(pacienteId)
  }
} catch (e) {
  console.log(`❌ ${e.message}`)
  if (actual) await foto(actual, 'error').catch(() => {})
  fallas++
} finally {
  await liberarPendientes(pacienteId).catch(() => {})
  await bajarRecetasDePrueba(pacienteId).catch(() => {})
  for (const f of restaurar) await f().catch(() => {})
  await browser.close()
}
console.log(fallas ? `\n${fallas} falla(s) — capturas en ${OUT}` : `\nTodo en verde — capturas en ${OUT}`)
process.exit(fallas ? 1 : 0)
