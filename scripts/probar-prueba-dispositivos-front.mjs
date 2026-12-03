#!/usr/bin/env node
/**
 * Recorrido de front (Playwright, STAGING) de la prueba de cámara/micrófono y
 * de la consulta "a revisar" (migración 259).
 *
 *   BASE=http://localhost:5191 node scripts/probar-prueba-dispositivos-front.mjs
 *   BASE=https://staging.healthier.com.ar node scripts/probar-prueba-dispositivos-front.mjs
 *
 * 1. Profesional en la compu con cámara y micrófono (dispositivos falsos de
 *    Chromium) → "Te vemos y te escuchamos" → Entrar → queda `device_check`.
 * 2. Profesional en una compu SIN cámara ni micrófono → aviso + QR → Entrar igual.
 * 3. Paciente en el celular con el permiso negado → "bloqueados" + cómo habilitar.
 * 4. Consulta con 0 s juntos que el cron pasa a revisar → el paciente la ve en
 *    Turnos, toca "¿Tuviste un problema?" → "Sí, reprogramar" → elige día y
 *    hora → turno confirmado. El super admin ve el motivo y la respuesta.
 * Capturas en OUT (por defecto el scratchpad de la sesión). Borra lo que crea.
 */
import { chromium } from 'playwright'
import { createClient } from '@supabase/supabase-js'
import { readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const env = Object.fromEntries(readFileSync(join(homedir(), 'Local', '.env'), 'utf8').split('\n')
  .filter(l => l.includes('=') && !l.trimStart().startsWith('#'))
  .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')] }))
const URL = env.HEALTHIER_STAGING_SUPABASE_URL
const ANON = env.HEALTHIER_STAGING_SUPABASE_ANON_KEY
const SERVICE = env.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY
const REF = new globalThis.URL(URL).hostname.split('.')[0]
const BASE = process.env.BASE ?? 'http://localhost:5191'
const OUT = process.env.OUT ?? '/tmp/prueba-dispositivos'
mkdirSync(OUT, { recursive: true })
const admin = createClient(URL, SERVICE, { auth: { persistSession: false } })

let fallos = 0
const ok = m => console.log(`  ✅ ${m}`)
const mal = m => { fallos++; console.log(`  ❌ ${m}`) }

async function sesion(email) {
  const { data } = await admin.auth.admin.generateLink({ type: 'magiclink', email })
  const c = createClient(URL, ANON, { auth: { persistSession: false } })
  const { data: s, error } = await c.auth.verifyOtp({ token_hash: data.properties.hashed_token, type: 'magiclink' })
  if (error) throw error
  return s.session
}

async function contexto(browser, email, opts = {}, modo = 'ok') {
  const s = await sesion(email)
  const ctx = await browser.newContext(opts)
  ctx.on('page', pg => { ultima = pg; pg.on('pageerror', e => console.log('  ·  error de la página:', e.message.slice(0, 200))) })
  await ctx.addInitScript(([k, v]) => { try { localStorage.setItem(k, v) } catch {} },
    [`sb-${REF}-auth-token`, JSON.stringify(s)])
  await ctx.addInitScript(simularDispositivos(modo), [modo])
  return { ctx, s }
}


/**
 * Dispositivos simulados en la página. El Chromium de Playwright en esta Mac
 * lista los dispositivos falsos (`--use-fake-device-for-media-stream`) pero su
 * getUserMedia nunca resuelve, así que se reemplaza getUserMedia antes de que
 * cargue la app: 'ok' = cámara (un canvas) + micrófono (un oscilador, mueve la
 * barra); 'sin' = NotFoundError; 'negado' = NotAllowedError. Es lo que el
 * navegador le devuelve a la app en cada caso real.
 */
const simularDispositivos = (modo) => ([modo]) => {
  if (!navigator.mediaDevices) return
  const err = (name) => Object.assign(new Error(name), { name })
  navigator.mediaDevices.getUserMedia = async (c) => {
    if (modo === 'sin') throw err('NotFoundError')
    if (modo === 'negado') throw err('NotAllowedError')
    const pistas = []
    if (c.video) {
      const cv = Object.assign(document.createElement('canvas'), { width: 640, height: 480 })
      const g = cv.getContext('2d'); let t = 0
      setInterval(() => { g.fillStyle = '#7CB38B'; g.fillRect(0, 0, 640, 480); g.fillStyle = '#2D2A26'; g.beginPath(); g.arc(320 + 80 * Math.sin(t += 0.1), 240, 70, 0, 7); g.fill() }, 50)
      pistas.push(...cv.captureStream(20).getVideoTracks())
    }
    if (c.audio) {
      const ac = new AudioContext(); const o = ac.createOscillator(); const gan = ac.createGain()
      gan.gain.value = 0.25; o.connect(gan); const dst = ac.createMediaStreamDestination(); gan.connect(dst); o.start()
      pistas.push(...dst.stream.getAudioTracks())
    }
    return new MediaStream(pistas)
  }
}

const creadas = []
let ultima = null
async function crearConsulta(pac, pro, extra = {}) {
  const { data, error } = await admin.from('consultations').insert({
    patient_id: pac, professional_id: pro, status: 'confirmed', modality: 'video',
    scheduled_at: new Date(Date.now() - 5 * 60_000).toISOString(), payment_status: 'exempt',
    mail_reserva_enviado_at: new Date().toISOString(),
    preconsulta_data: { main_complaint: 'Prueba de cámara (control 259)' },
    ...extra,
  }).select('id').single()
  if (error) throw new Error(error.message)
  creadas.push(data.id)
  return data.id
}

const conDispositivos = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
const sinDispositivos = await chromium.launch()
const permisoNegado = await chromium.launch()

try {
  // Por la sesión y no por email: en staging hay un familiar con el mismo mail.
  const pac = (await sesion('paciente@healthier.app')).user.id
  const pro = (await sesion('profesional@healthier.app')).user.id

  console.log('\n── 1 · Profesional con cámara y micrófono (compu)')
  const c1 = await crearConsulta(pac, pro)
  {
    const { ctx } = await contexto(conDispositivos, 'profesional@healthier.app', { viewport: { width: 1280, height: 800 }, permissions: ['camera', 'microphone'] })
    const p = await ctx.newPage()
    await p.goto(`${BASE}/profesional/videollamada/${c1}`)
    await p.getByText('Te vemos y te escuchamos.').waitFor({ timeout: 20000 })
    await p.waitForTimeout(1500)
    await p.screenshot({ path: `${OUT}/1-pro-ok.png` })
    ok('ve "Te vemos y te escuchamos."')
    await p.getByRole('button', { name: 'Entrar a la consulta' }).click()
    await p.waitForTimeout(2500)
    const { data: ev } = await admin.from('consultation_events').select('detail').eq('consultation_id', c1).eq('event', 'device_check')
    ev?.[0]?.detail?.camara === 'ok' && ev[0].detail.sonido === 'capta' ? ok(`device_check: ${JSON.stringify(ev[0].detail)}`) : mal(`sin device_check ok: ${JSON.stringify(ev)}`)
    await ctx.close()
  }

  console.log('\n── 2 · Profesional en una compu sin cámara ni micrófono')
  const c2 = await crearConsulta(pac, pro)
  {
    const { ctx } = await contexto(sinDispositivos, 'profesional@healthier.app', { viewport: { width: 1280, height: 800 } }, 'sin')
    const p = await ctx.newPage()
    await p.goto(`${BASE}/profesional/videollamada/${c2}`)
    await p.getByText(/No encontramos cámara ni micrófono/).waitFor({ timeout: 20000 })
    await p.getByAltText('Código para entrar desde el celular').waitFor({ timeout: 10000 })
    await p.screenshot({ path: `${OUT}/2-pro-sin-camara.png` })
    ok('aviso + QR al link de la consulta')
    await p.getByRole('button', { name: 'Entrar igual' }).click()
    await p.waitForTimeout(2500)
    const { data: ev } = await admin.from('consultation_events').select('detail').eq('consultation_id', c2).eq('event', 'device_check')
    ev?.[0]?.detail?.camara === 'no_encontrada' ? ok(`device_check: ${JSON.stringify(ev[0].detail)}`) : mal(`device_check: ${JSON.stringify(ev)}`)
    await ctx.close()
  }

  console.log('\n── 3 · Paciente en el celular con el permiso negado')
  const c3 = await crearConsulta(pac, pro, { patient_admitted_at: new Date().toISOString() })
  {
    const { ctx } = await contexto(permisoNegado, 'paciente@healthier.app', {
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
    }, 'negado')
    const p = await ctx.newPage()
    await p.goto(`${BASE}/paciente/videollamada/${c3}`)
    await p.getByText(/bloquead/).waitFor({ timeout: 20000 })
    await p.screenshot({ path: `${OUT}/3-paciente-permiso-negado.png` })
    ok(`ve "${(await p.locator('h1').first().textContent())?.trim()}"`)
    await p.getByRole('button', { name: 'Entrar igual' }).click()
    await p.waitForTimeout(2500)
    const { data: ev } = await admin.from('consultation_events').select('detail, actor_role').eq('consultation_id', c3).eq('event', 'device_check')
    ev?.[0]?.detail?.camara === 'bloqueada' ? ok(`device_check: ${JSON.stringify(ev[0].detail)}`) : mal(`device_check: ${JSON.stringify(ev)}`)
    await ctx.close()
  }

  console.log('\n── 4 · Consulta a revisar → el paciente reprograma')
  const c4 = await crearConsulta(pac, pro, { daily_room_name: 'sala-de-prueba-259' })
  await admin.from('consultation_events').insert([
    { consultation_id: c4, actor_role: 'professional', event: 'call_joined', created_at: new Date(Date.now() - 20 * 60_000).toISOString() },
    { consultation_id: c4, actor_role: 'professional', event: 'call_left', detail: { intencional: true }, created_at: new Date(Date.now() - 16 * 60_000).toISOString() },
  ])
  await admin.from('consultations').update({ status: 'in_progress' }).eq('id', c4)
  await admin.from('consultations').update({ status: 'closing', closing_started_at: new Date(Date.now() - 15 * 60_000).toISOString() }).eq('id', c4)
  await admin.rpc('cerrar_consultas_colgadas')
  const { data: st } = await admin.from('consultations').select('status').eq('id', c4).single()
  st.status === 'under_review' ? ok('el cron la dejó a revisar') : mal(`quedó ${st.status}`)
  {
    const { ctx } = await contexto(conDispositivos, 'paciente@healthier.app', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ['camera', 'microphone'] })
    const p = await ctx.newPage()
    await p.goto(`${BASE}/paciente/dashboard`)
    await p.waitForTimeout(3000)
    await p.goto(`${BASE}/paciente/consultas`)
    const boton = p.getByRole('button', { name: '¿Tuviste un problema?' }).first()
    await boton.waitFor({ timeout: 20000 })
    await p.screenshot({ path: `${OUT}/4a-turnos-a-revisar.png` })
    ok('en Turnos aparece "¿Tuviste un problema?"')
    await boton.click()
    await p.getByText('¿Tuviste un problema?').first().waitFor({ timeout: 15000 })
    await p.screenshot({ path: `${OUT}/4b-pregunta.png` })
    await p.getByRole('button', { name: 'Sí, reprogramar' }).click()
    await p.getByText('Elegí otro horario').waitFor({ timeout: 15000 })
    // Un día con agenda (el primero que no sea hoy) y el primer horario.
    const dias = p.locator('div.flex.gap-2.overflow-x-auto button')
    await dias.nth(1).click()
    await p.locator('div.grid.grid-cols-4 button').first().click()
    await p.screenshot({ path: `${OUT}/4c-elegir-horario.png` })
    await p.getByRole('button', { name: 'Confirmar horario' }).click()
    await p.waitForURL(/turno-confirmado/, { timeout: 20000 })
    await p.waitForTimeout(2000)
    await p.screenshot({ path: `${OUT}/4d-turno-confirmado.png` })
    const { data: r } = await admin.from('consultations').select('status, scheduled_at, payment_status, revision_respuesta').eq('id', c4).single()
    r.status === 'confirmed' && r.revision_respuesta === 'reprogramar'
      ? ok(`reprogramada: ${r.scheduled_at} · pago ${r.payment_status}`) : mal(`quedó ${JSON.stringify(r)}`)
    await ctx.close()
  }

  console.log('\n── 5 · El super admin la ve')
  const c5 = await crearConsulta(pac, pro)
  await admin.from('consultations').update({ status: 'in_progress' }).eq('id', c5)
  await admin.from('consultations').update({ status: 'closing', closing_started_at: new Date(Date.now() - 15 * 60_000).toISOString() }).eq('id', c5)
  await admin.rpc('cerrar_consultas_colgadas')
  {
    const { ctx } = await contexto(conDispositivos, 'superadmin@healthier.app', { viewport: { width: 1440, height: 900 } })
    const p = await ctx.newPage()
    p.on('response', r => { if (r.url().includes('/rest/v1/consultations') && r.status() >= 400) r.text().then(t => console.log('  ·  error de la lista:', r.status(), t.slice(0, 200))) })
    await p.goto(`${BASE}/super-admin/consultas`)
    await p.locator('select').first().waitFor({ timeout: 20000 })
    await p.waitForTimeout(3000)
    console.log('  ·  antes:', (await p.getByText(/registros?$/).first().textContent())?.trim(), await p.locator('input[type=checkbox]').first().isChecked())
    await p.getByText('Incluir cuentas de prueba').click()
    // Espera a que termine la carga con las cuentas de prueba (puede tardar).
    await p.waitForTimeout(6000)
    console.log('  ·  lista:', (await p.getByText(/registros?$/).first().textContent())?.trim())
    await p.locator('select').first().selectOption('under_review')
    await p.waitForTimeout(1000)
    console.log('  ·  a revisar:', (await p.getByText(/registros?$/).first().textContent())?.trim())
    await p.waitForTimeout(1500)
    const fila = p.getByText('Esperando al paciente').first()
    await fila.waitFor({ timeout: 20000 })
    await p.screenshot({ path: `${OUT}/5a-super-admin-lista.png` })
    ok('lista filtrada por "A revisar" con el estado de la respuesta')
    await fila.click()
    await p.getByText('Tiempo juntos en la llamada').waitFor({ timeout: 15000 })
    await p.screenshot({ path: `${OUT}/5b-super-admin-detalle.png` })
    ok('detalle con el motivo y el tiempo juntos')
    await ctx.close()
  }
} catch (e) {
  mal(e.message.split('\n')[0])
  if (ultima) { console.log(`  ·  en ${ultima.url()}`); await ultima.screenshot({ path: `${OUT}/error.png` }).catch(() => {}) }
} finally {
  if (creadas.length) {
    await admin.from('consultation_events').delete().in('consultation_id', creadas)
    await admin.from('email_log').delete().in('consultation_id', creadas)
    await admin.from('consultations').delete().in('id', creadas)
  }
  await Promise.all([conDispositivos.close(), sinDispositivos.close(), permisoNegado.close()])
}
console.log(fallos ? `\n❌ ${fallos} fallo(s) · capturas en ${OUT}` : `\n✅ Todo en orden · capturas en ${OUT}`)
process.exit(fallos ? 1 : 0)
