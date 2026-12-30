// Control de las dos páginas de la prueba de Kontext (maquetas aprobadas 2026-12-29): `npm run test:landings-kontext`.
//  - Pacientes: la ruta /landing/consulta-online existe, lleva bc.js, sale noindex y sus botones son <Link to="/registro"> (href exacto).
//  - Profesionales: /landing/profesionales sin parámetro es la de hoy; ?kv=b sigue siendo el título alternativo; ?kv=c es la primera pantalla nueva,
//    con el botón a /registro-profesional (href exacto) y sin la barra fija de la de hoy.
//  - Sin promesas de más: «en minutos» y «en el acto» sólo donde lo marca la maqueta, sin precios ni nombres de proveedores.
// Es de código fuente (no abre un navegador). La prueba en pantalla está en scripts/verificar-landings-kontext-front.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const raiz = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
// heads-landings.mjs (título/noindex por landing) existe en main; en staging todavía no: ahí sólo se controla lo demás.
const tieneHeads = fs.existsSync(path.join(raiz, 'scripts/heads-landings.mjs'))
const LANDINGS = tieneHeads ? (await import('./heads-landings.mjs')).LANDINGS : null
const leer = (f) => fs.readFileSync(path.join(raiz, f), 'utf8')
const app = leer('src/App.jsx')
const sinComentarios = (t) => t.replace(/^\s*\/\/.*$/gm, '')
const pacientes = sinComentarios(leer('src/pages/landing/ConsultaOnline.jsx'))
const pro = leer('src/pages/landing/Profesionales.jsx')
const heroC = sinComentarios(leer('src/components/landing/ProfesionalesHeroC.jsx'))
const index = leer('index.html')

test('la ruta de pacientes existe, está medida por Kontext y sale noindex', () => {
  assert.match(app, /<Route path="\/landing\/consulta-online"\s+element=\{<LandingConsultaOnline \/>\}/)
  assert.match(index, /var rutas = \[[^\]]*'\/landing\/consulta-online'/)
  if (LANDINGS) assert.equal(LANDINGS['/landing/consulta-online']?.noindex, true)
  if (fs.existsSync(path.join(raiz, 'public/sitemap.xml'))) assert.ok(!leer('public/sitemap.xml').includes('consulta-online'))
})

test('pacientes: todos los botones de alta son links a /registro (el selector del embudo) y sin utm en el href', () => {
  const links = [...pacientes.matchAll(/<Link to="([^"]+)"/g)].map((m) => m[1])
  assert.equal(links.filter((l) => l === '/registro').length, 2, 'dos botones «Probá Healthier»')
  for (const l of links) assert.ok(!l.includes('utm_'), l)
  assert.match(pacientes, /captureUtms\(\)/)
})

test('home: ?kv=c muestra la página nueva de pacientes entera; sin parámetro o con otro valor, la de siempre', () => {
  const home = leer('src/pages/Landing.jsx')
  assert.match(home, /if \(kv === 'c'\) return <LandingConsultaOnline \/>/)
  assert.match(home, /const versionB = kv === 'b'/)
  assert.match(home, /versionKontext\(pathname, search\)/)
  assert.match(pro, /versionKontext\(pathname, search\)/)
})

test('la versión se mantiene al volver sin el parámetro (registro → logo → home), por ruta', async () => {
  const { versionKontext } = await import('../src/lib/kontextVersion.js')
  assert.equal(versionKontext('/', ''), null)
  assert.equal(versionKontext('/', '?utm_source=ig&kv=c'), 'c')
  assert.equal(versionKontext('/', ''), 'c')
  assert.equal(versionKontext('/landing/profesionales', ''), null)
  assert.equal(versionKontext('/landing/profesionales/', '?kv=c'), 'c')
  assert.equal(versionKontext('/landing/profesionales', ''), 'c')
  assert.equal(versionKontext('/', '?kv=b'), 'b')
})

test('profesionales: sin parámetro se ve la de hoy; kv=b y kv=c son versiones, cada una con su valor', () => {
  assert.match(pro, /const versionB = kv === 'b'/)
  assert.match(pro, /const versionC = kv === 'c'/)
  assert.match(pro, /\{versionC && <ProfesionalesHeroC \/>\}/)
  assert.match(pro, /\{!versionC && <nav/)
  assert.match(pro, /\{!versionC && <section className="relative overflow-hidden bg-\[#26331F\]/)
  assert.match(pro, /versionB \? 'Sumá tu consulta a Healthier' : 'Trabajá de donde quieras, cuando quieras'/)
})

test('profesionales kv=c: botón «Sumarme como profesional» a /registro-profesional, un solo h1', () => {
  assert.match(heroC, /<Link to="\/registro-profesional"[^>]*>\s*Sumarme como profesional/)
  assert.equal((heroC.match(/<h1\b/g) || []).length, 1)
  assert.equal((pacientes.match(/<h1\b/g) || []).length, 1)
  assert.ok(!/Sumá tu práctica|Sumarme como médico/.test(heroC))
})

test('promesas de tiempo sólo donde las marca la maqueta; sin precios ni proveedores', () => {
  assert.match(pacientes, /Un profesional verificado en minutos y la receta en el acto\./)
  assert.match(pacientes, /estés donde estés, en minutos\./)
  assert.match(pacientes, /si el médico la indica|Si el médico la indica, la receta electrónica queda en tu app en el acto\./i)
  for (const [n, s] of [['pacientes', pacientes], ['hero c', heroC]]) {
    assert.ok(!/\$\s?\d|ARS|pesos|innovamed|rcta/i.test(s), `${n}: precio o proveedor`)
    assert.ok(!/style=\{\{/.test(s), `${n}: sin estilos inline`)
  }
  assert.ok(!/en minutos|en el acto/i.test(heroC), 'profesionales: sin promesas de tiempo')
})

test('las fotos provisorias están y se llaman «provisoria»', () => {
  const usadas = [...(pacientes + heroC).matchAll(/kontext-provisoria-[a-z-]+/g)].map((m) => m[0])
  assert.ok(usadas.length > 0)
  for (const f of fs.readdirSync(path.join(raiz, 'public/images/landing')).filter((x) => x.startsWith('kontext-provisoria-'))) assert.ok(f.endsWith('.webp'), f)
  for (const [nombre, anchos] of [['hero-paciente', [640, 1080]], ['videollamada', [480, 900]], ['receta', [540, 1080]], ['boveda', [480, 916]], ['paciente-inset', [240, 400]], ['hero-profesional', [640, 1080]]]) {
    for (const w of anchos) assert.ok(fs.existsSync(path.join(raiz, `public/images/landing/kontext-provisoria-${nombre}-${w}.webp`)), `${nombre}-${w}`)
  }
})
