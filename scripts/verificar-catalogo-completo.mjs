#!/usr/bin/env node
/**
 * Control: el catálogo de la farmacia se lee ENTERO (no se corta en 1.000).
 *
 *   node scripts/verificar-catalogo-completo.mjs [staging|produccion]
 *
 * PostgREST corta toda respuesta en 1.000 filas sin avisar. Con el catálogo de
 * Berutti (~3.400 productos, 2026-11-30) el panel mostraba "1000 productos" y
 * el paciente no encontraba nada después de la C. Compara lo que trae
 * `traerTodo` (lo mismo que usan los servicios) contra el conteo exacto de la
 * base, y que lo último del abecedario aparezca. Sólo lee.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { traerTodo } from '../src/lib/traerTodo.js'

const amb = process.argv[2] ?? 'staging'
const leer = f => Object.fromEntries(fs.readFileSync(f, 'utf8').split('\n')
  .map(l => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].trim().replace(/^["']|["']$/g, '')]))
const hq = leer(path.join(os.homedir(), 'Local/.env'))
const [url, key] = amb === 'produccion'
  ? (() => { const e = leer(path.join(import.meta.dirname, '../.env')); return [e.VITE_SUPABASE_URL, e.SUPABASE_SERVICE_ROLE_KEY] })()
  : [hq.HEALTHIER_STAGING_SUPABASE_URL, hq.HEALTHIER_STAGING_SUPABASE_SERVICE_ROLE_KEY]

const sb = createClient(url, key, { auth: { persistSession: false } })
const { count, error } = await sb.from('pharmacy_products').select('id', { count: 'exact', head: true })
if (error) throw error
const todos = await traerTodo(() => sb.from('pharmacy_products').select('id, name').order('name').order('id'))
const ultimo = [...todos].sort((a, b) => a.name.localeCompare(b.name)).at(-1)?.name
const ok = todos.length === count
console.log(`${amb}: en la base ${count}, leídos ${todos.length}, último "${ultimo}" → ${ok ? 'OK' : 'CORTADO'}`)
if (!ok) process.exit(1)
