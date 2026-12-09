#!/usr/bin/env node
/**
 * Control de "Preparar receta" (pedido de receta de farmacia → vademécum).
 *
 *   node scripts/verificar-preparar-receta.mjs            # con las fotos del vademécum guardadas
 *   node scripts/verificar-preparar-receta.mjs --vivo     # además contra rcta-catalog de STAGING
 *
 * Qué asegura (falla con exit 1 si vuelve a pasar):
 *  1. "Acemuk Dia/noche Comp Ef X16" elige ACEMUK DIA Y NOCHE comp.eferv.x 16
 *     (regNo 44683), no ACEMUK 600 mg x 20 ni ACEMUK GRIP. Caso real del pedido
 *     de prod 49ca12aa.
 *  2. La receta que sale de esa elección cubre el producto según el criterio de
 *     la base: exacto cuando el producto dice la concentración (Ibu Evanol 600,
 *     Amoxicilina 500), y por la droga (lo confirma la farmacia) cuando no la dice
 *     (Acemuk Día/Noche).
 *  3. Si no hay una respuesta única, no se preelige nada.
 *  4. El espejo de las funciones de la base da lo mismo que la base para casos
 *     conocidos (concentraciones y envase).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  elegirDelVademecum, busquedasPara, recetaCubreExacto, mismaDroga, textoDeReceta,
  concentraciones, unidadesEnvase, concentracionDelVademecum, cantidadEnEnvases,
} from '../src/lib/prepararReceta.js'

const aca = dirname(fileURLToPath(import.meta.url))
const foto = n => [n].flat().flatMap(x => JSON.parse(readFileSync(join(aca, 'fixtures/vademecum', `${x}.json`), 'utf8')))

let fallas = 0
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) fallas++ }

/** La receta que se emitiría con lo que prellena el botón. */
function recetaDe(m) {
  return textoDeReceta({
    medicationName: m.nombreProducto,
    nombreDroga: m.nombreDroga,
    presentacion: m.presentacion,
    presentation: m.presentacion,
    concentration: concentracionDelVademecum(m),
  })
}

const CASOS = [
  { nombre: 'Acemuk Dia/noche Comp Ef X16', droga: 'acemuk', foto: 'acemuk', regNo: '44683', exacto: false },
  { nombre: 'Acemuk 600 Mg Tab Efer X 20', droga: 'acemuk', foto: 'acemuk', regNo: '21647', exacto: true },
  { nombre: 'Acemuk 600 Mg Tab Efer X 10', droga: 'acemuk', foto: 'acemuk', regNo: '21646', exacto: true },
  { nombre: 'Ibu Evanol 600mg Cblx20', droga: 'ibuprofeno', foto: 'ibu_evanol', regNo: '63201', exacto: true },
  { nombre: 'Amoxicilina 500mg x 21', droga: 'amoxicilina', foto: 'amoxicilina', regNo: '35771', exacto: true },
  // Sin envase ni forma: hay ACEMUK 600 x 5/10/12/20/60/90 → no hay una sola.
  { nombre: 'Acemuk 600 Mg', droga: 'acemuk', foto: 'acemuk', regNo: null },
  // Otra droga en el producto: nada del vademécum de "acemuk" la tiene.
  { nombre: 'Acemuk Dia/noche Comp Ef X16', droga: 'ibuprofeno', foto: 'acemuk', regNo: null },
  // "Ibu" es el comienzo de "ibuprofeno" pero es una marca: con otras marcas de
  // ibuprofeno en la lista (ACTRON 600 x 20) tiene que seguir eligiendo IBU EVANOL…
  { nombre: 'Ibu Evanol 600mg Cblx20', droga: 'ibuprofeno', foto: ['ibuprofeno', 'ibu_evanol'], regNo: '63201', exacto: true },
  // …y si IBU EVANOL no está, no preelegir otra marca.
  { nombre: 'Ibu Evanol 600mg Cblx20', droga: 'ibuprofeno', foto: 'ibuprofeno', regNo: null },
  // La presentación del producto también cuenta (el servidor mira nombre +
  // presentación): sólo con "Amoxidal" hay 17 filas; con "500 mg x 16 comp" una.
  { nombre: 'Amoxidal', presentacion: '500 mg x 16 comp', droga: 'amoxidal', foto: 'amoxidal', regNo: '31344', exacto: true },
  { nombre: 'Amoxidal', droga: 'amoxidal', foto: 'amoxidal', regNo: null },
]

console.log('— Elección contra la foto del vademécum')
for (const c of CASOS) {
  const r = elegirDelVademecum({ nombre: c.nombre, presentacion: c.presentacion, droga: c.droga }, foto(c.foto))
  const got = r.elegido?.regNo ?? null
  ok(got === c.regNo, `${[c.nombre, c.presentacion].filter(Boolean).join(' · ')} [${c.droga}] → ${got ? `${r.elegido.nombreProducto} ${r.elegido.presentacion} (${got})` : 'sin elección segura'}${c.regNo ? '' : ' (esperado: no preelegir)'}`)
  if (r.elegido) {
    const texto = recetaDe(r.elegido)
    const exacto = recetaCubreExacto(texto, [c.nombre, c.presentacion].filter(Boolean).join(' '), c.droga)
    const droga = mismaDroga(texto, c.droga)
    ok(droga, `   la receta coincide en la droga (habilita "Receta lista")`)
    ok(exacto === c.exacto, `   ${c.exacto ? 'cubre exacto: se cobra sin pasar por la farmacia' : 'cubre por la droga: lo confirma la farmacia'} (calculado: ${exacto})`)
  }
}

console.log('— Fila del vademécum sin concentración')
{
  // El producto dice 600 mg y la fila no trae potencia: no es segura → no se preelige.
  const sinPotencia = foto('ibu_evanol').filter(m => m.regNo === '63201').map(m => ({ ...m, potencia: '', descripcionPotencia: '' }))
  const r = elegirDelVademecum({ nombre: 'Ibu Evanol 600mg Cblx20', droga: 'ibuprofeno' }, sinPotencia)
  ok(!r.elegido, `Ibu Evanol 600mg contra una fila sin concentración → ${r.elegido ? `eligió ${r.elegido.regNo}` : 'no preelige'}`)
  // Con la fila completa al lado, elige la completa.
  const r2 = elegirDelVademecum({ nombre: 'Ibu Evanol 600mg Cblx20', droga: 'ibuprofeno' }, [...sinPotencia.map(m => ({ ...m, regNo: '99999' })), ...foto('ibu_evanol')])
  ok(r2.elegido?.regNo === '63201', `…y con la fila completa en la lista elige 63201 (${r2.elegido?.regNo ?? 'nada'})`)
}

console.log('— Cantidad (el servidor lee 1 a 3 envases; el resto lo toma como 1)')
ok(cantidadEnEnvases(1) === '1 envase', 'cantidad 1 → "1 envase"')
ok(cantidadEnEnvases(3) === '3 envases', 'cantidad 3 → "3 envases"')
ok(cantidadEnEnvases(5) === '3 envases', 'cantidad 5 → "3 envases" (tope por receta)')
ok(cantidadEnEnvases(0) === '1 envase', 'cantidad 0 → "1 envase"')

console.log('— Búsquedas')
ok(busquedasPara({ nombre: 'Acemuk Dia/noche Comp Ef X16', droga: 'acemuk' })[0] === 'acemuk', 'Acemuk → "acemuk"')
ok(busquedasPara({ nombre: 'Ibu Evanol 600mg Cblx20', droga: 'ibuprofeno' }).join('|') === 'ibu evanol|ibuprofeno', 'Ibu Evanol → "ibu evanol", después "ibuprofeno"')

console.log('— Espejo de las funciones de la base')
ok(JSON.stringify(concentraciones('Micr.0.5Mg')) === '["0.5mg"]', 'concentraciones("Micr.0.5Mg") = 0.5mg')
ok(JSON.stringify(concentraciones('100 mg/5 ml')) === '["100mg","5ml"]', 'concentraciones("100 mg/5 ml") = 100mg, 5ml')
ok(JSON.stringify(concentraciones('Acemuk Dia/noche Comp Ef X16')) === '[]', 'Acemuk Día/Noche no dice concentración')
ok(unidadesEnvase('comp.x 21') === 21, 'envase("comp.x 21") = 21')
ok(unidadesEnvase('Alplax 2 x 30') === 30, 'envase("Alplax 2 x 30") = 30')
ok(unidadesEnvase('Acemuk Dia/noche Comp Ef X16') === 16, 'envase(Acemuk Día/Noche) = 16')

if (process.argv.includes('--vivo')) {
  console.log('— Contra el vademécum de STAGING (rcta-catalog)')
  const env = Object.fromEntries(readFileSync(`${process.env.HOME}/Local/.env`, 'utf8').split('\n')
    .map(l => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, '')]))
  const url = env.HEALTHIER_STAGING_SUPABASE_URL
  const anon = env.HEALTHIER_STAGING_SUPABASE_ANON_KEY
  const login = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: anon, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'clinica@staging.healthier.app', password: 'staging' }),
  }).then(r => r.json())
  for (const c of CASOS.filter(x => x.regNo)) {
    const producto = { nombre: c.nombre, presentacion: c.presentacion, droga: c.droga }
    let cands = []
    for (const q of busquedasPara(producto)) {
      const r = await fetch(`${url}/functions/v1/rcta-catalog?action=medicamentos&search=${encodeURIComponent(q)}`,
        { headers: { Authorization: `Bearer ${login.access_token}` } }).then(x => x.json())
      cands = cands.concat(r.medicamentos ?? [])
      if (elegirDelVademecum(producto, cands).seguro) break
    }
    const r = elegirDelVademecum(producto, cands)
    ok(r.elegido?.regNo === c.regNo, `vivo: ${c.nombre} → ${r.elegido?.regNo ?? 'sin elección'}`)
  }
}

console.log(fallas ? `\n${fallas} falla(s)` : '\nTodo en verde')
process.exit(fallas ? 1 : 0)
