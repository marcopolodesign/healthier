/**
 * Piezas visuales compartidas por el recorrido de reserva y pago
 * (Reservar → Pago → Turno confirmado). Diseño de Felipe, 2026-12-27.
 *
 * Son sólo presentación: ningún monto se decide acá. Lo que se muestra como
 * precio o total lo calcula quien las usa, y lo que se cobra lo decide el
 * servidor (`mp-payment`).
 */
import { ArrowLeft, VideoCamera, MapPin, CreditCard } from '@phosphor-icons/react'
import { inicialesDe } from '../../lib/format'

const ZONA = 'America/Argentina/Buenos_Aires'

/** "medicina_general" → "Medicina general" cuando no hay etiqueta del catálogo. */
export function especialidadLegible(raw, porSlug = {}) {
  if (!raw) return null
  if (porSlug[raw]) return porSlug[raw]
  const txt = String(raw).replace(/_/g, ' ').trim()
  return txt.charAt(0).toUpperCase() + txt.slice(1)
}

export const pesos = (n) => `$${Number(n).toLocaleString('es-AR')}`

/** Partes del horario en hora de Buenos Aires: { dia: '26 dic', semana: 'Sábado', hora: '10:00' }. */
export function partesDelTurno(scheduledAt) {
  if (!scheduledAt) return { dia: 'Hoy', semana: 'Ahora', hora: '—' }
  const d = new Date(scheduledAt)
  const semana = d.toLocaleDateString('es-AR', { weekday: 'long', timeZone: ZONA })
  return {
    dia: d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short', timeZone: ZONA }).replace('.', ''),
    semana: semana.charAt(0).toUpperCase() + semana.slice(1),
    hora: d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: ZONA }),
  }
}

/** Encabezado del flujo: flecha redonda, título centrado. */
export function PagoEncabezado({ titulo, onBack }) {
  return (
    <div className="flex items-center gap-3 px-4 pt-6 pb-4 pago-columna">
      <button
        type="button"
        onClick={onBack}
        aria-label="Volver"
        className="w-10 h-10 rounded-full bg-white flex items-center justify-center flex-shrink-0"
      >
        <ArrowLeft className="w-5 h-5 text-text-primary" />
      </button>
      <h1 className="flex-1 text-center font-serif font-normal text-[20px] leading-7 text-text-primary">{titulo}</h1>
      <div className="w-10" />
    </div>
  )
}

/** Profesional sin tarjeta: inicial (o foto), nombre, especialidad y chip de modalidad. */
export function CabeceraProfesional({ nombre, avatar, especialidad, modalidad }) {
  const esVideo = modalidad === 'virtual' || modalidad === 'video'
  return (
    <div className="flex items-center gap-4">
      <div className="w-16 h-16 rounded-full overflow-hidden flex-shrink-0 bg-brand/20 flex items-center justify-center">
        {avatar
          ? <img src={avatar} alt={nombre} className="w-full h-full object-cover" />
          : <span className="text-[24px] font-medium text-ficha-verde-texto">{inicialesDe(nombre)}</span>}
      </div>
      <div className="min-w-0">
        <h2 className="font-serif font-normal text-[22px] leading-7 text-text-primary truncate">{nombre}</h2>
        {especialidad && <p className="text-[15px] text-text-secondary">{especialidad}</p>}
        <span className="inline-flex items-center gap-1.5 bg-white rounded-full px-3 py-1.5 mt-2 text-[14px] text-text-primary">
          {esVideo ? <VideoCamera className="w-4 h-4" /> : <MapPin className="w-4 h-4" />}
          {esVideo ? 'Videoconsulta' : 'Presencial'}
        </span>
      </div>
    </div>
  )
}

/** Tarjeta "TURNO" con degradé: día, horario y un monto (precio o total). */
export function TarjetaTurno({ scheduledAt, etiquetaMonto = 'Precio', monto, inversa = false }) {
  const { dia, semana, hora } = partesDelTurno(scheduledAt)
  return (
    <div className={`${inversa ? 'ficha-degrade-inversa' : 'ficha-degrade'} rounded-3xl px-4 py-5`}>
      <p className="text-[12px] tracking-[0.08em] uppercase text-text-secondary">Turno</p>
      <div className="flex justify-between gap-2 mt-3">
        <div>
          <p className="text-[28px] leading-[34px] tracking-tight text-text-primary">{dia}</p>
          <p className="text-[13px] text-text-secondary mt-0.5">{semana}</p>
        </div>
        <div>
          <p className="text-[28px] leading-[34px] tracking-tight text-text-primary">{hora}</p>
          <p className="text-[13px] text-text-secondary mt-0.5">Horario</p>
        </div>
        <div>
          <p className="text-[28px] leading-[34px] tracking-tight text-text-primary">{monto}</p>
          <p className="text-[13px] text-text-secondary mt-0.5">{etiquetaMonto}</p>
        </div>
      </div>
    </div>
  )
}

/** Logo de la marca: los dos círculos de Mastercard; el resto, un ícono de tarjeta. */
export function LogoMarca({ marca }) {
  if (/master/i.test(marca ?? '')) {
    return (
      <span className="inline-flex flex-none" aria-hidden="true">
        <i className="w-[18px] h-[18px] rounded-full bg-mastercard-rojo" />
        <i className="w-[18px] h-[18px] rounded-full bg-mastercard-naranja -ml-[7px] opacity-90" />
      </span>
    )
  }
  return <CreditCard className="w-5 h-5 text-text-secondary flex-none" weight="fill" />
}
