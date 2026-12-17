/**
 * Guardia on demand — recorrido desde el front como super admin (escritorio y
 * celular). Entra por el menú, no por la URL, navega semanas, cambia de vista y
 * abre el panel de una franja. Saca capturas.
 *
 *   node scripts/verificar-guardia-front.mjs [--base http://localhost:5173] [--semana 2026-11-23] [--out dir]
 *
 * Sesión: magic link del Admin API de staging (no toca contraseñas). Prende
 * "Incluir cuentas de prueba" porque en staging todas las cuentas lo son.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith('--') ? [...acc, [v.slice(2), all[i + 1]]] : acc), []))
const BASE = args.base || 'http://localhost:5173'
const OUT = path.resolve(args.out || '.verify/guardia')
const SEMANA = args.semana || null // lunes 'YYYY-MM-DD' con datos, para el panel
fs.mkdirSync(OUT, { recursive: true })

const env = {}
for (const l of fs.readFileSync(path.join(os.homedir(), 'Local/.env'), 'utf8').split('\n')) {
  const m = l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
  if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
}
const SB = env.HEALTHIER_STAGING_SUPABASE_URL
const post = async (u, body, key) => {
  const r = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` }, body: JSON.stringify(body) })
  if (!r.ok) throw new Error(`${u} → ${r.status} ${await r.text()}`)
  return r.json()
}
async function sesion(email) {
  const link = await post(`${SB}/auth/v1/admin/generate_link`, { type: 'magiclink', email }, env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY)
  const s = await post(`${SB}/auth/v1/verify`, { type: 'magiclink', token_hash: link.hashed_token || link.properties?.hashed_token }, env.HEALTHIER_STAGING_SUPABASE_ANON_KEY)
  const ref = new URL(SB).host.split('.')[0]
  return { [`sb-${ref}-auth-token`]: JSON.stringify(s), 'superadmin.incluirPrueba': '1' }
}

const errores = []
const ok = (cond, msg) => { if (!cond) errores.push(msg); console.log(`${cond ? '✓' : '✗'} ${msg}`) }

const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch())
const storage = await sesion('superadmin@healthier.app')

async function abrir(viewport, mobile) {
  const ctx = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 2 })
  await ctx.addInitScript((s) => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v) }, storage)
  const page = await ctx.newPage()
  page.on('pageerror', e => errores.push(`JS: ${e.message}`))
  await page.goto(`${BASE}/super-admin/dashboard`, { waitUntil: 'networkidle' })
  return page
}

async function irASemana(page, lunes) {
  // Retrocede con ‹ hasta que el rango arranque en ese lunes (máx. 10 semanas).
  for (let i = 0; i < 10; i++) {
    const r = await page.getByTestId('guardia-rango').innerText()
    if (r.match(/^(\d+)/)?.[1] === String(Number(lunes.slice(8, 10)))) return
    await page.getByLabel('Anterior').click()
    await page.waitForTimeout(700)
  }
}

// ── Escritorio ───────────────────────────────────────────────────────────────
{
  const page = await abrir({ width: 1440, height: 900 }, false)
  await page.getByRole('link', { name: 'Guardia' }).first().click()
  await page.getByTestId('guardia-semana').waitFor()
  await page.waitForTimeout(800)
  ok(page.url().endsWith('/super-admin/guardia'), 'escritorio: se llega desde el menú')
  ok(await page.getByTestId('guardia-resumen').isVisible(), 'escritorio: tarjetas de % y pedidos sin atender')
  await page.screenshot({ path: `${OUT}/escritorio-semana-actual.png` })

  if (SEMANA) {
    await irASemana(page, SEMANA)
    await page.waitForTimeout(800)
    await page.screenshot({ path: `${OUT}/escritorio-semana.png` })
    const verdes = await page.getByTestId('guardia-celda-on').count()
    ok(verdes > 0, `escritorio: semana ${SEMANA} con franjas disponibles (${verdes})`)
    const puntos = page.getByTestId('guardia-punto')
    ok(await puntos.count() > 0, 'escritorio: hay puntos rojos de pedidos sin atender')
    await puntos.first().click()
    await page.getByTestId('guardia-panel').waitFor()
    await page.waitForTimeout(400)
    ok(await page.getByTestId('guardia-pedido').count() > 0, 'escritorio: el panel lista el pedido')
    const tipo = await page.getByTestId('guardia-pedido-tipo').first().innerText()
    ok(['Sin disponibilidad', 'Nadie aceptó'].includes(tipo), `escritorio: rótulo del tipo (${tipo})`)
    await page.screenshot({ path: `${OUT}/escritorio-panel.png` })
    await page.keyboard.press('Escape')
    // Un verde abre quién estuvo en línea
    await page.getByTestId('guardia-celda-on').first().click()
    await page.getByTestId('guardia-panel').waitFor()
    ok(await page.getByTestId('guardia-en-linea').count() > 0, 'escritorio: franja verde → profesionales en línea con horario')
    await page.screenshot({ path: `${OUT}/escritorio-panel-en-linea.png` })
    await page.keyboard.press('Escape')
    // Vista Día del día del primer intervalo: clic en "Día"
    await page.getByRole('tab', { name: 'Día' }).click()
    await page.getByTestId('guardia-dia').waitFor()
    // Buscar un día con profesionales (hasta 7 hacia adelante desde el lunes)
    for (let i = 0; i < 7 && !(await page.getByTestId('guardia-dia-profesional').count()); i++) {
      await page.getByLabel('Siguiente').click()
      await page.waitForTimeout(700)
    }
    ok(await page.getByTestId('guardia-dia-profesional').count() > 0, 'escritorio: vista Día con una fila por profesional')
    await page.screenshot({ path: `${OUT}/escritorio-dia.png` })
  }
  await page.context().close()
}

// ── Celular ──────────────────────────────────────────────────────────────────
{
  const page = await abrir({ width: 390, height: 844 }, true)
  await page.getByRole('button', { name: 'Más' }).click()
  await page.getByRole('button', { name: /^Guardia/ }).click()
  await page.getByTestId('guardia-celular').waitFor()
  await page.waitForTimeout(800)
  ok(page.url().endsWith('/super-admin/guardia'), 'celular: se llega desde "Más"')
  await page.screenshot({ path: `${OUT}/celular-3dias-actual.png`, fullPage: true })
  if (SEMANA) {
    // Ir a los 3 días que terminan el miércoles de esa semana
    for (let i = 0; i < 30; i++) {
      const r = await page.getByTestId('guardia-rango').innerText()
      // El rango "a–b mes": parar cuando el miércoles de esa semana cae adentro.
      const mie = Number(SEMANA.slice(8, 10)) + 2
      const m = r.match(/^(\d+)–(\d+) /)
      if (m && Number(m[1]) <= mie && mie <= Number(m[2]) && Number(m[1]) < Number(m[2])) break
      await page.getByLabel('Anterior').click()
      await page.waitForTimeout(600)
    }
    await page.screenshot({ path: `${OUT}/celular-3dias.png`, fullPage: true })
    await page.getByRole('tab', { name: '1 día' }).click()
    await page.waitForTimeout(800)
    for (let i = 0; i < 3 && !(await page.getByTestId('guardia-celda-on').count()); i++) {
      await page.getByLabel('Anterior').click()
      await page.waitForTimeout(600)
    }
    await page.screenshot({ path: `${OUT}/celular-1dia.png`, fullPage: true })
    const celda = page.getByTestId('guardia-celda-on').first()
    if (await celda.count()) {
      await celda.click()
      await page.getByTestId('guardia-panel').waitFor()
      await page.waitForTimeout(500)
      ok(await page.getByTestId('guardia-en-linea').count() > 0, 'celular: la hoja muestra quién estuvo en línea')
      await page.screenshot({ path: `${OUT}/celular-hoja.png` })
    } else ok(false, 'celular: no encontré una franja verde para abrir la hoja')
  }
  await page.context().close()
}

await browser.close()
console.log(errores.length ? `\n${errores.length} problema(s):\n- ${errores.join('\n- ')}` : '\nTodo bien')
process.exit(errores.length ? 1 : 0)
