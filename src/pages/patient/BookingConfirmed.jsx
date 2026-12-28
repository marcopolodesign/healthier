import { useState, useEffect } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { Check, CalendarPlus, CreditCard, VideoCamera } from '@phosphor-icons/react'
import { consultationsService, perfilDelProfesional } from '../../services/consultationsService'
import { mpService } from '../../services/mpService'
import { isActive as puedeEntrarYa } from '../../components/patient/ActiveAppointmentBanner'
import ComoLlegarCard from '../../components/patient/ComoLlegarCard'
import { inicialesDe } from '../../lib/format'
import { partesDelTurno, especialidadLegible, pesos } from '../../components/payment/FichaDeTurno'
import { useEspecialidades } from '../../hooks/useEspecialidades'

function buildGoogleCalendarUrl(consultation) {
  if (!consultation?.scheduledAt) return null
  const start = new Date(consultation.scheduledAt)
  const end   = new Date(start.getTime() + 60 * 60 * 1000)
  const fmt   = d => d.toISOString().replace(/[-:]/g, '').replace('.000', '')
  const title = encodeURIComponent(`Consulta con ${consultation.professional?.fullName ?? 'profesional'} — Healthier`)
  const details = encodeURIComponent(
    consultation.modality === 'video'
      ? 'Consulta por videollamada en Healthier'
      : 'Consulta presencial reservada en Healthier'
  )
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${title}&dates=${fmt(start)}/${fmt(end)}&details=${details}`
}

/**
 * Importe efectivamente cobrado: el pago registrado en la base (tarjeta +
 * créditos), no el precio de lista. Un turno bonificado no tiene pago y se
 * muestra como tal. Sin pago legible, cae al precio de la reserva.
 */
function importeCobrado(consultation) {
  if (!consultation) return null
  if (consultation.paymentStatus === 'exempt') return 'Bonificado'
  const pagos = [].concat(consultation.payment ?? []).filter(Boolean)
  const valido = pagos.find(p => !['rejected', 'cancelled', 'refunded'].includes(p.status)) ?? null
  if (valido) {
    const total = Number(valido.chargedAmount ?? 0) + Number(valido.creditsUsed ?? 0)
    if (total > 0) return pesos(total)
  }
  const precio = consultation.priceAtBooking
  return precio ? pesos(precio) : null
}

export default function BookingConfirmed({ profile }) {
  const { consultationId } = useParams()
  const navigate = useNavigate()
  const { porSlug } = useEspecialidades()
  // Guardar la tarjeta es opcional y va DESPUÉS de pagar (el pago es de un
  // solo paso desde 2026-12-25): se ofrece sólo a quien no tiene ninguna.
  const [sinTarjetas, setSinTarjetas] = useState(false)
  useEffect(() => {
    mpService.getMyCards().then(({ data, error }) => { if (!error) setSinTarjetas((data ?? []).length === 0) }).catch(() => {})
  }, [])
  const [consultation, setConsultation] = useState(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!consultationId) return
    consultationsService.getById(consultationId)
      .then(setConsultation)
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [consultationId])

  const proName   = consultation?.professional?.fullName ?? '—'
  const proProfile = perfilDelProfesional(consultation)
  const specialty = especialidadLegible(proProfile?.specialty ?? null, porSlug)
  const proAvatar = consultation?.professional?.avatarUrl ?? null
  const initial   = inicialesDe(proName)

  const scheduledAt = consultation?.scheduledAt
  const isVideo   = consultation?.modality === 'video'
  const importe   = importeCobrado(consultation)
  const { dia, hora } = partesDelTurno(scheduledAt)
  const fechaLarga = scheduledAt
    ? new Date(scheduledAt).toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Argentina/Buenos_Aires' })
    : null

  /*
   * Una consulta inmediata (on-demand, o videoconsulta con match al momento:
   * `handleConfirmMatched` en ReservarConsulta no manda `scheduledAt`, así que
   * el turno queda para ahora) no se agenda para después — el paso siguiente es
   * entrar. Sin esto la única acción era "Ver mis turnos" y el paciente que
   * acababa de pagar tenía que buscar el "Entrar a Sala" dentro de Mi Agenda.
   *
   * Se reusa la ventana del banner de inicio (misma regla de "está por empezar
   * o ya empezó" + pago habilitante) para no tener dos definiciones de cuándo
   * un turno se puede usar.
   */
  const entrarAhora = !loading && isVideo && puedeEntrarYa(consultation, Date.now())

  // Un turno que empieza ahora no necesita recordatorio en el calendario.
  const calUrl    = entrarAhora ? null : buildGoogleCalendarUrl(consultation)

  return (
    <div className="absolute inset-0 bg-bg-primary overflow-y-auto">
      <div className="min-h-full flex flex-col">
        <div className="flex-1 px-4 pt-10 pb-6 space-y-4 pago-columna">

          {/* Confirmación, centrada */}
          <div className="flex flex-col items-center text-center gap-3 pb-2">
            <div className="w-16 h-16 rounded-full bg-brand text-white flex items-center justify-center">
              <Check className="w-8 h-8" weight="bold" />
            </div>
            <h1 className="font-serif font-normal text-[32px] leading-10 tracking-tight text-text-primary">Turno confirmado</h1>
            <p className="text-[15px] text-text-secondary">
              {entrarAhora
                ? 'Tu consulta empieza ahora — entrá a la sala'
                : 'Recordatorio antes de la consulta'}
            </p>
          </div>

          {/* Día y hora */}
          <div className="ficha-degrade rounded-3xl p-4 flex items-center gap-4">
            <div className="flex-none w-[84px] h-[92px] rounded-[20px] bg-white text-center pt-3.5">
              {loading ? <div className="mx-auto mt-3 h-8 w-10 rounded bg-gray-100 animate-pulse" /> : (
                <>
                  <span className="block text-[14px] leading-[18px] font-medium text-ficha-verde-texto capitalize">{dia.split(' ')[1] ?? ''}</span>
                  <span className="block text-[40px] leading-[44px] tracking-tight text-text-primary">{dia.split(' ')[0]}</span>
                </>
              )}
            </div>
            <div className="min-w-0">
              <p className="text-[32px] leading-[38px] tracking-tight text-text-primary">{loading ? '—' : hora}</p>
              <p className="text-[15px] text-text-secondary capitalize">{loading ? '' : (fechaLarga ?? '—')}</p>
            </div>
          </div>

          {/* Profesional e importe */}
          <div className="bg-white rounded-3xl p-4 flex items-center gap-3">
            <div className="w-11 h-11 rounded-full overflow-hidden flex-shrink-0 bg-brand/20 flex items-center justify-center">
              {proAvatar
                ? <img src={proAvatar} alt={proName} className="w-full h-full object-cover" />
                : <span className="text-[18px] font-medium text-ficha-verde-texto">{loading ? '' : initial}</span>}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-[17px] leading-[22px] text-text-primary truncate">{proName}</p>
              <p className="text-[14px] text-text-secondary truncate">
                {loading ? '' : [isVideo ? 'Videoconsulta' : 'Presencial', specialty].filter(Boolean).join(' · ')}
              </p>
            </div>
            {importe && <span className="text-[15px] font-medium text-text-primary flex-shrink-0">{importe}</span>}
          </div>

          {/* Dónde es y cómo llegar — sólo en un turno presencial */}
          {!loading && !isVideo && (
            <ComoLlegarCard
              consultationId={consultationId}
              address={proProfile?.address ?? null}
              latitude={proProfile?.latitude}
              longitude={proProfile?.longitude}
            />
          )}

          {/* Atajos */}
          {!loading && (calUrl || sinTarjetas) && (
            <div className="flex gap-2">
              {calUrl && (
                <a
                  href={calUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 min-w-0 bg-white rounded-3xl p-4 flex flex-col gap-3.5"
                >
                  <span className="w-10 h-10 rounded-full bg-brand-muted text-ficha-verde-texto flex items-center justify-center">
                    <CalendarPlus className="w-5 h-5" />
                  </span>
                  <span className="text-[17px] leading-[22px] text-text-primary">Agregar a Google Calendar</span>
                </a>
              )}
              {sinTarjetas && (
                <button
                  type="button"
                  onClick={() => navigate('/paciente/agregar-tarjeta')}
                  className="flex-1 min-w-0 bg-white rounded-3xl p-4 flex flex-col gap-3.5 text-left"
                >
                  <span className="w-10 h-10 rounded-full bg-brand-muted text-ficha-verde-texto flex items-center justify-center">
                    <CreditCard className="w-5 h-5" />
                  </span>
                  <span className="text-[17px] leading-[22px] text-text-primary">Guardar una tarjeta para la próxima</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Acciones fijas al pie */}
        <div className="sticky bottom-0 mt-auto bg-bg-primary pt-3 pb-6 px-4">
          <div className="pago-columna flex flex-col items-center gap-1">
            {entrarAhora ? (
              <>
                {/* La sala de espera, no la videollamada directa: es la que toma la
                    pre-consulta y avisa al profesional que el paciente ya está. */}
                <button
                  onClick={() => navigate(`/paciente/sala-espera/${consultationId}`)}
                  className="w-full h-14 rounded-full text-[17px] font-medium text-white bg-brand hover:bg-brand-hover transition-colors flex items-center justify-center gap-2"
                >
                  <VideoCamera className="w-5 h-5" weight="fill" />
                  Entrar a la sala
                </button>
                <button onClick={() => navigate('/paciente/consultas')} className="h-11 text-[17px] font-medium text-text-primary">
                  Ver mis turnos
                </button>
              </>
            ) : (
              <>
                <button
                  onClick={() => navigate('/paciente/consultas')}
                  className="w-full h-14 rounded-full text-[17px] font-medium text-white bg-brand hover:bg-brand-hover transition-colors"
                >
                  Ver mis turnos
                </button>
                <button onClick={() => navigate('/paciente/reservar')} className="h-11 text-[17px] font-medium text-text-primary">
                  Reservar otro turno
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
