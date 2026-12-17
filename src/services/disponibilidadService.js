import { supabase } from '../lib/supabase'

/**
 * La guardia del profesional para la consulta inmediata (migración 275).
 *
 * Todo lo decide la base: si está disponible, hasta cuándo, cuándo es la
 * próxima franja, qué pasa al prender o apagar. Acá sólo se pide y se manda.
 * Espejo de mobile `src/services/DisponibilidadService.ts`.
 */
export const disponibilidadService = {
  /** `{ disponible, modo: 'franja'|'manual'|'pausa'|'apagado', hasta, proxima, ahora, dia, franjas }` */
  async estado() {
    const { data, error } = await supabase.rpc('guardia_estado')
    if (error) throw error
    return data ?? null
  },

  async cambiar(prendido) {
    const { data, error } = await supabase.rpc('guardia_cambiar', { p_prendido: prendido })
    if (error) throw error
    return data
  },

  /** `franjas`: [{ dia: 1..7 (1 = lunes), desde: 'HH:MM', hasta: 'HH:MM' }] — la semana entera. */
  async guardarFranjas(franjas) {
    const { data, error } = await supabase.rpc('guardia_guardar_franjas', { p_franjas: franjas })
    if (error) throw error
    return data
  },
}

export function mensajeGuardia(err) {
  const msg = err?.message ?? ''
  if (msg.includes('GUARDIA_SUPERPUESTAS')) return 'Hay franjas superpuestas en el mismo día.'
  if (msg.includes('GUARDIA_ORDEN')) return 'El fin de cada franja tiene que ser posterior al inicio.'
  if (msg.includes('GUARDIA_MINUTOS')) return 'Las franjas van de 15 en 15 minutos.'
  if (msg.includes('GUARDIA_FORMATO')) return 'Revisá las franjas cargadas.'
  return msg || 'No se pudo guardar.'
}

const TZ = 'America/Argentina/Buenos_Aires'
const DIAS_CORTOS = ['', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom']

export function horaBA(iso) {
  return new Intl.DateTimeFormat('es-AR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso))
}

/** Fecha calendario en Buenos Aires como número de días (para restar). */
function diaCalendario(d) {
  const [y, m, dd] = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d).split('-').map(Number)
  return Date.UTC(y, m - 1, dd) / 86_400_000
}

/** "hoy 9:00" / "mañana 9:00" / "lun 9:00" (esta semana) / "jue 24/12 9:00". */
export function cuandoBA(iso, ahora = new Date()) {
  const d = new Date(iso)
  const dif = diaCalendario(d) - diaCalendario(ahora)
  const hora = horaBA(iso).replace(/^0/, '')
  if (dif === 0) return `hoy ${hora}`
  if (dif === 1) return `mañana ${hora}`
  const w = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(d)
  const dia = DIAS_CORTOS[['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(w) + 1]
  if (dif > 1 && dif < 7) return `${dia} ${hora}`
  const fecha = new Intl.DateTimeFormat('es-AR', { timeZone: TZ, day: 'numeric', month: 'numeric' }).format(d)
  return `${dia} ${fecha} ${hora}`
}

function horaCorta(h) {
  const [hh, mm] = h.split(':')
  return mm === '00' ? String(Number(hh)) : `${Number(hh)}:${mm}`
}

/** "lun a vie · 9–13", o `null` si las franjas varían entre días. */
export function resumenFranjas(franjas) {
  if (!franjas?.length) return null
  const porDia = new Map()
  for (const f of franjas) {
    const r = `${horaCorta(f.desde)}–${horaCorta(f.hasta)}`
    porDia.set(f.dia, porDia.has(f.dia) ? `${porDia.get(f.dia)}, ${r}` : r)
  }
  const rangos = new Set(porDia.values())
  if (rangos.size !== 1) return null
  const dias = [...porDia.keys()].sort((a, b) => a - b)
  const seguidos = dias.every((d, i) => i === 0 || d === dias[i - 1] + 1)
  const etiqueta = dias.length === 1 ? DIAS_CORTOS[dias[0]]
    : seguidos ? `${DIAS_CORTOS[dias[0]]} a ${DIAS_CORTOS[dias[dias.length - 1]]}`
      : dias.map(d => DIAS_CORTOS[d]).join(', ')
  return `${etiqueta} · ${[...rangos][0]}`
}

/** Título y detalle del estado, iguales a la barra de la app. */
export function textosGuardia(e) {
  if (!e) return { titulo: 'Consulta inmediata', detalle: 'Cargando…' }
  const proxima = e.proxima ? `Próxima franja: ${cuandoBA(e.proxima)}` : null
  switch (e.modo) {
    case 'franja': {
      const r = resumenFranjas(e.franjas)
      return { titulo: e.hasta ? `Disponible hasta las ${horaBA(e.hasta)}` : 'Disponible', detalle: r ? `Franja ${r}` : 'Por franja' }
    }
    case 'manual': return { titulo: 'Disponible', detalle: 'Sin vencimiento' }
    case 'pausa': return { titulo: 'No disponible', detalle: proxima ?? 'Hasta la próxima franja' }
    default: return { titulo: 'No disponible', detalle: proxima ?? 'Sin franjas cargadas' }
  }
}
