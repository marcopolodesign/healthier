// Control de indexación en Google (Search Console, alerta del 2026-12-06:
// "Página alternativa con etiqueta canónica adecuada").
//
// Cada landing con pauta tiene que salir con su propio canonical, estar en el
// rewrite de vercel.json y en el sitemap; las pantallas de la app llevan noindex.
//   npm run test:indexacion
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { LANDINGS, htmlDeLanding } from './heads-landings.mjs'

const raiz = new URL('../', import.meta.url)
const leer = (archivo) => fs.readFileSync(new URL(archivo, raiz), 'utf8')
const indexHtml = leer('index.html')
const vercel = JSON.parse(leer('vercel.json'))
const sitemap = leer('public/sitemap.xml')

test('cada landing sale con su canonical, título y og:url', () => {
  for (const [ruta, datos] of Object.entries(LANDINGS)) {
    const html = htmlDeLanding(indexHtml, ruta, datos)
    const url = `https://www.healthier.com.ar${ruta}`
    assert.ok(html.includes(`<link rel="canonical" href="${url}" />`), `${ruta}: canonical`)
    assert.ok(html.includes(`<meta property="og:url" content="${url}" />`), `${ruta}: og:url`)
    assert.ok(!html.includes('<link rel="canonical" href="https://www.healthier.com.ar/" />'), `${ruta}: sigue apuntando a la home`)
    assert.match(html, new RegExp(`<title>${datos.titulo}</title>`), `${ruta}: título`)
  }
})

test('si cambia el <head> de index.html, el build falla en vez de publicar mal', () => {
  const [ruta, datos] = Object.entries(LANDINGS)[0]
  assert.throws(() => htmlDeLanding('<html><head></head></html>', ruta, datos), /heads-por-landing/)
})

test('vercel.json reescribe cada landing a su HTML, antes del fallback de la SPA', () => {
  const reglas = vercel.rewrites
  const fallback = reglas.findIndex((r) => r.source === '/(.*)')
  const landing = reglas.findIndex((r) => r.source.startsWith('/landing/:pagina('))
  assert.ok(landing >= 0 && landing < fallback, 'el rewrite de landings va antes de /(.*)')
  const lista = reglas[landing].source.match(/\(([^)]+)\)/)[1].split('|')
  assert.deepEqual(lista.sort(), Object.keys(LANDINGS).map((r) => r.replace('/landing/', '')).sort())
})

test('el sitemap lista la home y las landings indexables; las de prueba (noindex) no', () => {
  for (const [ruta, datos] of [['/', {}], ...Object.entries(LANDINGS)]) {
    const listada = sitemap.includes(`<loc>https://www.healthier.com.ar${ruta}</loc>`)
    if (datos.noindex) assert.ok(!listada, `${ruta} es de prueba y no va en el sitemap`)
    else assert.ok(listada, `falta ${ruta} en el sitemap`)
  }
})

test('las landings de prueba salen con noindex en el HTML y en el header', () => {
  const deprueba = Object.entries(LANDINGS).filter(([, d]) => d.noindex)
  assert.ok(deprueba.length > 0)
  for (const [ruta, datos] of deprueba) {
    assert.ok(htmlDeLanding(indexHtml, ruta, datos).includes('<meta name="robots" content="noindex" />'), `${ruta}: meta robots`)
    const h = vercel.headers.find((x) => x.source === ruta)
    assert.deepEqual(h?.headers, [{ key: 'X-Robots-Tag', value: 'noindex' }], `${ruta}: X-Robots-Tag`)
  }
  for (const [ruta, datos] of Object.entries(LANDINGS).filter(([, d]) => !d.noindex)) {
    assert.ok(!htmlDeLanding(indexHtml, ruta, datos).includes('name="robots"'), `${ruta}: no debe llevar noindex`)
  }
})

test('login y registro llevan noindex', () => {
  const regla = vercel.headers.find((h) => h.source.startsWith('/:pantalla('))
  for (const p of ['login', 'registro', 'registro-profesional']) assert.ok(regla.source.includes(p), p)
  assert.deepEqual(regla.headers, [{ key: 'X-Robots-Tag', value: 'noindex' }])
})
