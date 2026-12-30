// Prueba en pantalla (Playwright) de las dos páginas de la prueba de Kontext:
//   BASE=http://localhost:4173 node scripts/verificar-landings-kontext-front.mjs [carpeta-de-capturas]
//   BASE=https://staging.healthier.com.ar PROD=https://www.healthier.com.ar node scripts/verificar-landings-kontext-front.mjs
// Corre en 390, 768, 1024, 1440 y 1920 con los dominios de medición bloqueados (Kontext, Meta, Google, Customer.io, Sentry): no ensucia datos.
// No crea cuentas: sólo navega y hace clic hasta /registro y /registro-profesional.
// Comprueba: sin desborde horizontal, sin errores de consola, un solo h1, hero con prioridad, preguntas con teclado,
// clic en cada botón con ?utm_source=prueba (los utm quedan guardados), contraste del texto sobre foto, y que
// la home y /landing/profesionales sin parámetro sean iguales a las de producción (PROD).
import { chromium } from 'playwright'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

const BASE = (process.env.BASE || 'http://localhost:4173').replace(/\/$/, '')
const PROD = process.env.PROD ? process.env.PROD.replace(/\/$/, '') : null
const OUT = process.argv[2] || 'capturas-landings-kontext'
fs.mkdirSync(OUT, { recursive: true })
const ANCHOS = [390, 768, 1024, 1440, 1920]
const BLOQUEADOS = /kontext|facebook|fbcdn|google|gstatic|doubleclick|customer\.io|sentry|vercel-insights|vercel-scripts|va\.vercel/i
const fallas = []
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) fallas.push(msg) }

const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) }
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }

async function contexto(browser, ancho) {
  const ctx = await browser.newContext({ viewport: { width: ancho, height: ancho < 600 ? 844 : 900 }, deviceScaleFactor: 1 })
  await ctx.route((u) => BLOQUEADOS.test(u.hostname), (r) => r.abort())
  return ctx
}

async function abrir(ctx, url, errores) {
  const page = await ctx.newPage()
  // Se ignoran los pedidos que este mismo script bloquea (medición) y el script de Vercel que sólo existe en su hosting.
  page.on('console', (m) => { const u = m.location().url || ''; if (m.type() === 'error' && !BLOQUEADOS.test(u) && !/_vercel\/(insights|speed-insights)/.test(u)) errores.push(`${m.text()} (${u})`) })
  page.on('pageerror', (e) => errores.push(String(e)))
  await page.goto(url, { waitUntil: 'load' })
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(1200)   // AnimatedHeadline
  return page
}

// Peor caso de contraste de un texto sobre foto: se esconde el texto, se mira la luz del fondo en su caja (percentil 5 más claro/oscuro según el color del texto).
async function contraste(page, selector, nombre) {
  const el = page.locator(selector).first()
  // La caja es la del TEXTO (Range), no la del bloque: un h1 ocupa todo el ancho aunque el texto termine antes.
  const info = await el.evaluate((e) => {
    const c = getComputedStyle(e).color.match(/[\d.]+/g).map(Number)
    const rg = document.createRange(); rg.selectNodeContents(e)
    const rs = [...rg.getClientRects()].filter((q) => q.width > 1)
    const x0 = Math.min(...rs.map((q) => q.left)), y0 = Math.min(...rs.map((q) => q.top)), x1 = Math.max(...rs.map((q) => q.right)), y1 = Math.max(...rs.map((q) => q.bottom))
    return { c, r: { x: Math.max(0, x0), y: Math.max(0, y0 + scrollY), width: x1 - x0, height: y1 - y0 } }
  })
  const h = await page.addStyleTag({ content: `${selector}, ${selector} * { color: transparent !important; text-shadow: none !important }` })
  const buf = await page.screenshot({ fullPage: true, clip: info.r })
  await h.evaluate((n) => n.remove())
  const raw = execFileSync('magick', ['png:-', '-depth', '8', 'rgb:-'], { input: buf, maxBuffer: 1 << 28 })
  const claro = lum(info.c.slice(0, 3)) > 0.5
  const ls = []
  for (let i = 0; i < raw.length; i += 3) ls.push([raw[i], raw[i + 1], raw[i + 2]])
  ls.sort((a, b) => lum(a) - lum(b))
  const peor = claro ? ls[Math.floor(ls.length * 0.95)] : ls[Math.floor(ls.length * 0.05)]   // texto claro: el fondo más claro es el peor
  const rr = ratio(info.c.slice(0, 3), peor)
  const grande = parseFloat(await el.evaluate((e) => getComputedStyle(e).fontSize)) >= 24
  ok(rr >= (grande ? 3 : 4.5), `contraste ${nombre}: ${rr.toFixed(2)}:1 (fondo más desfavorable)`)
}

// El botón del hero entra en la primera pantalla y, en escritorio, la foto llega al borde derecho de su contenedor y no deja franja.
async function heroCompleto(page, href, nombre) {
  const r = await page.evaluate((h) => {
    const b = document.querySelector(`header a[href="${h}"]`).getBoundingClientRect()
    const img = document.querySelector('header img[fetchpriority="high"]')
    const i = img.getBoundingClientRect(), c = img.parentElement.getBoundingClientRect()
    return { boton: b.bottom, alto: innerHeight, der: i.right - c.right, izq: i.left - c.left, header: img.parentElement.tagName === 'HEADER' }
  }, href)
  ok(r.boton <= r.alto, `${nombre}: el botón del hero entra en la primera pantalla (${Math.round(r.boton)} de ${r.alto})`)
  if (page.viewportSize().width >= 900) ok(r.der >= -1 && (r.header || r.izq <= 1), `${nombre}: la foto del hero cubre su espacio sin franja`)
}

const browser = await chromium.launch()

for (const ancho of ANCHOS) {
  const ctx = await contexto(browser, ancho)
  const tag = `${ancho}`
  console.log(`\n── ${ancho}px ──`)

  // ── Pacientes
  {
    const errores = []
    const page = await abrir(ctx, `${BASE}/landing/consulta-online`, errores)
    await page.screenshot({ path: path.join(OUT, `pacientes-${tag}-pantalla.png`) })
    await page.screenshot({ path: path.join(OUT, `pacientes-${tag}-pagina.png`), fullPage: true })
    await heroCompleto(page, '/registro', `pacientes ${tag}`)
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `pacientes ${tag}: sin desborde horizontal`)
    ok(await page.locator('h1').count() === 1, `pacientes ${tag}: un solo h1`)
    ok(await page.evaluate(() => [...document.images].every((i) => i.hasAttribute('alt'))), `pacientes ${tag}: todas las imágenes con alt`)
    ok(await page.locator('img[fetchpriority="high"]').count() === 1, `pacientes ${tag}: imagen del hero con prioridad`)
    ok(await page.evaluate(() => [...document.images].filter((i) => !i.closest('header')).every((i) => i.loading === 'lazy')), `pacientes ${tag}: las demás fotos cargan diferidas`)
    ok(await page.locator('head meta[name="robots"][content="noindex"]').count() === 1 || BASE.includes('localhost'), `pacientes ${tag}: noindex en el HTML`)
    const hrefs = await page.locator('a[href="/registro"]').count()
    ok(hrefs === 2, `pacientes ${tag}: dos links con href="/registro" exacto (hay ${hrefs})`)
    // preguntas: teclado
    const sum = page.locator('summary').nth(1)
    await sum.focus(); await page.keyboard.press('Enter')
    ok(await page.locator('details').nth(1).evaluate((d) => d.open), `pacientes ${tag}: la pregunta se abre con Enter`)
    await page.keyboard.press('Space')
    ok(!(await page.locator('details').nth(1).evaluate((d) => d.open)), `pacientes ${tag}: y se cierra con Espacio`)
    await contraste(page, 'header h1', `pacientes ${tag} título`)
    await contraste(page, 'header p', `pacientes ${tag} bajada`)
    await contraste(page, 'header a[href="/login"]', `pacientes ${tag} «Iniciar sesión»`)
    await page.close()
    ok(errores.length === 0, `pacientes ${tag}: sin errores de consola${errores.length ? ' → ' + errores.join(' | ') : ''}`)

    // clic en cada botón con utm
    for (const [i, nombre] of [[0, 'primer botón (hero)'], [1, 'botón final']]) {
      const e2 = []
      const p = await abrir(ctx, `${BASE}/landing/consulta-online?utm_source=prueba&utm_medium=cpc&utm_campaign=verif`, e2)
      await p.locator('a[href="/registro"]').nth(i).scrollIntoViewIfNeeded()
      await p.locator('a[href="/registro"]').nth(i).click()
      await p.waitForURL(/\/registro/)
      const utm = await p.evaluate(() => JSON.parse(localStorage.getItem('healthier_utms') || '{}'))
      ok(new URL(p.url()).pathname === '/registro' && utm.utm_source === 'prueba' && utm.utm_campaign === 'verif', `pacientes ${tag}: ${nombre} → /registro con los utm guardados (${JSON.stringify(utm).slice(0, 80)})`)
      await p.close()
    }
  }

  // ── Profesionales kv=c
  for (const kv of ['c']) {
    const errores = []
    const page = await abrir(ctx, `${BASE}/landing/profesionales?kv=${kv}`, errores)
    await page.screenshot({ path: path.join(OUT, `profesionales-${kv}-${tag}-pantalla.png`) })
    await page.screenshot({ path: path.join(OUT, `profesionales-${kv}-${tag}-pagina.png`), fullPage: true })
    await heroCompleto(page, '/registro-profesional', `profesionales kv=c ${tag}`)
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `profesionales kv=${kv} ${tag}: sin desborde horizontal`)
    ok(await page.locator('h1').count() === 1, `profesionales kv=${kv} ${tag}: un solo h1`)
    ok(await page.locator('nav.fixed').count() === 0, `profesionales kv=${kv} ${tag}: sin la barra fija de la versión actual`)
    ok(await page.locator('a[href="/registro-profesional"]').count() === 1 + 1, `profesionales kv=${kv} ${tag}: links con href="/registro-profesional" exacto (hero + cierre)`)
    ok(await page.locator('header img[fetchpriority="high"]').count() === 1, `profesionales kv=${kv} ${tag}: foto del hero con prioridad`)
    ok(await page.getByText('Sumarme como profesional').count() === 1, `profesionales kv=${kv} ${tag}: botón «Sumarme como profesional»`)
    await contraste(page, 'header a[href^="/login"]', `profesionales ${tag} «Ya soy profesional»`)
    await page.close()
    ok(errores.length === 0, `profesionales kv=${kv} ${tag}: sin errores de consola${errores.length ? ' → ' + errores.join(' | ') : ''}`)
    const e2 = []
    const p = await abrir(ctx, `${BASE}/landing/profesionales?kv=c&utm_source=prueba&utm_campaign=verif`, e2)
    await p.locator('header a[href="/registro-profesional"]').click()
    await p.waitForURL(/\/registro-profesional/)
    const utm = await p.evaluate(() => JSON.parse(localStorage.getItem('healthier_utms') || '{}'))
    ok(new URL(p.url()).pathname === '/registro-profesional' && utm.utm_source === 'prueba', `profesionales kv=c ${tag}: botón → /registro-profesional con los utm guardados`)
    await p.close()
  }

  // ── kv=b y sin parámetro: la de hoy
  {
    const errores = []
    const b = await abrir(ctx, `${BASE}/landing/profesionales?kv=b`, errores)
    ok(await b.locator('h1').innerText().then((t) => /Sumá tu consulta a Healthier/.test(t.replace(/\n/g, ' '))), `profesionales kv=b ${tag}: sigue el título alternativo`)
    await b.close()
    const base = await abrir(ctx, `${BASE}/landing/profesionales`, errores)
    ok(await base.locator('nav.fixed').count() === 1 && /Trabajá de donde quieras/.test((await base.locator('h1').innerText()).replace(/\n/g, ' ')), `profesionales sin parámetro ${tag}: es la de hoy`)
    await base.screenshot({ path: path.join(OUT, `profesionales-hoy-${tag}-pantalla.png`) })
    await base.close()
  }

  // ── Comparación con producción (home y profesionales sin parámetro)
  if (PROD) {
    for (const ruta of ['/', '/landing/profesionales']) {
      const [a, b] = [`${BASE}${ruta}`, `${PROD}${ruta}`]
      const pa = await abrir(ctx, a, []); const pb = await abrir(ctx, b, [])
      const sa = path.join(OUT, `cmp-${ruta === '/' ? 'home' : 'pro'}-${tag}-esta.png`); const sb = path.join(OUT, `cmp-${ruta === '/' ? 'home' : 'pro'}-${tag}-prod.png`)
      await pa.screenshot({ path: sa, fullPage: true }); await pb.screenshot({ path: sb, fullPage: true })
      const r = spawnSync('magick', ['compare', '-metric', 'AE', '-fuzz', '3%', sa, sb, 'null:'], { encoding: 'utf8' })
      const px = parseInt((r.stderr || '').trim(), 10)
      ok(px === 0, `${ruta} ${tag}: igual a producción (${Number.isNaN(px) ? r.stderr.trim() : px + ' px distintos'}, página entera)`)
      await pa.close(); await pb.close()
    }
  }
  await ctx.close()
}
await browser.close()
console.log(fallas.length ? `\n✗ ${fallas.length} fallas` : '\n✓ todo en verde')
process.exit(fallas.length ? 1 : 0)
