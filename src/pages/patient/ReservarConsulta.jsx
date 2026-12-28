import { useState, useEffect, useRef, useMemo } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  ArrowLeft, VideoCamera, MapPin, Star, CaretRight, Check,
  CircleNotch, PawPrint, Plus, CalendarBlank,
} from '@phosphor-icons/react'
import { professionalService } from '../../services/professionalService'
import { availabilityService } from '../../services/availabilityService'
import { consultationsService } from '../../services/consultationsService'
import { paymentsService } from '../../services/paymentsService'
import { petsService } from '../../services/petsService'
import { derivacionesService } from '../../services/derivacionesService'
import { useVerticales } from '../../hooks/useVerticales'
import { useGrupoFamiliar } from '../../hooks/useGrupoFamiliar'
import SelectorParaQuien from '../../components/patient/SelectorParaQuien'
import { useEspecialidades } from '../../hooks/useEspecialidades'
import { toast } from '../../components/Toast'
import { track } from '../../utils/analytics'
import { inicialesDe } from '../../lib/format'
import { CabeceraProfesional, TarjetaTurno, especialidadLegible, pesos } from '../../components/payment/FichaDeTurno'
import { ofreceModalidad } from '../../lib/modalidad'

// Verticals that trigger the clinica auto-match flow
const SPECIES = ['Perro', 'Gato', 'Conejo', 'Ave', 'Otro']

import {
  DEFAULT_SLOT_DURATION_MINUTES, ACTIVE_CONSULTATION_STATUSES, buildTimeSlots,
  relojBuenosAires, fechaISOBuenosAires, horaHHMMBuenosAires, horaMinimaParaHoy,
  buildDateOptions, resumenDeAgenda, horasHasta,
} from '../../lib/agendaTurnos'

function fmtTime(t) {
  return t ? t.slice(0, 5) : ''
}

/**
 * Barra de acción fija al pie del paso.
 *
 * Va `sticky bottom-0` DENTRO del contenedor que scrollea (el mismo truco que
 * ya usa el header arriba): el botón se ve desde que entrás al paso, sin tener
 * que scrollear hasta el final de la lista de profesionales o de horarios. Se
 * renderiza siempre, deshabilitado hasta que haya algo elegido — así el
 * paciente ve qué le falta hacer en vez de preguntarse dónde está el botón.
 */
function BarraContinuar({ label, onClick, disabled, hint, className = '' }) {
  return (
    <div className={`sticky bottom-0 -mx-4 px-4 pt-3 pb-4 bg-bg-primary/95 backdrop-blur-sm border-t border-border-default ${className}`}>
      {hint && disabled && (
        <p className="text-[12px] text-text-tertiary text-center mb-2">{hint}</p>
      )}
      <button
        onClick={onClick}
        disabled={disabled}
        className="w-full py-4 rounded-full font-semibold text-[15px] text-white bg-brand hover:bg-brand-hover disabled:bg-border-default disabled:text-text-tertiary transition-colors"
      >
        {label}
      </button>
    </div>
  )
}

// ── Step sequence logic ───────────────────────────────────────
// `para` = "¿Para quién es la consulta?" (grupo familiar, migración 181). Sólo
// aparece si el paciente tiene familiares y no vino ya con uno elegido
// (`?para=` desde la tarjeta del familiar). Veterinaria tiene su propio paso.
function getSteps(verticalId, skipPro, conPara) {
  const base = verticalId === 'veterinaria'
    ? ['vertical', 'modality', 'pet', 'professional', 'datetime', 'confirm']
    : ['vertical', 'modality', ...(conPara ? ['para'] : []), 'professional', 'datetime', 'confirm']
  return skipPro ? base.filter(s => s !== 'professional') : base
}

// ── Normalise a raw professionalService row into a lean card object ──────────
function normalizeProCard(raw, modality = null) {
  // El precio sale de la regla de modalidad (`lib/modalidad.js`): el presencial
  // NUNCA cae al de video ni al `sessionPrice`.
  const priceVideo      = ofreceModalidad(raw, 'virtual').precio
  const pricePresencial = ofreceModalidad(raw, 'presencial').precio
  const price = modality === 'virtual'
    ? priceVideo
    : modality === 'presencial'
      ? pricePresencial
      : null
  return {
    id:              raw.userId,
    name:            raw.profiles?.fullName || 'Profesional',
    avatarUrl:       raw.profiles?.avatarUrl || null,
    specialty:       raw.specialty || '',
    rating:          Number(raw.averageRating ?? 0),
    reviews:         Number(raw.totalReviews ?? 0),
    price,
    priceVideo,
    pricePresencial,
    mpConnected:     raw.mpConnected !== false,
    // La fila entera, para poder preguntar "¿ofrece esta modalidad?" cuando el
    // paciente elige la modalidad DESPUÉS de haber llegado con un `?proId=`.
    raw,
  }
}

// ── Component ─────────────────────────────────────────────────
// "2026-12-26" → "viernes 26/12". La fecha del turno es local (sin hora), por
// eso se arma con año/mes/día y no con new Date(string), que la leería en UTC.
function fechaLegible(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '')
  if (!m) return iso || '—'
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return `${d.toLocaleDateString('es-AR', { weekday: 'long' })} ${m[3]}/${m[2]}`
}

export default function ReservarConsulta({ profile }) {
  // Habilitación de cada vertical: sale de `vertical_settings`, no del código.
  const { verticales: VERTICALS } = useVerticales()
  const { porSlug, porVertical } = useEspecialidades()

  const navigate      = useNavigate()
  const [searchParams] = useSearchParams()

  const paramVerticalId = searchParams.get('vertical')
  const paramProId      = searchParams.get('proId')
  // 'virtual' | 'presencial'. Cualquier otro valor (incl. 'video', del buscador
  // viejo) se normaliza o se descarta: la modalidad nunca se deduce por descarte.
  const paramModalityRaw = searchParams.get('modality')
  const paramModality   = paramModalityRaw === 'video' ? 'virtual'
    : (paramModalityRaw === 'virtual' || paramModalityRaw === 'presencial') ? paramModalityRaw : null
  // `?para=<familiarId>` — viene de la tarjeta del familiar en el perfil.
  const paramPara       = searchParams.get('para')
  // `?fecha=YYYY-MM-DD&hora=HH:MM` — el horario que el paciente ya tocó en el
  // perfil del profesional (2026-11-25). Con eso (y `proId` + `modality`) el
  // wizard va derecho al resumen. Viajan en la URL a propósito: si recarga,
  // el turno elegido sigue ahí.
  const paramFecha      = searchParams.get('fecha')
  const paramHora       = searchParams.get('hora')
  const conTurnoPrecargado = !!(paramProId && paramModality && paramFecha && paramHora)
  // `?derivacion=<id>` (+ `&especialidad=<slug>`) — viene de la pantalla de la
  // derivación. El turno se crea con `derivacion_id` y la base valida que el
  // profesional sea el destino (o de esa vertical / especialidad).
  const paramDerivacionId = searchParams.get('derivacion')
  const paramEspecialidad = searchParams.get('especialidad')
  // `?excluir=<userId>` — el profesional que rechazó la derivación: no se le ofrece.
  const paramExcluir = searchParams.get('excluir')
  const [derivacion, setDerivacion] = useState(null)
  useEffect(() => {
    if (!paramDerivacionId) return
    derivacionesService.getById(paramDerivacionId)
      .then(setDerivacion)
      .catch(() => {}) // aditivo: el banner no es necesario para reservar
  }, [paramDerivacionId])

  // ── State ─────────────────────────────────────────────────
  const [selectedVertical, setSelectedVertical] = useState(
    () => VERTICALS.find(v => v.id === paramVerticalId && !v.comingSoon) || null
  )
  const [step, setStep] = useState(() => {
    const hasVert = paramVerticalId && !VERTICALS.find(v => v.id === paramVerticalId)?.comingSoon
    if (!hasVert) return 'vertical'
    if (conTurnoPrecargado) return paramVerticalId === 'veterinaria' ? 'pet' : 'confirm'
    if (paramModality && paramProId) return 'datetime'
    if (paramModality) return 'professional'
    return 'modality'
  })

  // Los inicializadores de `useState` corren una sola vez, con los valores del
  // código. Si el super admin habilitó una vertical que en el código figura como
  // próximamente, entrar por URL a esa vertical no la preseleccionaba: cuando
  // llega la config hay que reintentar.
  useEffect(() => {
    if (selectedVertical || !paramVerticalId) return
    const v = VERTICALS.find(x => x.id === paramVerticalId && !x.comingSoon)
    if (v) { setSelectedVertical(v); setStep(s => (s === 'vertical' ? 'modality' : s)) }
  }, [VERTICALS, paramVerticalId, selectedVertical])

  const [modality, setModality] = useState(paramModality || null) // 'virtual' | 'presencial'
  // Mascota elegida de la lista guardada (tabla `pets`, migración 172) — antes
  // se tipeaba nombre/especie a mano en cada turno. petName/petSpecies se
  // siguen derivando del pet elegido: son las que lee `consultations` y las
  // pantallas ya construidas alrededor de esas dos columnas.
  const [pets, setPets]                 = useState([])
  const [loadingPets, setLoadingPets]   = useState(false)
  const [selectedPet, setSelectedPet]   = useState(null)
  const [showAddPet, setShowAddPet]     = useState(false)
  const [savingPet, setSavingPet]       = useState(false)
  const [newPet, setNewPet]             = useState({ nombre: '', especie: 'Perro' })
  const petName    = selectedPet?.nombre ?? ''
  const petSpecies = selectedPet?.especie ?? ''

  const loadPets = async () => {
    if (!profile?.id) return
    setLoadingPets(true)
    try {
      const lista = await petsService.listForOwner(profile.id)
      setPets(lista)
      // Si sólo tiene una mascota, se preselecciona para no obligar un tap de más.
      if (lista.length === 1) setSelectedPet(lista[0])
    } catch {
      toast.error('No pudimos cargar tus mascotas')
    } finally {
      setLoadingPets(false)
    }
  }

  useEffect(() => {
    if (step === 'pet') loadPets()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step])

  const saveNewPet = async () => {
    if (!newPet.nombre.trim() || savingPet) return
    setSavingPet(true)
    try {
      const created = await petsService.create(profile.id, { nombre: newPet.nombre.trim(), especie: newPet.especie.toLowerCase() })
      setPets(prev => [created, ...prev])
      setSelectedPet(created)
      setShowAddPet(false)
      setNewPet({ nombre: '', especie: 'Perro' })
      toast.success('Mascota agregada')
    } catch (err) {
      toast.error(err?.message || 'No pudimos guardar la mascota')
    } finally {
      setSavingPet(false)
    }
  }

  // Para quién es la consulta: el propio paciente o un familiar suyo.
  const { familiares } = useGrupoFamiliar(profile?.id)
  const [paraId, setParaId]             = useState(paramPara || null)
  const [paraNombre, setParaNombre]     = useState(null)
  useEffect(() => {
    if (!paramPara || paraNombre) return
    const f = familiares.find(x => x.familiarId === paramPara)
    if (f) setParaNombre(f.familiar?.fullName || f.fullName)
  }, [familiares, paramPara, paraNombre])
  const [professionals, setProfessionals] = useState([])
  const [loadingPros, setLoadingPros]   = useState(false)
  const [selectedPro, setSelectedPro]   = useState(null)
  const [paramProLoading, setParamProLoading] = useState(!!paramProId)
  const [schedule, setSchedule]         = useState([])
  const [loadingSchedule, setLoadingSchedule] = useState(false)
  const [existingConsultations, setExistingConsultations] = useState([])
  const [selectedDate, setSelectedDate] = useState('')
  const [selectedFranja, setSelectedFranja] = useState(null)
  const [slotDurationMinutes, setSlotDurationMinutes] = useState(DEFAULT_SLOT_DURATION_MINUTES)
  // De qué profesional es la agenda cargada: sin esto, en el mismo render en que
  // cambia `selectedPro` la agenda vacía del anterior parece "sin franjas".
  const [scheduleFor, setScheduleFor] = useState(null)
  // Analítica del embudo (Hyppo, 2026-11-11): una vez por profesional+modalidad.
  const slotsViewFired = useRef(null)
  const preselectFired = useRef(false)

  const bookingStartFired = useRef(false)

  // Se calcula al montar, no al importar el módulo: una pestaña abierta desde
  // ayer seguía llamando "Hoy" a ayer.
  const fechasDelWizard = useMemo(() => buildDateOptions(14), [])

  // Duración del slot configurable desde /super-admin/settings. Se pide una
  // sola vez al montar — no cambia mientras el paciente arma la reserva, y
  // así no hay que revalidar `selectedFranja` a mitad de wizard si alguien
  // toca la config server-side en ese momento.
  useEffect(() => {
    paymentsService.getPlatformSettings()
      .then(s => { if (s?.slotDurationMinutes) setSlotDurationMinutes(s.slotDurationMinutes) })
      .catch(() => {}) // silencioso — se queda con el default de 15
  }, [])

  // Con una derivación el turno es del paciente derivado: no se pregunta para quién.
  const conPara = familiares.length > 0 && !paramPara && !paramDerivacionId
  const steps = getSteps(selectedVertical?.id, !!paramProId, conPara)

  // Derived — datetime step
  const scheduledDays  = new Set(schedule.map(e => e.dayOfWeek))
  const availableDates = fechasDelWizard.filter(d => scheduledDays.has(d.dayOfWeek))
  // `selectedDate` ya es una fecha de Buenos Aires; se lee al mediodía UTC para
  // que ningún huso la corra de día al calcular el día de la semana.
  const selectedDow    = selectedDate ? new Date(selectedDate + 'T12:00:00Z').getUTCDay() : -1
  const franjas        = schedule.filter(e => e.dayOfWeek === selectedDow)
  const bookedTimesForDate = new Set(
    existingConsultations
      .filter(c => ACTIVE_CONSULTATION_STATUSES.includes(c.status) && c.scheduledAt)
      // Los turnos ya tomados también se leen en hora de Buenos Aires: con el
      // huso del dispositivo, un turno de las 10:00 se comparaba contra la
      // grilla como otra hora y el slot ocupado volvía a ofrecerse.
      .map(c => relojBuenosAires(new Date(c.scheduledAt).getTime()))
      .filter(d => fechaISOBuenosAires(d) === selectedDate)
      .map(d => horaHHMMBuenosAires(d))
  )
  const timeSlots = selectedDate
    ? buildTimeSlots(franjas, bookedTimesForDate, slotDurationMinutes, horaMinimaParaHoy(selectedDate))
    : []

  // ── Booking wizard start — fire once a vertical is known ──
  useEffect(() => {
    if (selectedVertical && !bookingStartFired.current) {
      bookingStartFired.current = true
      track('booking_start', { vertical: selectedVertical.id, flow: 'paciente' })
    }
  }, [selectedVertical])

  // ── Pre-load pro when coming from a marker / sheet / perfil ────────
  //
  // `paramProLoading` existe por una carrera real: el paciente puede elegir
  // modalidad antes de que resuelva este fetch, y si ahí `selectedPro` todavía
  // es null el wizard lo mandaba a buscar otro profesional (virtual) o a la
  // lista (presencial), tirando a la basura el que había elegido.
  useEffect(() => {
    if (!paramProId) return
    setParamProLoading(true)
    professionalService.search({})
      .then(data => {
        const match = data.find(p => p.userId === paramProId)
        if (match) setSelectedPro(normalizeProCard(match, modality))
      })
      .catch(() => {})
      .finally(() => setParamProLoading(false))
  }, [paramProId])

  // ── Load professionals when entering that step ────────────
  useEffect(() => {
    if (step !== 'professional' || !selectedVertical) return
    const deLaVertical = porVertical[selectedVertical.id] || []
    // Derivación a una especialidad puntual: sólo se ofrecen los de esa.
    const slugs = paramEspecialidad && deLaVertical.includes(paramEspecialidad) ? [paramEspecialidad] : deLaVertical
    if (!slugs.length) {
      setProfessionals([])
      // Con el catálogo de especialidades todavía sin cargar, `slugs` viene
      // vacío un instante: eso no es "no hay profesionales".
      if (Object.keys(porVertical).length) trackProsView([])
      return
    }
    setLoadingPros(true)
    professionalService.search({})
      // Se filtra por Mercado Pago conectado: sin eso el turno no se puede
      // pagar en ninguna de las dos modalidades, así que ofrecerlo es mandar al
      // paciente a un callejón sin salida — `handleConfirm` lo frena recién al
      // final, después de que eligió profesional, día y hora. Es el mismo
      // criterio que ya aplicaba el auto-match de videoconsulta.
      .then(data => {
        const lista = data
          .filter(p => slugs.includes(p.specialty) && p.mpConnected !== false && p.userId !== paramExcluir)
          // Presencial sólo con quien atiende presencial, con precio presencial y
          // con consultorio con número; virtual, con quien tiene precio de video.
          .filter(p => ofreceModalidad(p, modality).ok)
          .map(p => normalizeProCard(p, modality))
        setProfessionals(lista)
        trackProsView(lista)
      })
      .catch(() => setProfessionals([]))
      .finally(() => setLoadingPros(false))
  }, [step, selectedVertical, porVertical])

  // ── Pre-fetch schedule + existing bookings whenever a pro is selected ────
  useEffect(() => {
    if (!selectedPro) return
    setLoadingSchedule(true)
    setSchedule([])
    setExistingConsultations([])
    setSelectedDate('')
    setSelectedFranja(null)
    Promise.all([
      availabilityService.getSchedule(selectedPro.id),
      consultationsService.getByProfessional(selectedPro.id).catch(() => []),
    ])
      .then(([sched, cons]) => { setSchedule(sched); setExistingConsultations(cons); setScheduleFor(selectedPro.id) })
      // Si la agenda no carga, queda "cargada" vacía: así la precarga del perfil
      // resuelve (en 'fallo') en vez de dejar el resumen girando para siempre.
      .catch(() => { setSchedule([]); setExistingConsultations([]); setScheduleFor(selectedPro.id) })
      .finally(() => setLoadingSchedule(false))
  }, [selectedPro?.id])

  // ── Horario precargado desde el perfil (`?fecha=&hora=`) ──────────────────
  // Se aplica una sola vez, cuando ya llegó la agenda de ESE profesional, y se
  // valida contra la misma grilla del paso de fecha: si en el medio alguien
  // tomó ese turno, se avisa y se vuelve a elegir — nunca se reserva a ciegas.
  // 'pendiente' → 'ok' | 'fallo'. Sin horario precargado queda en null.
  const [precarga, setPrecarga] = useState(conTurnoPrecargado ? 'pendiente' : null)
  useEffect(() => {
    if (precarga !== 'pendiente') return
    if (!paramProLoading && !selectedPro) {
      setPrecarga('fallo')
      setStep(s => (s === 'confirm' ? 'datetime' : s))
      return
    }
    if (!selectedPro || loadingSchedule || scheduleFor !== selectedPro.id) return
    const dow = new Date(paramFecha + 'T12:00:00Z').getUTCDay()
    const tomados = new Set(
      existingConsultations
        .filter(c => ACTIVE_CONSULTATION_STATUSES.includes(c.status) && c.scheduledAt)
        .map(c => relojBuenosAires(new Date(c.scheduledAt).getTime()))
        .filter(d => fechaISOBuenosAires(d) === paramFecha)
        .map(d => horaHHMMBuenosAires(d)),
    )
    const libres = buildTimeSlots(schedule.filter(e => e.dayOfWeek === dow), tomados, slotDurationMinutes, horaMinimaParaHoy(paramFecha))
    // Una fecha fuera de las dos semanas del wizard (pasada, o recargada al día
    // siguiente) no vale aunque la hora calce en la grilla de ese día.
    const fechaValida = fechasDelWizard.some(d => d.value === paramFecha)
    const slot = fechaValida ? libres.find(s => s.startTime.slice(0, 5) === paramHora) : null
    if (fechaValida) setSelectedDate(paramFecha)
    if (slot) {
      setSelectedFranja(slot)
      setPrecarga('ok')
    } else {
      setPrecarga('fallo')
      toast.info('Ese horario ya no está libre. Elegí otro.')
      setStep(s => (s === 'confirm' ? 'datetime' : s))
    }
  }, [precarga, paramProLoading, selectedPro, loadingSchedule, scheduleFor, schedule, existingConsultations, slotDurationMinutes, paramFecha, paramHora, fechasDelWizard])

  // Paso siguiente una vez que el profesional ya está elegido: con un horario
  // precargado que sigue libre, el resumen; si no, la fecha.
  const pasoConPro = () => (conTurnoPrecargado && precarga !== 'fallo' ? 'confirm' : 'datetime')

  // Con grupo familiar, "¿para quién?" se pregunta igual aunque se haya entrado
  // directo al resumen desde el perfil (los familiares llegan después del primer render).
  const paraPreguntado = useRef(false)
  // Se cambió la modalidad desde el resumen: al elegirla se vuelve al resumen.
  const volverAlResumen = useRef(false)
  useEffect(() => {
    if (step === 'para') { paraPreguntado.current = true; return }
    // Veterinaria no pregunta para quién (es la mascota).
    if (step === 'confirm' && conTurnoPrecargado && conPara && paramVerticalId !== 'veterinaria' && !paraPreguntado.current) setStep('para')
  }, [step, conTurnoPrecargado, conPara, paramVerticalId])

  // ── Analítica del embudo de reserva (Hyppo, 2026-11-11) ──────────────────
  // Sin especialidad ni vertical (el filtro de salud de Customer.io las tira y
  // el de GTM también): sólo ids, precios, modalidad y conteos.
  const trackProsView = (lista) => {
    const precios = lista.map(p => p.price).filter(n => typeof n === 'number')
    track('booking_pros_view', {
      pros_count: lista.length,
      modality,
      price_min: precios.length ? Math.min(...precios) : null,
      price_max: precios.length ? Math.max(...precios) : null,
      empty: lista.length === 0,
      flow: 'paciente',
    })
    if (lista.length === 0) {
      track('booking_no_availability', {
        empty_state: modality === 'presencial' ? 'no_pros_presencial' : 'no_pros',
        modality,
        flow: 'paciente',
      })
    }
  }

  // Al perfil con la modalidad ya elegida (así abre mostrando los horarios) y
  // con lo que el turno tiene que seguir llevando: familiar y derivación.
  const verPerfil = (pro) => {
    const q = new URLSearchParams({ ...(modality ? { modalidad: modality } : {}) })
    if (paraId && paraId !== profile?.id) q.set('para', paraId)
    if (paramDerivacionId) q.set('derivacion', paramDerivacionId)
    if (paramEspecialidad) q.set('especialidad', paramEspecialidad)
    const qs = q.toString()
    navigate(`/paciente/profesional/${pro.id}${qs ? `?${qs}` : ''}`)
  }

  const elegirPro = (pro) => {
    setSelectedPro(pro)
    track('booking_pro_select', { professional_id: pro.id, price: pro.price, modality, source: 'list', flow: 'paciente' })
  }

  // El profesional que vino elegido (`?proId=`): se cuenta cuando ya se sabe la
  // modalidad, que es la que define el precio.
  useEffect(() => {
    if (!paramProId || !selectedPro || !modality || preselectFired.current) return
    preselectFired.current = true
    const precio = modality === 'presencial' ? selectedPro.pricePresencial : selectedPro.priceVideo
    track('booking_pro_select', { professional_id: selectedPro.id, price: precio ?? null, modality, source: 'preselected', flow: 'paciente' })
  }, [paramProId, selectedPro, modality])

  // Lo que ve el paciente en el paso de fecha, una vez por profesional+modalidad.
  useEffect(() => {
    if (step !== 'datetime' || !selectedPro || !modality || loadingSchedule || scheduleFor !== selectedPro.id) return
    const clave = `${selectedPro.id}|${modality}`
    if (slotsViewFired.current === clave) return
    slotsViewFired.current = clave
    const precio = modality === 'presencial' ? selectedPro.pricePresencial : selectedPro.priceVideo
    const r = resumenDeAgenda({ schedule, consultations: existingConsultations, slotMinutes: slotDurationMinutes })
    track('booking_slots_view', {
      professional_id: selectedPro.id,
      modality,
      price: precio ?? null,
      days_available: r.daysAvailable,
      slots_total: r.slotsTotal,
      first_slot_date: r.firstSlotDate,
      hours_until_first_slot: r.hoursUntilFirstSlot,
      flow: 'paciente',
    })
    if (schedule.length === 0 || r.slotsTotal === 0) {
      track('booking_no_availability', {
        empty_state: schedule.length === 0 ? 'no_schedule' : 'no_dates_14d',
        modality,
        professional_id: selectedPro.id,
        flow: 'paciente',
      })
    }
  }, [step, selectedPro, modality, loadingSchedule, scheduleFor, schedule, existingConsultations, slotDurationMinutes])

  const elegirFecha = (fecha) => {
    setSelectedDate(fecha)
    setSelectedFranja(null)
    // Mismo cálculo que la grilla de abajo, para el día recién elegido.
    const dow = new Date(fecha + 'T12:00:00Z').getUTCDay()
    const tomados = new Set(
      existingConsultations
        .filter(c => ACTIVE_CONSULTATION_STATUSES.includes(c.status) && c.scheduledAt)
        .map(c => relojBuenosAires(new Date(c.scheduledAt).getTime()))
        .filter(d => fechaISOBuenosAires(d) === fecha)
        .map(d => horaHHMMBuenosAires(d)),
    )
    const libres = buildTimeSlots(schedule.filter(e => e.dayOfWeek === dow), tomados, slotDurationMinutes, horaMinimaParaHoy(fecha))
    if (!libres.length && selectedPro) {
      track('booking_no_availability', { empty_state: 'no_slots_day', modality, professional_id: selectedPro.id, flow: 'paciente' })
    }
  }

  const elegirHorario = (slot) => {
    setSelectedFranja(slot)
    if (!selectedPro) return
    const precio = modality === 'presencial' ? selectedPro.pricePresencial : selectedPro.priceVideo
    track('booking_slot_select', {
      professional_id: selectedPro.id,
      price: precio ?? null,
      modality,
      slot_date: selectedDate,
      hours_until_slot: horasHasta(selectedDate, slot.startTime),
      flow: 'paciente',
    })
  }

  const goBack = () => {
    volverAlResumen.current = false
    const i = steps.indexOf(step)
    if (i <= 0) { navigate(-1); return }
    setStep(steps[i - 1])
  }

  // `verticalOverride` lets this run right after the user picks a vertical,
  // before the `selectedVertical` state update has committed — used by the
  // "modality already preselected" path below (see the vertical step button).
  const handleAfterModality = (verticalOverride) => {
    const vertical = verticalOverride || selectedVertical
    if (!vertical || !modality) return
    // "Cambiar modalidad" desde el resumen: el profesional y el horario ya
    // están elegidos, se vuelve al resumen con el precio de la nueva modalidad
    // (si el profesional no la ofrece, el resumen lo avisa y no deja pagar).
    if (volverAlResumen.current && selectedPro && selectedDate && selectedFranja) {
      volverAlResumen.current = false
      setStep('confirm')
      return
    }
    track('booking_mode_select', {
      mode: modality === 'virtual' ? 'videoconsulta' : modality,
      vertical: vertical.id,
      flow: 'paciente',
    })
    // Con un profesional ya elegido (marcador del mapa, perfil del profesional)
    // se saltea la lista y se va derecho a la fecha, en las DOS modalidades.
    if (vertical.id !== 'veterinaria' && conPara) {
      setStep('para')
      return
    }
    if (paramProId) {
      setStep(vertical.id === 'veterinaria' ? 'pet' : pasoConPro())
      return
    }
    /*
     * Las dos modalidades pasan por la lista de profesionales.
     *
     * La videoconsulta agendada caía en un auto-match (`searching` → `matched`)
     * que le sacaba al paciente las DOS decisiones del turno: elegía por él
     * —siempre `pros[0]`, el mismo todas las veces— y después iba derecho al
     * pago **sin `scheduledAt`**, o sea sin fecha ni hora. Un "agendar turno"
     * que no deja elegir ni con quién ni cuándo no es agendar un turno.
     *
     * El caso que el auto-match quería cubrir —"me da igual quién me atienda,
     * quiero ahora"— hoy tiene su propio flujo de verdad en
     * `/paciente/ondemand/:vertical`, con pool rotado y pre-autorización. Acá
     * sobraba y competía con él.
     */
    setStep(vertical.id === 'veterinaria' ? 'pet' : 'professional')
  }

  // Precio del turno según la modalidad elegida. NO se mezcla con
  // `vertical_settings.ondemand_price`, que es exclusivo de on-demand: un turno
  // agendado lo sigue cobrando el profesional a su precio.
  const precioDelTurno = () => (
    modality === 'presencial' ? (selectedPro?.pricePresencial ?? null)
      : modality === 'virtual' ? (selectedPro?.priceVideo ?? null)
        : null
  )

  // Un profesional que llegó con `?proId=` puede no ofrecer la modalidad elegida
  // (el paciente toca "Presencial" en el perfil de alguien que sólo atiende por
  // video). Se explica y no se lo deja seguir.
  const motivoProNoOfrece = selectedPro && modality && selectedPro.raw
    ? ofreceModalidad(selectedPro.raw, modality).motivo
    : null

  /**
   * Confirmar = ir a pagar, para las DOS modalidades.
   *
   * Antes esto se bifurcaba y ninguna de las dos ramas cobraba bien:
   *  - Presencial escribía la consulta directo con `paymentStatus:
   *    'pending_payment'` y mandaba al comprobante. El turno quedaba confirmado
   *    sin que el paciente pagara nunca.
   *  - Virtual rebotaba a `/paciente/consultas` con `state.autoBook` y un
   *    profesional de mentira (`name: 'Profesional'`, precios en null). Del otro
   *    lado el monto se calcula con esos precios, así que daba 0 y entraba por
   *    la rama de "cobro cero". Un turno pago que cobraba nada.
   *
   * Ahora las dos van a `/paciente/pago`, que ya tiene el camino real de Mercado
   * Pago (tarjeta guardada, Brick de tarjeta nueva, Healthy Credits) y crea la
   * consulta una sola vez. Sin `authorizeOnly`: la pre-autorización es de
   * on-demand, donde se retiene y se captura al terminar la consulta. Un turno
   * agendado se cobra al reservarlo.
   */
  const handleConfirm = () => {
    if (!selectedVertical || !selectedPro) return
    if (!modality) {
      toast.error('Elegí si la consulta es por videoconsulta o presencial.')
      return
    }
    if (motivoProNoOfrece) {
      toast.error(motivoProNoOfrece)
      return
    }
    if (!selectedPro.mpConnected) {
      toast.error('Este profesional todavía no puede cobrar por Healthier.')
      return
    }
    const price = precioDelTurno()
    if (price == null) {
      toast.error('Este profesional no tiene precio cargado para esta modalidad.')
      return
    }

    navigate('/paciente/pago', {
      state: {
        professionalId:     selectedPro.id,
        professionalName:   selectedPro.name,
        professionalAvatar: selectedPro.avatarUrl,
        specialty:          selectedPro.specialty,
        verticalId:         selectedVertical.id,
        modality,
        price,
        derivacionId:       paramDerivacionId || null,
        /*
         * 🔴 El turno se arma en la hora de **Buenos Aires**, no en la del
         * equipo del paciente.
         *
         * Los horarios de `professional_schedules` (09:00–19:00) son los del
         * consultorio del profesional, o sea hora argentina. Un
         * `new Date('2026-09-08T10:00')` sin offset la interpreta en la zona
         * del navegador: con el equipo en otro huso, el paciente elige las
         * 10:00 y la consulta se crea en otro horario, mientras las pantallas
         * que muestran (`BookingConfirmed`, `WaitingRoom`) fuerzan
         * `America/Argentina/Buenos_Aires` — así que ni siquiera coinciden
         * entre ellas.
         *
         * El offset va literal porque Argentina no tiene horario de verano
         * desde 2009: es UTC-3 todo el año.
         *
         * Encontrado el 2026-09-07 en el emulador de Android (que está en GMT):
         * elegir 10:00 llegaba al pago como 07:00. Arreglado primero en mobile
         * (`0058cfa`, misma línea).
         */
        scheduledAt: selectedDate && selectedFranja
          ? new Date(`${selectedDate}T${selectedFranja.startTime.slice(0, 5)}:00-03:00`).toISOString()
          : null,
        // La mascota se eligió en un paso propio del wizard; si no viaja hasta
        // acá, se pierde al crear la consulta del otro lado.
        petId:      selectedVertical.id === 'veterinaria' ? (selectedPet?.id || null) : null,
        petName:    selectedVertical.id === 'veterinaria' ? (petName || null)    : null,
        petSpecies: selectedVertical.id === 'veterinaria' ? (petSpecies || null) : null,
        // Grupo familiar: la consulta es del familiar; el que paga sigue siendo
        // quien está logueado.
        patientId:   selectedVertical.id !== 'veterinaria' && paraId && paraId !== profile?.id ? paraId : null,
        patientName: selectedVertical.id !== 'veterinaria' && paraId && paraId !== profile?.id ? paraNombre : null,
      },
    })
  }

  const modalityCTA = () => {
    if (!modality) return 'Continuar'
    if (selectedPro) {
      return modality === 'virtual'
        ? `Videoconsulta con ${selectedPro.name}`
        : `Buscar turnos con ${selectedPro.name}`
    }
    return 'Continuar'
  }

  const showProgress = true
  const currentStepIndex = steps.indexOf(step)

  // ── Render ─────────────────────────────────────────────────
  return (
    <div className="absolute inset-0 overflow-y-auto bg-bg-primary">
      {/* Header */}
      <div className="sticky top-0 z-20 bg-bg-primary/95 backdrop-blur-sm border-b border-border-default">
        <div className="flex items-center gap-3 px-4 py-4 max-w-lg mx-auto">
          <button
            onClick={goBack}
            className="w-9 h-9 rounded-full bg-bg-secondary border border-border-default flex items-center justify-center flex-shrink-0 hover:bg-gray-100 transition-colors"
          >
            <ArrowLeft className="w-5 h-5 text-text-primary" />
          </button>
          <h2 className="flex-1 text-center font-serif font-bold text-lg text-text-primary">
            Nueva consulta
          </h2>
          <div className="w-9" /> {/* spacer */}
        </div>

        {/* Progress bar */}
        {showProgress && (
          <div className="flex gap-1.5 px-4 pb-3 max-w-lg mx-auto">
            {steps.map((s, i) => (
              <div
                key={s}
                className={`flex-1 h-1 rounded-full transition-colors ${
                  i < currentStepIndex
                    ? 'bg-brand/50'
                    : i === currentStepIndex
                      ? 'bg-brand'
                      : 'bg-border-default'
                }`}
              />
            ))}
          </div>
        )}
      </div>

      <div className={`px-4 pt-6 max-w-lg mx-auto space-y-4 ${step === 'confirm' ? 'min-h-[calc(100dvh-8rem)] flex flex-col' : 'pb-32 py-6'}`}>

        {paramDerivacionId && (
          <div className="rounded-2xl bg-brand-tertiary/10 border border-brand-tertiary/30 px-4 py-3 text-sm text-text-primary">
            Turno por derivación{derivacion?.derivado?.fullName ? ` de ${derivacion.derivado.fullName}` : ''}
            {paramEspecialidad && porSlug[paramEspecialidad] ? ` · ${porSlug[paramEspecialidad]}` : ''}
          </div>
        )}

        {/* ── STEP: Vertical ── */}
        {step === 'vertical' && (
          <>
            <h1 className="font-serif font-bold text-3xl text-text-primary">
              ¿Qué especialidad buscás?
            </h1>
            <div className="space-y-2">
              {VERTICALS.map(v => {
                const Icon = v.icon
                return (
                  <button
                    key={v.id}
                    disabled={v.comingSoon}
                    onClick={v.comingSoon ? undefined : () => {
                      setSelectedVertical(v)
                      // Modalidad preseleccionada desde afuera (tarjetas Virtual/Presencial
                      // de Mi Agenda, `?modality=` en la URL) — no volver a preguntarla,
                      // saltar directo al paso que corresponda (mismo criterio que
                      // handleAfterModality, incluida la prioridad de paramProId).
                      if (modality) handleAfterModality(v)
                      else setStep('modality')
                    }}
                    className={`w-full flex items-center gap-3 bg-bg-secondary rounded-2xl border border-border-default px-4 py-4 transition-all text-left ${
                      v.comingSoon
                        ? 'opacity-60 cursor-default'
                        : 'hover:border-brand/40 hover:shadow-sm active:scale-[0.99]'
                    }`}
                  >
                    <div
                      className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0"
                      style={{ backgroundColor: v.bg }}
                    >
                      <Icon className="w-5 h-5" style={{ color: v.color }} />
                    </div>
                    <span
                      className="flex-1 text-[18px] leading-snug font-medium"
                      style={{ color: v.color }}
                    >
                      {v.nombre}
                    </span>
                    {v.comingSoon
                      ? <span className="text-[10px] font-bold tracking-wide uppercase px-2 py-0.5 rounded-full" style={{ backgroundColor: v.bg, color: v.color }}>Próximamente</span>
                      : <CaretRight className="w-4 h-4 text-text-tertiary" />
                    }
                  </button>
                )
              })}
            </div>
          </>
        )}

        {/* ── STEP: Modality ── */}
        {step === 'modality' && selectedVertical && (
          <>
            <h1 className="font-serif font-bold text-3xl text-text-primary">
              ¿Cómo querés consultar?
            </h1>
            <div className="space-y-3">
              {[
                { id: 'virtual',    label: 'Videoconsulta', sub: 'Desde donde estés',   Icon: VideoCamera, color: '#7CB38B', bg: 'rgba(124,179,139,0.10)' },
                { id: 'presencial', label: 'Presencial',    sub: 'En el consultorio',   Icon: MapPin,      color: '#059669', bg: 'rgba(5,150,105,0.10)'   },
              ].map(m => (
                <button
                  key={m.id}
                  onClick={() => setModality(m.id)}
                  className={`w-full flex items-center gap-4 rounded-2xl border px-4 py-4 transition-all text-left ${
                    modality === m.id
                      ? 'border-brand bg-brand/5'
                      : 'border-border-default bg-bg-secondary hover:border-brand/30'
                  }`}
                >
                  <div
                    className="w-12 h-12 rounded-xl flex items-center justify-center flex-shrink-0"
                    style={{ backgroundColor: m.bg }}
                  >
                    <m.Icon className="w-6 h-6" style={{ color: m.color }} />
                  </div>
                  <div className="flex-1">
                    <div className="font-semibold text-[15px] text-text-primary">{m.label}</div>
                    <div className="text-[13px] text-text-secondary mt-0.5">{m.sub}</div>
                  </div>
                  {modality === m.id && (
                    <Check className="w-5 h-5 flex-shrink-0" style={{ color: '#7CB38B' }} />
                  )}
                </button>
              ))}
            </div>
            <button
              onClick={handleAfterModality}
              disabled={!modality}
              className="w-full py-4 rounded-full font-semibold text-[15px] text-white transition-all mt-2 disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ backgroundColor: '#7CB38B' }}
            >
              {modalityCTA()}
            </button>
          </>
        )}

        {/* ── STEP: Pet (veterinaria only) ── */}
        {step === 'pet' && (
          <>
            <h1 className="font-serif font-bold text-3xl text-text-primary">
              ¿Para qué mascota?
            </h1>

            {loadingPets ? (
              <div className="flex justify-center py-12">
                <CircleNotch className="w-8 h-8 animate-spin" style={{ color: '#0284C7' }} />
              </div>
            ) : (
              <div className="space-y-2">
                {pets.map(pet => (
                  <button
                    key={pet.id}
                    onClick={() => setSelectedPet(pet)}
                    className={`w-full flex items-center gap-3 rounded-2xl border px-4 py-3.5 transition-all text-left ${
                      selectedPet?.id === pet.id
                        ? 'border-brand bg-brand/5'
                        : 'border-border-default bg-bg-secondary hover:border-brand/30'
                    }`}
                  >
                    <div className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0" style={{ backgroundColor: '#F0F9FF' }}>
                      <PawPrint className="w-5 h-5" style={{ color: '#0284C7' }} />
                    </div>
                    <div className="flex-1">
                      <div className="font-semibold text-[15px] text-text-primary">{pet.nombre}</div>
                      <div className="text-[13px] text-text-secondary capitalize">{pet.especie}{pet.raza ? ` · ${pet.raza}` : ''}</div>
                    </div>
                    {selectedPet?.id === pet.id && <Check className="w-5 h-5 flex-shrink-0" style={{ color: '#7CB38B' }} />}
                  </button>
                ))}

                {!showAddPet && (
                  <button
                    onClick={() => setShowAddPet(true)}
                    className="w-full flex items-center justify-center gap-2 rounded-2xl border border-dashed border-border-default px-4 py-3.5 text-[14px] font-semibold text-text-secondary hover:border-brand/40 hover:text-brand transition-all"
                  >
                    <Plus className="w-4 h-4" /> Agregar mascota
                  </button>
                )}

                {showAddPet && (
                  <div className="rounded-2xl border border-border-default bg-bg-secondary p-4 space-y-3">
                    <input
                      type="text"
                      placeholder="Nombre — Ej: Luna, Max, Simba…"
                      value={newPet.nombre}
                      onChange={e => setNewPet(p => ({ ...p, nombre: e.target.value }))}
                      className="w-full px-4 py-3 rounded-xl border border-border-default bg-white text-text-primary placeholder-text-tertiary text-[15px] focus:outline-none focus:border-brand transition-colors"
                    />
                    <div className="flex flex-wrap gap-2">
                      {SPECIES.map(sp => (
                        <button
                          key={sp}
                          onClick={() => setNewPet(p => ({ ...p, especie: sp }))}
                          className={`px-4 py-2 rounded-full border text-[13px] font-medium transition-all ${
                            newPet.especie === sp
                              ? 'text-white border-transparent'
                              : 'text-text-secondary border-border-default bg-white hover:border-brand/40'
                          }`}
                          style={newPet.especie === sp ? { backgroundColor: '#0284C7', borderColor: '#0284C7' } : {}}
                        >
                          {sp}
                        </button>
                      ))}
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={() => { setShowAddPet(false); setNewPet({ nombre: '', especie: 'Perro' }) }}
                        className="flex-1 py-3 rounded-full font-semibold text-[14px] text-text-secondary border border-border-default"
                      >
                        Cancelar
                      </button>
                      <button
                        onClick={saveNewPet}
                        disabled={!newPet.nombre.trim() || savingPet}
                        className="flex-1 py-3 rounded-full font-semibold text-[14px] text-white disabled:opacity-40 disabled:cursor-not-allowed"
                        style={{ backgroundColor: '#0284C7' }}
                      >
                        {savingPet ? 'Guardando…' : 'Guardar'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <button
              onClick={() => setStep(paramProId && (selectedPro || conTurnoPrecargado) ? pasoConPro() : 'professional')}
              disabled={!selectedPet}
              className="w-full py-4 rounded-full font-semibold text-[15px] text-white transition-all mt-2 disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ backgroundColor: '#7CB38B' }}
            >
              Continuar
            </button>
          </>
        )}

        {/* ── STEP: Para quién (grupo familiar) ── */}
        {step === 'para' && (
          <>
            <h1 className="font-serif font-bold text-3xl text-text-primary">
              ¿Para vos o para alguien de tu grupo familiar?
            </h1>
            <p className="text-[14px] text-text-secondary -mt-2">
              La consulta queda en la historia clínica de quien se atiende.
            </p>
            <SelectorParaQuien
              profile={profile}
              familiares={familiares}
              value={paraId || profile?.id}
              onChange={(id, nombre) => { setParaId(id); setParaNombre(nombre) }}
            />
            <button
              onClick={() => setStep(paramProId && (selectedPro || conTurnoPrecargado) ? pasoConPro() : 'professional')}
              className="w-full py-4 rounded-full font-semibold text-[15px] text-white bg-brand transition-all mt-2"
            >
              Continuar
            </button>
          </>
        )}

        {/* ── STEP: Professional ── */}
        {step === 'professional' && (
          <>
            <h1 className="font-serif font-bold text-3xl text-text-primary">
              Elegí tu profesional
            </h1>
            {loadingPros ? (
              <div className="flex justify-center py-12">
                <CircleNotch className="w-8 h-8 animate-spin" style={{ color: '#7CB38B' }} />
              </div>
            ) : professionals.length === 0 ? (
              <p className="text-center text-text-tertiary text-[15px] py-12">
                {modality === 'presencial'
                  ? 'Por ahora no hay profesionales con atención presencial disponible. Probá con videoconsulta.'
                  : 'Sin profesionales disponibles.'}
              </p>
            ) : (
              <div className="space-y-2">
                {professionals.map(pro => (
                  <button
                    key={pro.id}
                    onClick={() => pro.mpConnected && elegirPro(pro)}
                    disabled={!pro.mpConnected}
                    className={`w-full flex items-center gap-3 rounded-2xl border px-4 py-4 transition-all text-left ${
                      !pro.mpConnected
                        ? 'border-border-default bg-bg-secondary opacity-50 cursor-not-allowed'
                        : selectedPro?.id === pro.id
                          ? 'border-brand bg-brand/5'
                          : 'border-border-default bg-bg-secondary hover:border-brand/30'
                    }`}
                  >
                    {/* Avatar */}
                    <div className="w-[52px] h-[52px] rounded-full overflow-hidden flex-shrink-0">
                      {pro.avatarUrl ? (
                        <img src={pro.avatarUrl} alt={pro.name} className="w-full h-full object-cover" />
                      ) : (
                        <div
                          className="w-full h-full flex items-center justify-center text-[20px] font-bold"
                          style={{ backgroundColor: 'rgba(124,179,139,0.15)', color: '#7CB38B' }}
                        >
                          {inicialesDe(pro.name)}
                        </div>
                      )}
                    </div>

                    {/* Info */}
                    <div className="flex-1 min-w-0">
                      <div className="font-semibold text-[14px] text-text-primary truncate">{pro.name}</div>
                      <div className="text-[12px] text-text-secondary mt-0.5 truncate">{porSlug[pro.specialty] || pro.specialty}</div>
                      {!pro.mpConnected ? (
                        <span className="text-[10px] font-semibold text-amber-600 bg-amber-50 px-2 py-0.5 rounded-full mt-1 inline-block">No disponible para reservas online</span>
                      ) : (
                        <div className="flex items-center gap-1 mt-1">
                          {pro.reviews > 0 ? (
                            <>
                              <Star className="w-3 h-3 text-amber-400" weight="fill" />
                              <span className="text-[12px] font-semibold text-amber-600">{pro.rating.toFixed(1).replace('.', ',')}</span>
                              <span className="text-[11px] text-text-tertiary">· {pro.reviews} {pro.reviews === 1 ? 'reseña' : 'reseñas'}</span>
                            </>
                          ) : (
                            <span className="text-[11px] text-text-tertiary">Sin reseñas</span>
                          )}
                        </div>
                      )}
                      {/* El perfil completo, con sus horarios para esta modalidad
                          (2026-11-25). Tocar la tarjeta sigue eligiéndolo acá. */}
                      <span
                        role="link"
                        tabIndex={0}
                        data-testid="reserva-ver-perfil"
                        onClick={(e) => { e.stopPropagation(); verPerfil(pro) }}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); verPerfil(pro) } }}
                        className="inline-flex items-center gap-0.5 mt-1.5 text-[12px] font-medium text-brand-hover"
                      >
                        Ver perfil y horarios <CaretRight className="w-3 h-3" />
                      </span>
                    </div>

                    {/* Price + check */}
                    <div className="flex items-center gap-2 flex-shrink-0">
                      {pro.mpConnected && pro.price != null && (
                        <span className="text-[14px] font-bold" style={{ color: '#7CB38B' }}>
                          ${pro.price}
                        </span>
                      )}
                      {selectedPro?.id === pro.id && (
                        <Check className="w-5 h-5" style={{ color: '#7CB38B' }} />
                      )}
                    </div>
                  </button>
                ))}
              </div>
            )}
            <BarraContinuar
              label="Continuar"
              onClick={() => setStep('datetime')}
              disabled={!selectedPro}
              hint="Elegí un profesional para seguir"
            />
          </>
        )}

        {/* ── STEP: Datetime ── */}
        {step === 'datetime' && (
          <>
            <h1 className="font-serif font-bold text-3xl text-text-primary">
              ¿Cuándo?
            </h1>
            {loadingSchedule || paramProLoading ? (
              <div className="flex justify-center py-12">
                <CircleNotch className="w-8 h-8 animate-spin" style={{ color: '#7CB38B' }} />
              </div>
            ) : motivoProNoOfrece ? (
              <div className="text-center py-12 space-y-4" data-testid="reserva-modalidad-no-ofrecida">
                <p className="text-text-secondary text-[15px]">{motivoProNoOfrece}</p>
                <button
                  type="button"
                  onClick={() => setStep('modality')}
                  className="px-6 py-3 rounded-full font-semibold text-[14px] text-white bg-brand"
                >
                  Elegir otra modalidad
                </button>
              </div>
            ) : !selectedPro ? (
              // Se entró con ?proId= y ese profesional no existe o no está
              // publicado. Sin esto la pantalla se quedaba diciendo "no tiene
              // franjas configuradas", que manda a mirar el lugar equivocado.
              <p className="text-center text-text-tertiary text-[15px] py-12">
                No pudimos cargar a este profesional. Probá buscarlo de nuevo.
              </p>
            ) : schedule.length === 0 ? (
              <p className="text-center text-text-tertiary text-[15px] py-12">
                Este profesional no tiene franjas configuradas.
              </p>
            ) : (
              <>
                {/* Fechas — tarjetas que envuelven, sin scroll horizontal.
                    Mismo lenguaje que la columna de fecha de un turno en
                    Agenda (día grande arriba, mes abreviado abajo): un carrusel
                    esconde días a la derecha sin avisar, y acá son 14 como
                    máximo, así que entran todos a la vista. */}
                <div className="flex flex-wrap gap-2">
                  {availableDates.length === 0 ? (
                    <p className="text-text-tertiary text-[14px] py-2">
                      No hay fechas disponibles en los próximos 14 días.
                    </p>
                  ) : availableDates.map(d => {
                    const elegida = selectedDate === d.value
                    return (
                      <button
                        key={d.value}
                        onClick={() => elegirFecha(d.value)}
                        className={`w-[72px] py-2.5 rounded-2xl border flex flex-col items-center gap-0.5 transition-all ${
                          elegida
                            ? 'border-brand bg-brand-muted'
                            : 'border-border-default bg-bg-secondary hover:border-brand/40'
                        }`}
                      >
                        <span className={`text-[11px] font-semibold uppercase tracking-wide ${elegida ? 'text-brand' : 'text-text-tertiary'}`}>
                          {d.encabezado}
                        </span>
                        <span className={`text-[24px] font-semibold leading-none ${elegida ? 'text-brand' : 'text-text-primary'}`}>
                          {d.diaDelMes}
                        </span>
                        <span className={`text-[11px] font-semibold uppercase tracking-wide ${elegida ? 'text-brand' : 'text-text-tertiary'}`}>
                          {d.mesCorto}
                        </span>
                      </button>
                    )
                  })}
                </div>

                {/* Time slots */}
                {selectedDate && (
                  <>
                    <p className="text-[13px] font-semibold text-text-secondary mt-2">
                      Horarios disponibles
                    </p>
                    {timeSlots.length === 0 ? (
                      <p className="text-text-tertiary text-[14px]">Sin horarios disponibles para este día.</p>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        {timeSlots.map(slot => {
                          const isActive = selectedFranja?.id === slot.id
                          return (
                            <button
                              key={slot.id}
                              onClick={() => elegirHorario(slot)}
                              className={`px-4 py-2 rounded-full border text-[13px] font-medium transition-all ${
                                isActive
                                  ? 'text-white border-transparent'
                                  : 'text-text-secondary border-border-default bg-bg-secondary hover:border-brand/40'
                              }`}
                              style={isActive ? { backgroundColor: '#7CB38B', borderColor: '#7CB38B' } : {}}
                            >
                              {fmtTime(slot.startTime)}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </>
                )}
              </>
            )}
            <BarraContinuar
              label="Ver resumen"
              onClick={() => setStep('confirm')}
              disabled={!selectedDate || !selectedFranja}
              hint={selectedDate ? 'Elegí un horario para seguir' : 'Elegí un día y un horario para seguir'}
            />
          </>
        )}

        {/* ── STEP: Confirm ── */}
        {/* Mientras se valida el horario que vino del perfil, no se muestra un
            resumen a medio llenar (con "—" en fecha y hora). */}
        {step === 'confirm' && precarga === 'pendiente' && (
          <div className="flex justify-center py-12">
            <CircleNotch className="w-8 h-8 animate-spin text-brand" />
          </div>
        )}
        {step === 'confirm' && precarga !== 'pendiente' && selectedVertical && selectedPro && (
          <>
            {paraId && paraId !== profile?.id && paraNombre && (
              <p className="text-[14px] text-text-secondary">Paciente: <span className="text-text-primary">{paraNombre}</span></p>
            )}
            {selectedVertical.id === 'veterinaria' && petName && (
              <p className="text-[14px] text-text-secondary">Mascota: <span className="text-text-primary">{petName}{petSpecies ? ` (${petSpecies})` : ''}</span></p>
            )}
            <CabeceraProfesional
              nombre={selectedPro.name}
              avatar={selectedPro.avatarUrl}
              especialidad={especialidadLegible(selectedPro.specialty, porSlug) ?? selectedVertical.nombre}
              modalidad={modality}
            />
            <TarjetaTurno
              scheduledAt={selectedDate && selectedFranja
                ? new Date(`${selectedDate}T${selectedFranja.startTime.slice(0, 5)}:00-03:00`).toISOString()
                : null}
              etiquetaMonto="Precio"
              monto={precioDelTurno() != null ? pesos(precioDelTurno()) : '—'}
            />
            <div className="bg-white rounded-3xl px-4 divide-y divide-border-subtle">
              <button
                type="button"
                onClick={() => setStep('datetime')}
                className="w-full flex items-center gap-3 min-h-[56px] text-left"
              >
                <CalendarBlank className="w-6 h-6 text-text-primary" />
                <span className="flex-1 text-[17px] text-text-primary">Cambiar fecha y horario</span>
                <CaretRight className="w-[18px] h-[18px] text-text-tertiary" />
              </button>
              <button
                type="button"
                onClick={() => { volverAlResumen.current = true; setStep('modality') }}
                className="w-full flex items-center gap-3 min-h-[56px] text-left"
              >
                <VideoCamera className="w-6 h-6 text-text-primary" />
                <span className="flex-1 text-[17px] text-text-primary">Cambiar modalidad</span>
                <CaretRight className="w-[18px] h-[18px] text-text-tertiary" />
              </button>
            </div>
            {motivoProNoOfrece && (
              <p className="text-[14px] text-danger">{motivoProNoOfrece}</p>
            )}

            {/* Las dos modalidades pagan: el CTA no promete cosas distintas. */}
            <BarraContinuar label="Ir al pago" onClick={handleConfirm} disabled={Boolean(motivoProNoOfrece)} className="mt-auto" />
          </>
        )}
      </div>
    </div>
  )
}
