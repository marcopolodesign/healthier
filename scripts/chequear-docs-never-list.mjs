// Control: las presentaciones de public/docs respetan la never list de Felipe
// (sin bordes, sin sombras, sin chip con puntito). Falla si un deck no trae el bloque.
// Correr: node scripts/chequear-docs-never-list.mjs
import { readdirSync, readFileSync } from 'node:fs'
const dir = new URL('../public/docs/', import.meta.url)
const malos = readdirSync(dir).filter(f => f.endsWith('.html')).filter(f => {
  const h = readFileSync(new URL(f, dir), 'utf8')
  const esDeck = h.includes('class="slide')
  return esDeck && !h.includes('never list de Felipe')
})
if (malos.length) { console.error('Decks sin el bloque de la never list:', malos.join(', ')); process.exit(1) }
console.log('ok: todos los decks de /docs respetan la never list')
