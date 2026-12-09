/**
 * "Preparar receta" — de un producto de farmacia a una fila del vademécum.
 *
 * Cuando el paciente compra con "Solicitar receta" (migraciones 254/260), el
 * médico de Healthier tiene que emitir una receta que CUBRA ese producto. Hasta
 * ahora buscaba el producto a mano en el vademécum. Esto elige la fila del
 * vademécum que corresponde (nombre + concentración + envase) y arma los datos
 * con los que se prellena el formulario. El médico revisa y emite: nunca se
 * emite solo (`docs/rcta-buenas-practicas.md` §9).
 *
 * Sin dependencias (ni React ni Supabase) para poder probarlo con node:
 * `node scripts/verificar-preparar-receta.mjs`.
 *
 * El criterio de "cubre" es el del servidor y está copiado acá SÓLO para elegir
 * y para el control automático; quien decide si la receta cubre el producto (y
 * si se cobra) sigue siendo la base: `farmacia_receta_matchea` (214),
 * `farmacia_receta_misma_droga` (260), `farmacia_recetas_de` (223).
 */

// ── Espejo de las funciones de la base ────────────────────────────────────────

const UNIDAD = { 'µg': 'mcg', ug: 'mcg', gr: 'g' }

/** `farmacia_concentraciones`: "Micr.0.5Mg" → ['0.5mg'], "100 mg/5 ml" → ['100mg','5ml']. */
export function concentraciones(texto) {
  const re = /(\d+(?:[.,]\d+)?)\s*(mg|mcg|µg|ug|gr|g|ml|ui|%)(?![a-z])/gi
  const out = new Set()
  for (const m of String(texto ?? '').matchAll(re)) {
    const num = m[1].replace(',', '.').replace(/(\.\d*[1-9])0+$/, '$1').replace(/\.0*$/, '')
    const u = m[2].toLowerCase()
    out.add(num + (UNIDAD[u] ?? u))
  }
  return [...out]
}

/** `farmacia_unidades_envase`: "comp.x 21" → 21. null si no lo dice. */
export function unidadesEnvase(texto) {
  const m = String(texto ?? '').match(
    /(?:^|[^a-z]|comp|comps|caps|tab|tabs|grag)x\s*(\d{1,4})(?!\d|\s*(?:mg|mcg|ml|g|ui|%)|[.,]\d)/i)
  return m ? parseInt(m[1], 10) : null
}

const sinTildes = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')

/** `farmacia_receta_misma_droga`: alguna palabra clave (≥4 letras) del producto está en la receta. */
export function mismaDroga(recetaTexto, productoMatch) {
  const texto = sinTildes(recetaTexto)
  return sinTildes(productoMatch).split(',').map(k => k.trim())
    .some(k => k.length >= 4 && texto.includes(k))
}

/** `farmacia_receta_matchea`: misma droga + concentración + envase (cobro sin pasar por la farmacia). */
export function recetaCubreExacto(recetaTexto, productoTexto, productoMatch) {
  const rx = String(recetaTexto ?? '').toLowerCase()
  const droga = String(productoMatch ?? '').toLowerCase().split(',').map(k => k.trim())
    .some(k => k !== '' && rx.includes(k))
  const rc = concentraciones(recetaTexto)
  const pc = concentraciones(productoTexto)
  const re = unidadesEnvase(recetaTexto)
  const pe = unidadesEnvase(productoTexto)
  return droga && rc.length > 0 && rc.every(c => pc.includes(c)) && (re == null || pe == null || re === pe)
}

/** El texto de una línea de receta, como lo arma `farmacia_recetas_de`. */
export function textoDeReceta({ medicationName, nombreDroga, presentacion, presentation, concentration }) {
  return [medicationName, nombreDroga, presentacion, presentation, concentration]
    .filter(v => v != null && v !== '').join(' ')
}

// ── Elegir la fila del vademécum ─────────────────────────────────────────────

// Palabras de forma farmacéutica / envase: no cuentan como parte del nombre.
const FORMAS = [
  [/^(comp|comps|compr|comprimidos?|tab|tabs|tabletas?|grag|grageas?)$/, 'comp'],
  [/^(ef|efer|eferv|efervesc|efervescentes?)$/, 'eferv'],
  [/^(cap|caps|capsulas?|cbl|cblx|cblandas?|blandas?)$/, 'caps'],
  [/^(jbe|jarabe)$/, 'jarabe'],
  [/^(susp|suspension)$/, 'susp'],
  [/^(sob|sobres?)$/, 'sobre'],
  [/^(gts|gotas)$/, 'gotas'],
  [/^(amp|ampollas?|iny|inyectable)$/, 'amp'],
  [/^(crema|cr)$/, 'crema'],
  [/^(rec|recubiertos?)$/, 'rec'],
]
const VACIAS = new Set(['y', 'de', 'con', 'x', 'por', 'vl', 'l'])

function palabras(texto) {
  return sinTildes(texto)
    .replace(/(\d)([a-z])/g, '$1 $2').replace(/([a-z])(\d)/g, '$1 $2')
    .split(/[^a-z0-9]+/).filter(Boolean)
}

const claseDeForma = w => FORMAS.find(([re]) => re.test(w))?.[1] ?? null

function formas(texto) {
  return new Set(palabras(texto).map(claseDeForma).filter(Boolean))
}

/** Palabras del nombre comercial: sin forma, sin números de envase, sin unidades. */
function palabrasDeNombre(texto) {
  return palabras(texto).filter(w => !claseDeForma(w) && !VACIAS.has(w)
    && !/^\d+$/.test(w) && !/^(mg|mcg|ml|g|ui|gr)$/.test(w))
}

/** Envase con criterio amplio ("Cblx20" → 20): sólo para ordenar, no para cobrar. */
function envaseAmplio(texto) {
  const ms = [...String(texto ?? '').matchAll(/x\s*(\d{1,4})(?!\d|\s*(?:mg|mcg|ml|g|ui|%)|[.,]\d)/gi)]
  return ms.length ? parseInt(ms[ms.length - 1][1], 10) : null
}

/** La concentración que viene en el vademécum, sólo si es simple ("600" + "mg"). */
export function concentracionDelVademecum(m) {
  const p = String(m?.potencia ?? '').trim()
  const u = String(m?.descripcionPotencia ?? '').trim().toLowerCase()
  if (!/^\d+(?:[.,]\d+)?$/.test(p)) return ''
  if (!/^(mg|mcg|g|ml|ui|%|mg\/\s*\d+\s*ml)$/.test(u)) return ''
  return `${p} ${u}`
}

const textoDelCandidato = m => [m.nombreProducto, m.presentacion, concentracionDelVademecum(m)].join(' ')

/**
 * Puntúa una fila del vademécum contra el producto de la farmacia. Devuelve
 * `null` si la fila queda descartada (otra droga, otra concentración, otro
 * envase).
 */
function puntuar(producto, m) {
  // Nombre + presentación, igual que el servidor (`concat_ws(' ', name, presentation)`):
  // "Amoxidal" con presentación "500 mg x 16 comp" es el de 500 mg x 16.
  const nombre = [producto.nombre, producto.presentacion].filter(Boolean).join(' ')
  const match = producto.droga ?? null
  const candTexto = textoDelCandidato(m)
  const candConDroga = `${candTexto} ${m.nombreDroga ?? ''}`

  // Misma droga: si el producto la tiene cargada, es lo que mira el servidor.
  if (match && !mismaDroga(candConDroga, match)) return null

  const pPal = palabrasDeNombre(nombre)
  const cPal = palabrasDeNombre(m.nombreProducto)
  const drogas = sinTildes(m.nombreDroga).split(/[+,]/).map(s => s.trim()).filter(Boolean)
  // Genérico: el producto se llama como la droga ("Amoxicilina 500mg x 21").
  // Cualquier marca de esa droga sola sirve; el nombre comercial no cuenta.
  // Sólo si la palabra ES la droga (o un prefijo largo y el nombre es esa sola
  // palabra): "Ibu Evanol" empieza como "ibuprofeno" y es una marca.
  const generico = drogas.length === 1 && !!pPal[0] && (
    pPal[0] === drogas[0]
    || (pPal.length === 1 && pPal[0].length >= 5 && drogas[0].startsWith(pPal[0])))
  if (!generico && !(cPal[0] && pPal.includes(cPal[0]))) return null

  let puntos = 0
  const detalle = {}

  if (!generico) {
    // Palabras del nombre comercial del vademécum que el producto no dice
    // ("GRIP", "FORTE", "BIOTIC"): es otro producto de la misma marca. Con el
    // mismo filtro que el producto (sin unidades, formas ni números: eso lo
    // miran concentración, forma y envase).
    const extra = cPal.filter(w => !pPal.includes(w))
    // Palabras del producto que el vademécum no tiene ("DIA", "NOCHE").
    const faltan = pPal.filter(w => !cPal.includes(w) && !sinTildes(m.presentacion).includes(w))
    puntos += 2 * (pPal.length - faltan.length) - 3 * extra.length - 2 * faltan.length
    detalle.extra = extra
    detalle.faltan = faltan
  } else if (drogas.length !== 1) {
    return null
  }

  // Concentración: la del producto tiene que estar en la receta, y la receta
  // no puede decir otra.
  const pc = concentraciones(nombre)
  const cc = concentraciones(candTexto)
  if (pc.length) {
    // El producto dice concentración y la fila no: no se puede saber si es la
    // misma, así que no es una candidata segura (ni cuenta para empatar).
    if (cc.length === 0) return null
    else if (cc.every(c => pc.includes(c))) puntos += 4
    else return null
  } else if (cc.length) {
    return null
  } else {
    puntos += 1
  }

  // Envase.
  const pe = envaseAmplio(nombre)
  const ce = envaseAmplio(m.presentacion)
  if (pe != null && ce != null) {
    if (pe !== ce) return null
    puntos += 3
  }

  // Forma farmacéutica.
  const pf = formas(nombre)
  const cf = formas(m.presentacion)
  if (pf.size && cf.size) {
    for (const f of pf) puntos += cf.has(f) ? 1 : -2
  }

  return { m, puntos, generico, detalle, firma: `${cc.sort().join('+')}|${ce}|${drogas.join('+')}` }
}

/**
 * Elige la fila del vademécum para un producto de la farmacia.
 *
 * @param {{nombre: string, droga?: string|null}} producto  nombre del producto y su `medication_match`
 * @param {object[]} candidatos  lo que devolvió `rcta-catalog?action=medicamentos`
 * @returns {{ elegido: object|null, seguro: boolean, candidatos: number }}
 *   `seguro` = una sola respuesta posible (o varias equivalentes: genéricos con
 *   la misma droga, concentración y envase). Si no es seguro, NO se preelige.
 */
export function elegirDelVademecum(producto, candidatos) {
  const vistos = new Set()
  const ok = []
  for (const m of candidatos ?? []) {
    if (!m?.regNo || vistos.has(m.regNo)) continue
    vistos.add(m.regNo)
    const p = puntuar(producto, m)
    if (p) ok.push(p)
  }
  if (!ok.length) return { elegido: null, seguro: false, candidatos: 0 }
  ok.sort((a, b) => b.puntos - a.puntos)
  const mejor = ok[0]
  const empatados = ok.filter(p => p.puntos === mejor.puntos)
  const equivalentes = empatados.every(p => p.firma === mejor.firma && (p.generico || p.m.nombreProducto === mejor.m.nombreProducto))
  const limpio = mejor.generico || (mejor.detalle.extra.length === 0 && mejor.detalle.faltan.length === 0)
  const seguro = equivalentes && limpio
  return { elegido: seguro ? mejor.m : null, seguro, candidatos: ok.length }
}

/** Qué buscar en el vademécum: la marca, y si no alcanza la droga. */
export function busquedasPara(producto) {
  const pal = palabras(producto.nombre).filter(w => !/^\d+$/.test(w))
  const marca = pal[0] && pal[0].length < 4 ? pal.slice(0, 2).join(' ') : pal[0]
  const drogas = sinTildes(producto.droga).split(',').map(s => s.trim()).filter(k => k.length >= 4)
  return [...new Set([marca, ...drogas].filter(Boolean))]
}

/** Lo que se le pone a la receta por defecto. El médico lo cambia si quiere. */
export const INDICACION_POR_DEFECTO = 'Según indicación médica'

/**
 * Lo más que cubre una receta: el servidor (`farmacia_recetas_de`) sólo lee
 * "1", "2" o "3" envases; cualquier otra cantidad la toma como 1.
 */
export const MAX_ENVASES_POR_RECETA = 3

/** La cantidad del pedido como la escribe la receta, con el tope del servidor. */
export function cantidadEnEnvases(n) {
  const k = Math.min(MAX_ENVASES_POR_RECETA, Math.max(1, parseInt(n, 10) || 1))
  return k === 1 ? '1 envase' : `${k} envases`
}
