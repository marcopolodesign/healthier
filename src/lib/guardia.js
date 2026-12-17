/**
 * Guardia on demand (super admin, migración 271) — la cuenta del calendario.
 *
 * Todo es puro (sin React ni Supabase) para poder probarlo con node --test
 * (`scripts/test-guardia-ondemand.mjs`). Las fechas del calendario son días de
 * Buenos Aires ('YYYY-MM-DD'); Argentina no tiene horario de verano, así que el
 * día arranca siempre a las 00:00-03:00.
 *
 * Una franja es "disponible" para una vertical si al menos un profesional que
 * cubre esa vertical estuvo conectado en algún momento de la franja.
 */

export const ZONA = 'America/Argentina/Buenos_Aires'
const OFFSET = '-03:00'
const HORA = 3600 * 1000
const DIA = 24 * HORA

export const SIN_DATO = 'sin_dato'

export const TIPOS_DE_PEDIDO = {
  sin_disponibilidad: 'Sin disponibilidad',
  nadie_acepto: 'Nadie aceptó',
}

// ── Fechas ──────────────────────────────────────────────────────────────────

/** Día de hoy en Buenos Aires, 'YYYY-MM-DD'. */
export function hoyAR(ahora = Date.now()) {
  return new Date(ahora - 3 * HORA).toISOString().slice(0, 10)
}

/** Medianoche (Buenos Aires) del día, como Date. */
export function inicioDia(fecha) {
  return new Date(`${fecha}T00:00:00${OFFSET}`)
}

export function sumarDias(fecha, n) {
  return new Date(Date.parse(`${fecha}T12:00:00Z`) + n * DIA).toISOString().slice(0, 10)
}

/** Lunes de la semana del día. */
export function lunesDe(fecha) {
  const dow = new Date(`${fecha}T12:00:00Z`).getUTCDay() // 0 = domingo
  return sumarDias(fecha, dow === 0 ? -6 : 1 - dow)
}

export function diasDesde(fecha, n) {
  return Array.from({ length: n }, (_, i) => sumarDias(fecha, i))
}

const fmt = (opts) => new Intl.DateTimeFormat('es-AR', { timeZone: ZONA, ...opts })
const fmtHora = fmt({ hour: '2-digit', minute: '2-digit', hour12: false })
const fmtDiaSemana = fmt({ weekday: 'short' })
const fmtMes = fmt({ month: 'short' })

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const sinPunto = (s) => s.replace('.', '')

/** "14:05" en Buenos Aires. */
export function hora(t) {
  return fmtHora.format(new Date(t))
}

/** "Lun 7" */
export function etiquetaDia(fecha) {
  const d = inicioDia(fecha)
  return `${capital(sinPunto(fmtDiaSemana.format(d)))} ${Number(fecha.slice(8, 10))}`
}

/** "Lun 7 dic" */
export function etiquetaDiaLarga(fecha) {
  return `${etiquetaDia(fecha)} ${sinPunto(fmtMes.format(inicioDia(fecha)))}`
}

/** "7–13 dic 2026" / "28 nov – 4 dic 2026" */
export function etiquetaRango(desde, hasta) {
  const mes = (f) => sinPunto(fmtMes.format(inicioDia(f)))
  const d1 = Number(desde.slice(8, 10))
  const d2 = Number(hasta.slice(8, 10))
  const anio = hasta.slice(0, 4)
  return mes(desde) === mes(hasta)
    ? `${d1}–${d2} ${mes(hasta)} ${anio}`
    : `${d1} ${mes(desde)} – ${d2} ${mes(hasta)} ${anio}`
}

/** "15/12" */
export function diaMes(t) {
  return fmt({ day: '2-digit', month: '2-digit' }).format(new Date(t))
}

// ── Verticales ──────────────────────────────────────────────────────────────

/**
 * Abreviatura para el rótulo de la fila ("Clín", "Ped", "Psi"). Si dos
 * verticales empiezan igual (Psicología / Psiquiatría) se alargan hasta
 * distinguirse.
 */
export function abreviaturas(verticales) {
  const corto = (n, len) => {
    let s = n.slice(0, len)
    if (/[áéíóú]$/i.test(s)) s = n.slice(0, len + 1)
    return s
  }
  const out = {}
  for (const v of verticales) {
    let len = 3
    while (len < v.nombre.length
      && verticales.some(o => o.id !== v.id && corto(o.nombre, len) === corto(v.nombre, len))) len++
    out[v.id] = corto(v.nombre, len)
  }
  return out
}

// ── Disponibilidad ──────────────────────────────────────────────────────────

/** Intervalos con tiempos en ms, una sola vez. */
export function normalizar(datos) {
  return {
    verticales: datos?.verticales ?? [],
    intervalos: (datos?.intervalos ?? []).map(i => ({
      ...i,
      verticales: i.verticales ?? [],
      ini: Date.parse(i.desde),
      fin: Date.parse(i.hasta),
      // Horario real de la conexión, sin recortar al rango pedido (panel).
      inicioReal: Date.parse(i.inicio ?? i.desde),
      finReal: Date.parse(i.fin ?? i.hasta),
    })),
    pedidos: (datos?.pedidos ?? []).map(p => ({ ...p, t: Date.parse(p.momento) })),
  }
}

// "Sin dato" = cualquier vertical con consulta inmediata (no quien no cubre ninguna).
const cubre = (i, vertical) => (vertical === SIN_DATO ? i.verticales.length > 0 : i.verticales.includes(vertical))

/** ¿Hubo alguien de esa vertical conectado entre a y b (ms)? */
export function cubierto(intervalos, vertical, a, b) {
  return intervalos.some(i => cubre(i, vertical) && i.ini < b && i.fin > a)
}

/** Profesionales conectados entre a y b, con su horario real. */
export function quienes(intervalos, vertical, a, b) {
  return intervalos
    .filter(i => cubre(i, vertical) && i.ini < b && i.fin > a)
    .sort((x, y) => x.ini - y.ini)
}

/** Franjas de un día: [{ a, b, on, futura }] de `minutos` cada una. */
export function franjasDelDia(intervalos, vertical, fecha, minutos, ahora = Date.now()) {
  const base = inicioDia(fecha).getTime()
  const n = (24 * 60) / minutos
  return Array.from({ length: n }, (_, k) => {
    const a = base + k * minutos * 60000
    const b = a + minutos * 60000
    return { k, a, b, on: cubierto(intervalos, vertical, a, b), futura: a >= ahora }
  })
}

/** Franjas de un profesional en un día (vista Día). */
export function franjasDelProfesional(intervalos, professionalId, fecha, minutos) {
  const propios = intervalos.filter(i => i.professional_id === professionalId)
  const base = inicioDia(fecha).getTime()
  const n = (24 * 60) / minutos
  return Array.from({ length: n }, (_, k) => {
    const a = base + k * minutos * 60000
    const b = a + minutos * 60000
    return { k, on: propios.some(i => i.ini < b && i.fin > a) }
  })
}

/**
 * % de las horas ya transcurridas del rango con alguien disponible. Las horas
 * futuras no cuentan (si no, el lunes la semana en curso daría casi 0 %).
 */
export function porcentajeCubierto(intervalos, vertical, desde, hasta, ahora = Date.now()) {
  let total = 0
  let on = 0
  for (let a = desde; a < hasta && a < ahora; a += HORA) {
    total++
    if (cubierto(intervalos, vertical, a, a + HORA)) on++
  }
  return total ? Math.round((on / total) * 100) : null
}

/** Profesionales distintos de una vertical que estuvieron en el día, por orden de conexión. */
export function profesionalesDelDia(intervalos, vertical, fecha) {
  const a = inicioDia(fecha).getTime()
  const vistos = new Map()
  for (const i of quienes(intervalos, vertical, a, a + DIA)) {
    if (!vistos.has(i.professional_id)) vistos.set(i.professional_id, i.nombre || 'Sin nombre')
  }
  return [...vistos].map(([id, nombre]) => ({ id, nombre }))
}

// ── Pedidos ─────────────────────────────────────────────────────────────────

const carrilDe = (p) => p.vertical ?? SIN_DATO

/** Pedidos de un carril entre a y b. */
export function pedidosEn(pedidos, vertical, a, b) {
  return pedidos.filter(p => carrilDe(p) === vertical && p.t >= a && p.t < b)
}

/** ¿Hay pedidos sin vertical en el rango? (entonces se dibuja el carril "Sin dato") */
export function hayPedidosSinDato(pedidos) {
  return pedidos.some(p => !p.vertical)
}

/** Índice de la franja (de `minutos`) en la que cae un instante, dentro del día. */
export function franjaDe(t, fecha, minutos) {
  return Math.floor((t - inicioDia(fecha).getTime()) / (minutos * 60000))
}

/** Qué pasó después: "Turno · 15/12", "Turno sin pagar · 15/12", "Consulta inmediata · 14:05" o "Sin turno". */
export function desenlace(p) {
  const r = p.reserva
  if (!r) return 'Sin turno'
  if (r.inmediata) return `Consulta inmediata · ${hora(r.creada)}`
  const cuando = diaMes(r.fecha || r.creada)
  if (r.estado === 'cancelled') return `Turno cancelado · ${cuando}`
  if (r.pago === 'pending_payment') return `Turno sin pagar · ${cuando}`
  return `Turno · ${cuando}`
}
