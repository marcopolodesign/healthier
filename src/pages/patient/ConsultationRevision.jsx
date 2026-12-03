import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeft, CheckCircle } from '@phosphor-icons/react'
import { consultationsService } from '../../services/consultationsService'
import { availabilityService } from '../../services/availabilityService'
import { paymentsService } from '../../services/paymentsService'
import { toast } from '../../components/Toast'
import { inicialesDe } from '../../lib/format'
import {
  DEFAULT_SLOT_DURATION_MINUTES, ACTIVE_CONSULTATION_STATUSES, buildTimeSlots,
  relojBuenosAires, fechaISOBuenosAires, horaHHMMBuenosAires, horaMinimaParaHoy, buildDateOptions,
} from '../../lib/agendaTurnos'

/**
 * "¿Tuviste un problema?" — consulta que quedó a revisar (migración 259).
 *
 * La base pasa a `under_review` una videoconsulta en la que paciente y
 * profesional estuvieron juntos menos de 2 minutos. Acá el paciente contesta:
 *   · "No, estuvo bien" → la consulta queda completada.
 *   · "Sí, reprogramar" → elige otro horario con el mismo profesional; el turno
 *     vuelve a confirmado con el mismo pago (no se cobra de nuevo).
 * Todo lo decide el servidor (`responder_revision_consulta`,
 * `reprogramar_consulta_en_revision`). El mail trae `?respuesta=` con la
 * opción que eligió ahí.
 */
export default function ConsultationRevision() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const [c, setC] = useState(null)
  const [cargando, setCargando] = useState(true)
  const [enviando, setEnviando] = useState(false)
  const [schedule, setSchedule] = useState([])
  const [agendaCargada, setAgendaCargada] = useState(false)
  const [agendaFallo, setAgendaFallo] = useState(false)
  const [ocupadas, setOcupadas] = useState([])
  const [slotMin, setSlotMin] = useState(DEFAULT_SLOT_DURATION_MINUTES)
  const [fecha, setFecha] = useState('')
  const [hora, setHora] = useState(null)
  const autoRef = useRef(false)

  const cargar = () => consultationsService.getById(id).then(setC)

  useEffect(() => {
    cargar().catch(() => toast.error('No se pudo cargar la consulta')).finally(() => setCargando(false))
    paymentsService.getPlatformSettings().then(s => { if (s?.slotDurationMinutes) setSlotMin(s.slotDurationMinutes) }).catch(() => {})
  }, [id])

  const quiereReprogramar = c?.status === 'under_review' && c?.revisionRespuesta === 'reprogramar'
  // Una inmediata no tiene agenda: "tuve un problema" lo resuelve el equipo.
  const inmediata = Boolean(c?.isOnDemand)

  useEffect(() => {
    if (!quiereReprogramar || inmediata || !c?.professionalId) return
    Promise.all([
      availabilityService.getSchedule(c.professionalId),
      consultationsService.getByProfessional(c.professionalId).catch(() => []),
    ]).then(([s, cs]) => { setSchedule(s ?? []); setOcupadas(cs); setAgendaCargada(true) }).catch(() => setAgendaFallo(true))
  }, [quiereReprogramar, c?.professionalId])

  const responder = async (respuesta) => {
    if (enviando) return
    setEnviando(true)
    try {
      await consultationsService.responderRevision(id, respuesta)
      await cargar()
    } catch (e) {
      toast.error(e?.message || 'No pudimos guardar tu respuesta. Probá de nuevo.')
    } finally {
      setEnviando(false)
    }
  }

  // Desde el mail, "Sí, reprogramar" se aplica solo (sólo abre el selector de
  // horario, no decide nada). "No, estuvo bien" completa la consulta y no se
  // deshace: ése pide el toque en la pantalla.
  useEffect(() => {
    const r = params.get('respuesta')
    if (autoRef.current || !c || c.status !== 'under_review' || c.revisionRespuesta) return
    if (r === 'reprogramar') { autoRef.current = true; responder(r) }
  }, [c])

  useEffect(() => {
    if (c?.status === 'confirmed' && c?.revisionRespuesta === 'reprogramar') navigate(`/paciente/turno-confirmado/${id}`, { replace: true })
  }, [c?.status, c?.revisionRespuesta])

  const fechas = useMemo(() => buildDateOptions(14), [])
  // Sólo con la agenda leída de verdad: un error de red no es "no hay horarios".
  const sinHorarios = agendaCargada && !agendaFallo && quiereReprogramar && !inmediata
    && !fechas.some(d => buildTimeSlots(
      schedule.filter(e => e.dayOfWeek === d.dayOfWeek),
      new Set(ocupadas.filter(o => ACTIVE_CONSULTATION_STATUSES.includes(o.status) && o.scheduledAt && o.id !== id)
        .map(o => relojBuenosAires(new Date(o.scheduledAt).getTime()))
        .filter(x => fechaISOBuenosAires(x) === d.value).map(x => horaHHMMBuenosAires(x))),
      slotMin, horaMinimaParaHoy(d.value)).length)
  // "Te vamos a escribir para coordinar": que el equipo se entere (lo decide la base, una vez).
  useEffect(() => { if (sinHorarios) consultationsService.avisarSinHorarios(id).catch(() => {}) }, [sinHorarios, id])
  const dias = new Set(schedule.map(e => e.dayOfWeek))
  const fechasConAgenda = fechas.filter(d => dias.has(d.dayOfWeek))
  const horas = useMemo(() => {
    if (!fecha) return []
    const dow = new Date(fecha + 'T12:00:00Z').getUTCDay()
    const tomadas = new Set(ocupadas
      .filter(o => ACTIVE_CONSULTATION_STATUSES.includes(o.status) && o.scheduledAt && o.id !== id)
      .map(o => relojBuenosAires(new Date(o.scheduledAt).getTime()))
      .filter(d => fechaISOBuenosAires(d) === fecha)
      .map(d => horaHHMMBuenosAires(d)))
    return buildTimeSlots(schedule.filter(e => e.dayOfWeek === dow), tomadas, slotMin, horaMinimaParaHoy(fecha))
  }, [fecha, schedule, ocupadas, slotMin])

  const reprogramar = async () => {
    if (!fecha || !hora || enviando) return
    setEnviando(true)
    try {
      await consultationsService.reprogramarRevision(id, new Date(`${fecha}T${hora.startTime.slice(0, 5)}:00-03:00`).toISOString())
      navigate(`/paciente/turno-confirmado/${id}`, { replace: true })
    } catch (e) {
      toast.error(e?.message || 'No pudimos reprogramar. Probá de nuevo.')
      setHora(null)
      consultationsService.getByProfessional(c.professionalId).then(setOcupadas).catch(() => {})
    } finally {
      setEnviando(false)
    }
  }

  const pro = c?.professional?.fullName ?? 'tu profesional'
  const Encabezado = () => (
    <div className="flex items-center gap-3">
      <span className="w-10 h-10 rounded-full bg-brand-muted text-brand text-[13px] flex items-center justify-center overflow-hidden">
        {c?.professional?.avatarUrl ? <img src={c.professional.avatarUrl} alt="" className="w-full h-full object-cover" /> : inicialesDe(pro)}
      </span>
      <span className="text-[15px] text-text-primary">{pro}</span>
    </div>
  )

  let contenido
  if (cargando) {
    contenido = <div className="w-8 h-8 border-2 border-brand/30 border-t-brand rounded-full animate-spin mx-auto mt-24" />
  } else if (!c) {
    contenido = <p className="text-text-secondary mt-24 text-center">No encontramos esta consulta.</p>
  } else if (c.status === 'confirmed' && c.revisionRespuesta === 'reprogramar') {
    contenido = null // el efecto de arriba lo lleva al turno nuevo
  } else if (c.status !== 'under_review') {
    contenido = (
      <div className="flex flex-col items-center text-center gap-4 mt-20">
        <CheckCircle className="w-12 h-12 text-brand" weight="fill" />
        <h1 className="font-serif font-light text-[28px] leading-tight text-text-primary">¡Gracias por contarnos!</h1>
        <button onClick={() => navigate('/paciente/dashboard')} className="mt-4 px-8 py-4 rounded-full bg-brand text-white text-[16px] hover:bg-brand-hover">
          Ir al inicio
        </button>
      </div>
    )
  } else if (quiereReprogramar && inmediata) {
    contenido = (
      <div className="flex flex-col items-center text-center gap-4 mt-20">
        <CheckCircle className="w-12 h-12 text-brand" weight="fill" />
        <h1 className="font-serif font-light text-[28px] leading-tight text-text-primary">Gracias por avisarnos</h1>
        <p className="text-[15px] text-text-secondary">Te vamos a escribir para resolverlo, sin volver a pagar.</p>
      </div>
    )
  } else if (!quiereReprogramar) {
    contenido = (
      <div className="flex flex-col gap-6 mt-10">
        <Encabezado />
        <div>
          <h1 className="font-serif font-light text-[30px] leading-[1.1] text-text-primary">¿Tuviste un problema?</h1>
          <p className="mt-2 text-[15px] text-text-secondary leading-relaxed">
            {inmediata
              ? 'La consulta terminó muy rápido. Contanos y lo resolvemos, sin volver a pagar.'
              : `La consulta terminó muy rápido. Si necesitás, la reprogramamos con ${pro}, sin volver a pagar.`}
          </p>
        </div>
        <div className="flex flex-col gap-2 mt-2">
          <button disabled={enviando} onClick={() => responder('reprogramar')} className="w-full py-4 rounded-full bg-brand text-white text-[16px] hover:bg-brand-hover disabled:opacity-60">
            {inmediata ? 'Sí, tuve un problema' : 'Sí, reprogramar'}
          </button>
          <button disabled={enviando} onClick={() => responder('estuvo_bien')} className="w-full py-3 text-[15px] text-text-primary disabled:opacity-60">
            No, estuvo bien
          </button>
        </div>
      </div>
    )
  } else {
    contenido = (
      <div className="flex flex-col gap-6 mt-8">
        <Encabezado />
        <h1 className="font-serif font-light text-[28px] leading-[1.1] text-text-primary">Elegí otro horario</h1>
        {sinHorarios && (
          <p className="text-[14px] text-text-secondary">No hay horarios en las próximas dos semanas. Te vamos a escribir para coordinar.</p>
        )}
        {!agendaCargada && !agendaFallo && (
          <p className="text-[14px] text-text-secondary">Buscando horarios…</p>
        )}
        {agendaFallo && (
          <p className="text-[14px] text-text-secondary">No pudimos cargar los horarios. Revisá tu conexión y volvé a entrar.</p>
        )}
        <div className="flex gap-2 overflow-x-auto -mx-4 px-4 pb-1">
          {fechasConAgenda.map(d => (
            <button key={d.value} onClick={() => { setFecha(d.value); setHora(null) }}
              className={`shrink-0 w-16 py-3 rounded-2xl flex flex-col items-center ${fecha === d.value ? 'bg-brand text-white' : 'bg-bg-secondary text-text-primary'}`}>
              <span className="text-[12px]">{d.encabezado}</span>
              <span className="text-[20px] leading-tight">{d.diaDelMes}</span>
              <span className="text-[12px]">{d.mesCorto}</span>
            </button>
          ))}
        </div>
        {fecha && (horas.length === 0
          ? <p className="text-[14px] text-text-secondary">Ese día ya no tiene horarios libres.</p>
          : (
            <div className="grid grid-cols-4 gap-2">
              {horas.map(h => (
                <button key={h.id} onClick={() => setHora(h)}
                  className={`py-3 rounded-full text-[14px] ${hora?.id === h.id ? 'bg-brand text-white' : 'bg-bg-secondary text-text-primary'}`}>
                  {h.startTime.slice(0, 5)}
                </button>
              ))}
            </div>
          ))}
        <button disabled={!hora || enviando} onClick={reprogramar}
          className="w-full py-4 rounded-full bg-brand text-white text-[16px] hover:bg-brand-hover disabled:opacity-40 mt-2">
          Confirmar horario
        </button>
      </div>
    )
  }

  return (
    <div className="absolute inset-0 overflow-y-auto bg-bg-primary">
      <div className="max-w-md mx-auto px-4 pt-6 sm:pt-8 pb-32">
        <button onClick={() => navigate('/paciente/dashboard')} className="w-10 h-10 -ml-2 flex items-center justify-center text-text-primary" aria-label="Volver">
          <ArrowLeft className="w-5 h-5" />
        </button>
        {contenido}
      </div>
    </div>
  )
}
