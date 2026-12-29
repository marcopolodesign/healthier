// Control de Kontext (Marco Polo) en la web: `npm run test:kontext`.
//
//  - El cargador de index.html NO hace nada sin VITE_KONTEXT ('medicion' | 'activo'), y con la variable pone bc.js
//    SÓLO en las landings con pauta (`/`, `/landing/profesionales`, `/landing/pediatria` y `/landing/consulta-online`), con data-modo="medicion" o data-version="1".
//  - window.__kontext existe en todas las rutas (el lead se avisa desde el onboarding) y apunta al mismo host que bc.js.
//  - src/lib/kontext.js manda SÓLO sitio, vid y el id de la cuenta (nunca nombre, email, teléfono ni datos clínicos), y
//    sin la cookie de Kontext no manda nada.
//  - El aviso está en el fin del onboarding del paciente y del legajo del profesional, y la marca data-kx="registro-ok".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const raiz = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const html = fs.readFileSync(path.join(raiz, 'index.html'), 'utf8')
const cargador = html.match(/<script>\s*(\(function \(\) \{\s*var modo = '%VITE_KONTEXT%'[\s\S]*?\}\)\(\);)\s*<\/script>/)?.[1]

function correr({ modo, src = '%VITE_KONTEXT_SRC%', ruta }) {
  assert.ok(cargador, 'no encontré el cargador de Kontext en index.html')
  const puestos = []
  const el = () => { const a = {}; return { attrs: a, src: '', setAttribute: (k, v) => { a[k] = v } } }
  const ctx = {
    window: {}, location: { pathname: ruta },
    document: { createElement: el, head: { appendChild: (s) => puestos.push(s) } },
  }
  vm.runInNewContext(cargador.replace("'%VITE_KONTEXT%'", JSON.stringify(modo)).replace("'%VITE_KONTEXT_SRC%'", JSON.stringify(src)), ctx)
  return { puestos, kontext: ctx.window.__kontext }
}

test('sin VITE_KONTEXT no carga nada (el %…% sin reemplazar tampoco)', () => {
  for (const modo of ['%VITE_KONTEXT%', '', 'otro']) {
    const r = correr({ modo, ruta: '/' })
    assert.equal(r.puestos.length, 0)
    assert.equal(r.kontext, undefined)
  }
})

test('con la variable: bc.js sólo en las landings con pauta, con el modo correcto', () => {
  for (const ruta of ['/', '/landing/profesionales', '/landing/profesionales/', '/landing/pediatria', '/landing/pediatria/', '/landing/consulta-online', '/landing/consulta-online/']) {
    const m = correr({ modo: 'medicion', ruta })
    assert.equal(m.puestos.length, 1, ruta)
    assert.equal(m.puestos[0].src, 'https://kontext-campaigns.vercel.app/bc.js')
    assert.deepEqual({ ...m.puestos[0].attrs }, { 'data-sitio': 'healthier-web', 'data-pagina': ruta.replace(/\/+$/, '') || '/', 'data-modo': 'medicion' })
    const a = correr({ modo: 'activo', ruta })
    assert.equal(a.puestos[0].attrs['data-version'], '1')
    assert.equal(a.puestos[0].attrs['data-modo'], undefined)
  }
  for (const ruta of ['/registro', '/paciente/onboarding', '/landing/clinica', '/landing/medico-online', '/login']) {
    const r = correr({ modo: 'medicion', ruta })
    assert.equal(r.puestos.length, 0, ruta)
    assert.deepEqual({ ...r.kontext }, { api: 'https://kontext-campaigns.vercel.app/api/a', sitio: 'healthier-web' })   // el aviso de lead anda en todas
  }
})

test('VITE_KONTEXT_SRC sólo acepta una URL de bc.js (si no, la de producción)', () => {
  assert.equal(correr({ modo: 'medicion', ruta: '/', src: 'http://localhost:3600/bc.js' }).puestos[0].src, 'http://localhost:3600/bc.js')
  assert.equal(correr({ modo: 'medicion', ruta: '/', src: 'javascript:alert(1)' }).puestos[0].src, 'https://kontext-campaigns.vercel.app/bc.js')
})

test('el aviso de lead manda sólo sitio, vid e id; sin cookie no manda nada', async () => {
  const { avisarLeadKontext } = await import(path.join(raiz, 'src/lib/kontext.js'))
  const enviados = []
  globalThis.window = { __kontext: { api: 'https://k.example/api/a', sitio: 'healthier-web' } }
  globalThis.document = { cookie: 'otra=1' }
  Object.defineProperty(globalThis, 'navigator', { value: { sendBeacon: (u, b) => { enviados.push([u, b]); return true } }, configurable: true })
  assert.equal(avisarLeadKontext('1a2b3c4d-1111-4c2b-8e1f-0a1b2c3d4e5f'), false)
  globalThis.document = { cookie: 'a=1; _bcv=abc.123.firma' }
  assert.equal(avisarLeadKontext('1a2b3c4d-1111-4c2b-8e1f-0a1b2c3d4e5f'), true)
  assert.equal(enviados.length, 1)
  assert.equal(enviados[0][0], 'https://k.example/api/a/lead')
  const body = JSON.parse(await enviados[0][1].text())
  assert.deepEqual(Object.keys(body).sort(), ['prospecto', 'sitio', 'vid'])
  assert.deepEqual(body, { sitio: 'healthier-web', vid: 'abc.123.firma', prospecto: '1a2b3c4d-1111-4c2b-8e1f-0a1b2c3d4e5f' })
  globalThis.window = {}
  assert.equal(avisarLeadKontext('x'), false)   // Kontext apagado
})

test('el aviso y la marca están donde termina el alta (paciente y profesional)', () => {
  for (const f of ['src/pages/patient/Onboarding.jsx', 'src/pages/professional/Onboarding.jsx']) {
    const s = fs.readFileSync(path.join(raiz, f), 'utf8')
    assert.match(s, /track\('sign_up_complete'[^\n]*\)\n\s*avisarLeadKontext\(/, f)
    assert.match(s, /data-kx="registro-ok"/, f)
  }
})
