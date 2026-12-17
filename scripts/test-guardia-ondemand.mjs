/**
 * Guardia on demand (super admin, migración 271) — control de la cuenta del
 * calendario y del cableado. `npm run test:guardia`.
 *
 * Falla si: una franja se pinta verde sin nadie conectado (o gris con alguien),
 * la vertical que cubre un profesional se mezcla con otra, el % cuenta horas
 * futuras, los pedidos sin vertical dejan de caer en "Sin dato", el hito
 * "Sin disponibilidad" de consulta inmediata deja de mandar la vertical (web y
 * migración), o la RPC deja de exigir super admin.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  normalizar, franjasDelDia, cubierto, quienes, porcentajeCubierto, pedidosEn, SIN_DATO,
  lunesDe, sumarDias, hoyAR, inicioDia, abreviaturas, desenlace, hayPedidosSinDato, etiquetaRango,
} from '../src/lib/guardia.js'

const datos = normalizar({
  verticales: [{ id: 'clinica', nombre: 'Clínica' }, { id: 'pediatria', nombre: 'Pediatría' }, { id: 'mente', nombre: 'Psicología' }],
  intervalos: [
    // 09:10–10:20 (AR) un clínico
    { professional_id: 'a', nombre: 'Ana', verticales: ['clinica'], desde: '2026-12-07T12:10:00Z', hasta: '2026-12-07T13:20:00Z' },
    // 15:00–15:30 una pediatra (también cubre clínica)
    { professional_id: 'b', nombre: 'Bea', verticales: ['pediatria', 'clinica'], desde: '2026-12-07T18:00:00Z', hasta: '2026-12-07T18:30:00Z' },
  ],
  pedidos: [
    { id: '1', tipo: 'sin_disponibilidad', momento: '2026-12-07T15:34:00Z', vertical: null, paciente: 'P1', reserva: null },
    { id: '2', tipo: 'nadie_acepto', momento: '2026-12-07T22:10:00Z', vertical: 'mente', paciente: 'P2', reserva: { creada: '2026-12-07T23:00:00Z', fecha: '2026-12-15T13:00:00Z', estado: 'scheduled', pago: 'pending_payment', inmediata: false } },
  ],
})
const { intervalos, pedidos } = datos

test('fechas de Buenos Aires', () => {
  assert.equal(lunesDe('2026-12-13'), '2026-12-07') // domingo → lunes anterior
  assert.equal(lunesDe('2026-12-07'), '2026-12-07')
  assert.equal(sumarDias('2026-12-31', 1), '2027-01-01')
  assert.equal(inicioDia('2026-12-07').toISOString(), '2026-12-07T03:00:00.000Z')
  assert.equal(hoyAR(Date.parse('2026-12-08T02:30:00Z')), '2026-12-07') // 23:30 AR
  assert.equal(etiquetaRango('2026-12-07', '2026-12-13'), '7–13 dic 2026')
})

test('franjas de 1 hora por vertical', () => {
  const clin = franjasDelDia(intervalos, 'clinica', '2026-12-07', 60, Infinity)
  assert.deepEqual(clin.filter(f => f.on).map(f => f.k), [9, 10, 15])
  const ped = franjasDelDia(intervalos, 'pediatria', '2026-12-07', 60, Infinity)
  assert.deepEqual(ped.filter(f => f.on).map(f => f.k), [15])
  assert.equal(franjasDelDia(intervalos, 'mente', '2026-12-07', 60, Infinity).some(f => f.on), false)
})

test('franjas de 5 minutos (vista Día)', () => {
  const f = franjasDelDia(intervalos, 'clinica', '2026-12-07', 5, Infinity)
  assert.equal(f.length, 288)
  assert.equal(f[(9 * 60 + 5) / 5].on, false)   // 09:05–09:10: todavía no
  assert.equal(f[(9 * 60 + 10) / 5].on, true)   // 09:10
  assert.equal(f[(10 * 60 + 20) / 5].on, false) // 10:20: ya se fue
})

test('quién estuvo en línea', () => {
  const a = Date.parse('2026-12-07T18:00:00Z')
  assert.deepEqual(quienes(intervalos, 'clinica', a, a + 3600000).map(i => i.nombre), ['Bea'])
  assert.equal(quienes(intervalos, SIN_DATO, 0, Infinity).length, 2)
  assert.equal(quienes([...intervalos, { ...intervalos[0], verticales: [] }], SIN_DATO, 0, Infinity).length, 2, 'Sin dato no lista a quien no cubre ninguna vertical')
  assert.equal(cubierto(intervalos, 'mente', 0, Infinity), false)
})

test('% de horas cubiertas, sin contar el futuro', () => {
  const d = inicioDia('2026-12-07').getTime()
  // Todo el día: 3 de 24 horas
  assert.equal(porcentajeCubierto(intervalos, 'clinica', d, d + 86400000, Infinity), 13)
  // Hasta las 12: 2 de 12 horas
  assert.equal(porcentajeCubierto(intervalos, 'clinica', d, d + 86400000, d + 12 * 3600000), 17)
  assert.equal(porcentajeCubierto(intervalos, 'clinica', d, d + 86400000, d - 1), null)
})

test('pedidos por carril', () => {
  const d = inicioDia('2026-12-07').getTime()
  assert.equal(pedidosEn(pedidos, SIN_DATO, d, d + 86400000).length, 1)
  assert.equal(pedidosEn(pedidos, 'mente', d, d + 86400000).length, 1)
  assert.equal(pedidosEn(pedidos, 'clinica', d, d + 86400000).length, 0)
  assert.equal(hayPedidosSinDato(pedidos), true)
  assert.equal(desenlace(pedidos[0]), 'Sin turno')
  assert.equal(desenlace(pedidos[1]), 'Turno sin pagar · 15/12')
})

test('abreviaturas sin choques', () => {
  assert.deepEqual(abreviaturas([{ id: 'c', nombre: 'Clínica' }, { id: 'p', nombre: 'Pediatría' }, { id: 'm', nombre: 'Psicología' }]), { c: 'Clín', p: 'Ped', m: 'Psi' })
  const a = abreviaturas([{ id: 'm', nombre: 'Psicología' }, { id: 'q', nombre: 'Psiquiatría' }])
  assert.notEqual(a.m, a.q)
})

test('cableado: la vertical del "Sin disponibilidad" y la RPC sólo para super admin', () => {
  const ondemand = readFileSync(new URL('../src/pages/patient/OnDemand.jsx', import.meta.url), 'utf8')
  assert.match(ondemand, /anotarHito\('sin_disponibilidad', Date\.now\(\), \{ vertical: verticalId \}\)/, 'la web dejó de mandar la vertical del pedido')
  const mig = readFileSync(new URL('../supabase/migrations/271_guardia_ondemand.sql', import.meta.url), 'utf8')
  assert.match(mig, /get_my_role\(\) is distinct from 'super_admin'/, 'la RPC dejó de exigir super admin')
  assert.match(mig, /security definer/)
  assert.match(mig, /revoke all on function public\.guardia_ondemand\(timestamptz, timestamptz, boolean\) from public, anon/)
  assert.match(mig, /insert into public\.recorrido_paciente \(user_id, at, url, name, via, hito, vertical\)/, 'anotar_recorrido dejó de guardar la vertical')
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
  assert.match(app, /path="\/super-admin\/guardia"/)
  const side = readFileSync(new URL('../src/components/Sidebar.jsx', import.meta.url), 'utf8')
  assert.match(side, /'\/super-admin\/guardia'/, 'falta la entrada del menú')
  // Sin estilos en línea en el panel.
  for (const f of ['pages/super-admin/Guardia.jsx', 'components/super-admin/guardia/SemanaEscritorio.jsx', 'components/super-admin/guardia/DiaEscritorio.jsx', 'components/super-admin/guardia/CalendarioCelular.jsx', 'components/super-admin/guardia/PanelFranja.jsx', 'components/super-admin/guardia/piezas.jsx']) {
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /style=\{\{/, `${f} tiene estilos en línea`)
    assert.doesNotMatch(src, /shadow-|border-l-/, `${f} tiene sombras o barrita lateral`)
  }
})

test('revisión: deduplicado por vertical, hito web no duplicado, mapeo igual al despacho, sin carreras', () => {
  const mig = readFileSync(new URL('../supabase/migrations/271_guardia_ondemand.sql', import.meta.url), 'utf8')
  assert.match(mig, /v_ult_vert is not distinct from v_vert/, 'un "Sin disponibilidad" con vertical tras uno sin vertical se descartaría')
  assert.match(mig, /s\.via is distinct from 'web'/, 'el descarte por pedido coincidente tiene que ser sólo para la web')
  assert.match(mig, /where s\.parent_id is null and s\.vertical_id is not null/, 'el mapeo especialidad → vertical tiene que ser el del despacho')
  assert.match(mig, /pp\.is_verified and pp\.is_active and pp\.mp_connected/, 'sólo cuenta quien el despacho haría sonar')
  assert.match(mig, /interval '35 minutes'/, 'el "nadie aceptó" web viejo (reabierto hasta 30 min) se contaría dos veces')
  assert.match(mig, /limit 200\)/, 'el "Sin disponibilidad" de inmediata necesita su propio tope')
  assert.match(mig, /timestamptz '2026-12-17 00:00-03'/, 'un hito web sin vertical posterior a la 271 es un "nadie aceptó": no se cuenta dos veces')
  assert.match(mig, /'inicio', i\.inicio, 'fin', i\.fin/, 'el panel tiene que mostrar el horario real, sin recortar')
  const pg = readFileSync(new URL('../src/pages/super-admin/Guardia.jsx', import.meta.url), 'utf8')
  assert.match(pg, /n !== ultimoPedido\.current/, 'una respuesta vieja podría pisar la semana que se mira')
})

test('276: el "Sin disponibilidad" del inicio (pantalla de la app 1.1.x y tarjeta sin nadie en línea)', () => {
  const mig = readFileSync(new URL('../supabase/migrations/276_guardia_sin_disponibilidad_app.sql', import.meta.url), 'utf8')
  assert.match(mig, /p_hito is null and p_url = 'app:\/sin-disponibilidad'/, 'la pantalla app:/sin-disponibilidad (app 1.1.x) dejó de contar')
  assert.match(mig, /where public\.es_pedido_guardia\(r\.hito, r\.url, r\.via, r\.vertical\)/, 'la guardia tiene que leer con es_pedido_guardia')
  assert.match(mig, /and not public\.es_pedido_guardia\(r\.hito, r\.url, r\.via, r\.vertical\)/, 'los recortes de 100/50 borrarían pedidos de la guardia')
  assert.match(mig, /s\.pantalla and exists/, 'la pantalla y el hito con vertical del mismo toque se contarían dos veces')
  const car = readFileSync(new URL('../src/components/patient/OnDemandCarousel.jsx', import.meta.url), 'utf8')
  assert.match(car, /anotarHito\('sin_disponibilidad', Date\.now\(\), \{ vertical: v\.id \}\)/, 'la tarjeta sin nadie en línea dejó de anotar la vertical')
})
