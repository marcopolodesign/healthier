/**
 * Dos cosas del catálogo de la farmacia que no pueden volver (2026-12-23):
 *  1. Antibióticos, sildenafil/tadalafil y oncológicos cargados como venta libre.
 *  2. Productos sin foto en el catálogo del paciente.
 *
 *   node scripts/verificar-catalogo-paciente.mjs [staging|produccion]
 *
 * Sólo lectura, con la clave pública.
 */
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { createClient } from '@supabase/supabase-js'
import { traerTodo } from '../src/lib/traerTodo.js'
import { tieneFoto } from '../src/lib/pharmacyProducts.js'

const ambiente = process.argv[2] ?? 'produccion'
if (!['staging', 'produccion'].includes(ambiente)) { console.error('Ambiente: staging o produccion'); process.exit(2) }

const env = { ...process.env }
// Las claves públicas de producción están en el .env del website; las de staging, en ~/Local/.env.
for (const archivo of [`${homedir()}/Local/.env`, `${homedir()}/Local/Healthier/website/.env`]) {
  if (!existsSync(archivo)) continue
  for (const l of readFileSync(archivo, 'utf8').split('\n')) {
    const m = l.match(/^(?:export\s+)?([A-Z0-9_]+)=["']?(.*?)["']?\s*$/)
    if (m) env[m[1]] ??= m[2]
  }
}
const PROD_REF = 'aixjejdoofervrkggbkd'
const esProd = ambiente === 'produccion'
const url = esProd ? env.VITE_SUPABASE_URL : env.HEALTHIER_STAGING_SUPABASE_URL
const key = esProd ? env.VITE_SUPABASE_ANON_KEY : env.HEALTHIER_STAGING_SUPABASE_ANON_KEY
if (esProd && url && !url.includes(PROD_REF)) { console.error('VITE_SUPABASE_URL no apunta a producción'); process.exit(2) }
if (!url || !key) { console.error(`Faltan la URL o la clave pública de ${ambiente}`); process.exit(2) }

// Las 10 primeras, por vademécum; el resto, la hoja MEDICINAL del Excel de Farmacia Berutti.
const SIEMPRE_CON_RECETA = /^(nobactam|microsulf|sinurit|tanezox|finasept|ely diar|viripotens|onkostatil|tezulina|finaband|anexa|atenolol|cracox|custey|diastone|enromic|entarsol|finlipol|intersules|kemanat|mell |micro-cape|microterol|procto-metadyne|redugluc|rhinal|semanar|sulocten|tanavat|teralmina|travelgum|triplex|turbulina|lomet|rilaquin|solacil)/i
const supabase = createClient(url, key)
const productos = (await traerTodo(() => supabase
  .from('pharmacy_products').select('id, name, prescription_type, image_url, in_stock').order('id')))
  .map(p => ({ ...p, imageUrl: p.image_url }))

let fallas = 0
const chequear = (ok, texto) => { console.log(`${ok ? '✅' : '❌'} ${texto}`); if (!ok) fallas++ }

const marcas = productos.filter(p => SIEMPRE_CON_RECETA.test(p.name))
const mal = marcas.filter(p => !p.prescription_type || p.prescription_type === 'venta_libre')
chequear(marcas.length > 0 && mal.length === 0,
  `${marcas.length} productos que van con receta, ${mal.length} como venta libre ${mal.map(p => p.name).join(', ')}`)

chequear(!tieneFoto({ imageUrl: null }) && !tieneFoto({ imageUrl: '  ' }) && tieneFoto({ imageUrl: 'https://x/y.webp' }),
  'tieneFoto descarta nulos y vacíos')
const pantalla = readFileSync(new URL('../src/pages/patient/Pharmacy.jsx', import.meta.url), 'utf8')
chequear(/enCatalogo = useMemo\(\(\) => allProducts\.filter\(p => tieneFoto\(p\) \|\| cubiertos\.has\(p\.id\)\)/.test(pantalla) && /let result = enCatalogo/.test(pantalla)
  && /feat\.filter\(tieneFoto\)/.test(pantalla) && /sugg\.filter\(tieneFoto\)/.test(pantalla),
  'la pantalla del paciente parte del catálogo con foto')
// Si una carga borra las fotos, el paciente se queda sin farmacia (ya pasó el 2026-09-17).
const visibles = productos.filter(p => p.in_stock && tieneFoto(p))
const libres = visibles.filter(p => p.prescription_type === 'venta_libre').length
chequear(libres >= 200 && visibles.length - libres >= 1000, `el paciente ve ${libres} sin receta y ${visibles.length - libres} con receta`)
console.log(`   ${ambiente}: ${productos.length} productos, ${productos.filter(tieneFoto).length} con foto`)
process.exit(fallas ? 1 : 0)
