import { useState, useEffect, useRef } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { ArrowLeft, VideoCamera, MapPin, CircleNotch, Check, CreditCard, CheckCircle, Sparkle, ArrowClockwise } from '@phosphor-icons/react'
import SavedCardSelector from '../../components/payment/SavedCardSelector'
import { mpService } from '../../services/mpService'
import { consultationsService } from '../../services/consultationsService'
import { toast } from '../../components/Toast'
import { track, getPaymentMethod, buildConsultaItem } from '../../utils/analytics'
import { inicialesDe } from '../../lib/format'
import { modalidadParaBase, MODALIDADES } from '../../lib/modalidad'
import { tipoDeErrorDePago } from '../../lib/analiticaOndemand'
import { anotarHito } from '../../lib/flowUrl'
import { referralService } from '../../services/referralService'
import { descuentoSocio, etiquetaBeneficio } from '../../lib/beneficioSocio'
import { useEspecialidades } from '../../hooks/useEspecialidades'

/**
 * `existente` (migración 263): pagar un turno que YA existe y quedó sin pagar
 * (`/paciente/pagar/:id`, ver `PagarTurno.jsx`). Trae los datos que devuelve
 * `consulta_para_pagar`; en ese modo esta pantalla no crea nada: cobra esa
 * consulta. El monto lo sigue decidiendo `mp-payment` desde la base.
 */
export default function PaymentPage({ profile, existente = null }) {
  const navigate  = useNavigate()
  const location  = useLocation()
  const state     = existente ? {
    professionalId:     existente.professionalId,
    professionalName:   existente.professionalName ?? undefined,
    professionalAvatar: existente.professionalAvatar,
    specialty:          existente.specialty,
    verticalId:         existente.vertical,
    modality:           existente.modality === 'presencial' ? 'presencial' : 'virtual',
    price:              existente.price == null ? null : Number(existente.price),
    scheduledAt:        existente.scheduledAt,
    patientId:          existente.patientId,
    patientName:        existente.patientId !== profile?.id ? existente.patientName : undefined,
  } : (location.state ?? {})
  const cardSelectorRef = useRef(null)

  const {
    professionalId,
    professionalName = 'Profesional',
    professionalAvatar,
    specialty,
    verticalId,
    modality,
    price,
    scheduledAt,
    // Turno reservado desde una derivación: la consulta se inserta con
    // `derivacion_id` y un trigger de la base valida que corresponda.
    derivacionId,
    // Veterinaria: se cargan en un paso propio del wizard. Si no se persisten
    // acá se pierden, porque esta pantalla es la que crea la consulta.
    petId,
    petName,
    petSpecies,
    // Grupo familiar (migración 181): si la consulta es para un familiar, se
    // crea a su nombre. El que paga —tarjetas, créditos— es quien está logueado.
    patientId: paraFamiliarId,
    patientName: paraFamiliarNombre,
  } = state
  const pacienteId = paraFamiliarId || profile?.id
  const { porSlug } = useEspecialidades()
  const especialidadLabel = specialty ? (porSlug[specialty] ?? specialty) : null

  const [selectedCardId, setSelectedCardId] = useState(null)
  const [paying, setPaying]                 = useState(false)
  const [paid, setPaid]                     = useState(false)
  const [advancingDemo, setAdvancingDemo]   = useState(false)
  const [publicKey, setPublicKey]           = useState(null)
  const [configLoading, setConfigLoading]   = useState(true)
  const [consultationId, setConsultationId] = useState(existente?.id ?? null)
  const [addCardMode, setAddCardMode]       = useState(false)
  /** El último intento de pago falló. Sólo mueve el texto del CTA: acá el
   *  motivo se cuenta por toast (a diferencia de OnDemand, que tiene panel),
   *  y un toast se va solo dejando el botón diciendo "Confirmar y Pagar"
   *  como si nunca hubiera pasado nada. */
  const [intentoFallido, setIntentoFallido] = useState(false)

  // Healthy Credits (spec Sección D7)
  const [creditBalance, setCreditBalance] = useState(0)
  const [useCredits, setUseCredits]       = useState(true)
  // Beneficio de socio comercial (LIFT): sólo para mostrar; lo cobra el servidor.
  const [beneficio, setBeneficio]         = useState(null)

  const isDemoMode = !configLoading && !publicKey
  // El paciente tiene el turno bonificado (profiles.payment_exempt, migración
  // 135) — se salta el paygate de MP, la consulta nace marcada
  // `payment_status: 'exempt'` en vez de pasar por mp-payment.
  // Con un turno existente sin pagar no aplica: ya nació `pending_payment` y
  // se paga (no hay forma de "bonificarlo" desde acá).
  const paymentExempt = !existente && Boolean(profile?.paymentExempt)

  useEffect(() => {
    mpService.getPaymentPlatformConfig().then(({ data }) => {
      setPublicKey(data?.publicKey ?? null)
      setConfigLoading(false)
    })
    mpService.getCreditBalance().then(({ data }) => setCreditBalance(data || 0))
  }, [])

  // Con la consulta ya creada se pregunta por ESA: una reserva suya (pago en
  // revisión, reintento) no tiene que esconderle el descuento.
  useEffect(() => {
    referralService.miBeneficio(consultationId).then(setBeneficio)
  }, [consultationId])

  useEffect(() => {
    if (isDemoMode) setSelectedCardId('__demo__')
  }, [isDemoMode])

  const descuento      = (!isDemoMode && !paymentExempt) ? descuentoSocio(beneficio, price ?? 0) : 0
  const precioFinal    = Math.max(0, (price ?? 0) - descuento)
  const creditsApplied = (!isDemoMode && useCredits) ? Math.min(creditBalance, precioFinal) : 0
  const chargeAmount   = Math.max(0, precioFinal - creditsApplied)

  const description = `Consulta ${specialty ?? verticalId ?? ''} — Healthier`.trim()
  const consultaItemId = `consulta_${verticalId ?? specialty ?? 'general'}`
  const consultaItem = (itemPrice) => buildConsultaItem({ id: consultaItemId, name: description, category: 'consulta', price: itemPrice })

  // Fire begin_checkout once, as soon as we land on this page with a known
  // price — this is the booking-funnel entry point (spec Sección — GA4
  // e-commerce). Guarded by a ref so it never re-fires on later re-renders
  // (e.g. when credits/chargeAmount recompute).
  const beginCheckoutFired = useRef(false)
  useEffect(() => {
    if (price == null || beginCheckoutFired.current) return
    beginCheckoutFired.current = true
    track('begin_checkout', { value: price, currency: 'ARS', items: consultaItem(price), flow: 'paciente' })
  }, [price]) // eslint-disable-line react-hooks/exhaustive-deps

  // Creates the consultation row exactly once (DB write before payment
  // confirmation UI — State Resilience convention) and caches its id so the
  // multiple payment sub-flows (saved card, new card, credits-only) can all
  // reuse the same booking.
  const ensureConsultation = async () => {
    if (consultationId) return consultationId
    const created = await consultationsService.create({
      patientId:      pacienteId,
      professionalId,
      vertical:       verticalId,
      modality:       modalidadParaBase(modality),
      // Bonificado: nace ya confirmado y marcado `exempt`, sin el viaje de
      // ida y vuelta extra de crear y después actualizar.
      status:         paymentExempt ? 'confirmed' : 'pending',
      paymentStatus:  paymentExempt ? 'exempt' : 'pending_payment',
      priceAtBooking: price ?? null,
      scheduledAt:    scheduledAt ?? new Date().toISOString(),
      petId:          petId ?? null,
      petName:        petName ?? null,
      petSpecies:     petSpecies ?? null,
      derivacionId:   derivacionId ?? null,
    })
    setConsultationId(created.id)
    return created.id
  }

  // `payment_error` sale en todo COBRO que no se concreta: el rechazo de MP
  // (vuelve sin excepción) y el error (la función o la red fallan). Antes sólo
  // salía en el rechazo, y en Customer.io un error se veía igual que alguien
  // que abandonó. Lo que falla ANTES de cobrar (el horario ya se ocupó, falta
  // el CVV) no es un error de pago y no se avisa. El motivo crudo va sólo a
  // Customer.io (`cioOnlyParams`).
  // Nunca el texto libre del error (puede traer datos de la tarjeta o del
  // banco): sólo el código de estado de MP en el rechazo (`status_detail`).
  const avisarErrorDePago = ({ errorType, paymentMethodId = null, codigoMp = null }) => {
    const codigo = typeof codigoMp === 'string' && /^[a-z_]{1,60}$/.test(codigoMp) ? codigoMp : null
    track(
      'payment_error',
      { error_type: errorType, checkout_type: 'turno', payment_type: paymentMethodId || 'saved_card', value: chargeAmount, currency: 'ARS', flow: 'paciente' },
      codigo ? { mp_status_detail: codigo } : {},
    )
  }

  const handlePaymentResult = (data, id, paymentMethod = 'saved_card') => {
    const status = data?.status
    if (data?.approved || status === 'paid' || status === 'approved') {
      track('purchase', {
        transaction_id: id, value: chargeAmount, currency: 'ARS',
        payment_method: paymentMethod, items: consultaItem(chargeAmount),
        flow: 'paciente',
      })
      setPaid(true)
      setTimeout(() => navigate(`/paciente/turno-confirmado/${id}`), 600)
    } else if (status === 'in_process' || status === 'pending') {
      // No es un `purchase` todavía, pero tampoco un abandono: el hito queda en
      // el recorrido de quien paga (también si el turno es para un familiar).
      anotarHito('pago')
      toast.info('Tu pago está siendo procesado. Te avisaremos cuando se confirme.')
      navigate(`/paciente/turno-confirmado/${id}`)
    } else {
      // Rechazo de MP: no tira excepción, así que sin esto el CTA se quedaba
      // en "Confirmar y Pagar" después de que el pago fuera rechazado.
      setIntentoFallido(true)
      avisarErrorDePago({ errorType: 'declined', paymentMethodId: paymentMethod, codigoMp: data?.status_detail ?? data?.statusDetail ?? status })
      toast.error('El pago no pudo procesarse. Intentá con otra tarjeta.')
    }
  }

  const handleDemoAdvance = async () => {
    if (advancingDemo) return
    if (!profile?.id || !professionalId) {
      toast.error('Faltan datos para continuar')
      return
    }
    setAdvancingDemo(true)
    try {
      const created = await consultationsService.create({
        patientId:      pacienteId,
        professionalId,
        vertical:       verticalId,
        modality:       modalidadParaBase(modality),
        status:         'confirmed',
        paymentStatus:  'demo',
        priceAtBooking: price ?? null,
        scheduledAt:    scheduledAt ?? new Date().toISOString(),
        petId:          petId ?? null,
        petName:        petName ?? null,
        petSpecies:     petSpecies ?? null,
        derivacionId:   derivacionId ?? null,
      })
      navigate(`/paciente/turno-confirmado/${created.id}`)
    } catch (err) {
      toast.error(err?.message || 'Error al confirmar el turno')
    } finally {
      setAdvancingDemo(false)
    }
  }

  // Triggered by the page's own "Confirmar y Pagar" button — covers the
  // demo bypass, a fully-credits payment, and a previously-saved card
  // (which needs CVV re-tokenization via the SavedCardSelector ref).
  const handlePay = async () => {
    if (paying || paid || addCardMode) return
    if (!profile?.id || !professionalId) {
      toast.error('Faltan datos para procesar el pago')
      return
    }

    if (paymentExempt) {
      setPaying(true)
      try {
        const id = await ensureConsultation()
        anotarHito('pago') // bonificado: no pasa por `purchase`
        setPaid(true)
        setTimeout(() => navigate(`/paciente/turno-confirmado/${id}`), 600)
      } catch (err) {
        toast.error(err?.message || 'Error al confirmar el turno')
      } finally {
        setPaying(false)
      }
      return
    }

    if (isDemoMode) {
      if (existente) {
        toast.error('Los pagos no están disponibles en este momento.')
        return
      }
      await handleDemoAdvance()
      return
    }

    if (chargeAmount > 0 && !selectedCardId) return
    setPaying(true)
    setIntentoFallido(false)
    let chargeInfo = null
    let cobrando = false
    try {
      if (chargeAmount === 0) {
        const id = await ensureConsultation()
        chargeInfo = { paymentMethodId: 'credits' }
        cobrando = true
        const { data, error } = await mpService.createPayment({ consultationId: id, useCredits: true, description })
        if (error) throw new Error(error)
        handlePaymentResult(data, id, 'credits')
        return
      }

      // La tarjeta (y el CVV) se resuelven ANTES de crear el turno: si falta
      // algo, no queda una reserva sin pagar a nombre del paciente (migración 262).
      chargeInfo = await cardSelectorRef.current?.getSavedCardCharge()
      if (!chargeInfo) throw new Error('Elegí una tarjeta para poder pagar.')
      const id = await ensureConsultation()
      const paymentType = getPaymentMethod(chargeInfo)
      track('add_payment_info', { payment_type: paymentType, value: chargeAmount, currency: 'ARS', flow: 'paciente' })
      cobrando = true
      const { data, error } = await mpService.createPayment({ consultationId: id, ...chargeInfo, useCredits, description })
      if (error) throw new Error(error)
      handlePaymentResult(data, id, paymentType)
    } catch (err) {
      setIntentoFallido(true)
      if (cobrando) avisarErrorDePago({ errorType: tipoDeErrorDePago({ mensaje: err?.message, paymentMethodId: chargeInfo?.paymentMethodId, aceptaDebito: true }), paymentMethodId: chargeInfo?.paymentMethodId })
      toast.error(err?.message || 'Error al procesar el pago')
    } finally {
      setPaying(false)
    }
  }

  // Triggered by the "add new card" Brick's own submit button — the token
  // is single-use and charged directly (not saved first, see MPCardHolder).
  const handleNewCardCharge = async (chargeInfo) => {
    const paymentType = getPaymentMethod(chargeInfo)
    track('add_payment_info', { payment_type: paymentType, value: chargeAmount, currency: 'ARS', flow: 'paciente' })
    setPaying(true)
    setIntentoFallido(false)
    let cobrando = false
    try {
      const id = await ensureConsultation()
      cobrando = true
      const { data, error } = await mpService.createPayment({ consultationId: id, ...chargeInfo, useCredits, description })
      if (error) throw new Error(error)
      handlePaymentResult(data, id, paymentType)
    } catch (err) {
      setIntentoFallido(true)
      if (cobrando) avisarErrorDePago({ errorType: tipoDeErrorDePago({ mensaje: err?.message, paymentMethodId: chargeInfo?.paymentMethodId, aceptaDebito: true }), paymentMethodId: chargeInfo?.paymentMethodId })
      toast.error(err?.message || 'Error al procesar el pago')
    } finally {
      setPaying(false)
    }
  }

  // La modalidad es explícita: sin ella (se refrescó la página y se perdió el
  // estado) no se cobra nada, en vez de adivinar "presencial".
  if (!professionalId || !MODALIDADES.includes(modality)) {
    return (
      <div className="absolute inset-0 flex items-center justify-center bg-bg-primary">
        <p className="text-text-tertiary text-[14px]">No hay datos de consulta. <button onClick={() => navigate(-1)} className="text-brand underline">Volver</button></p>
      </div>
    )
  }

  return (
    <div className="absolute inset-0 overflow-y-auto bg-bg-primary">
      {/* Header */}
      <div className="sticky top-0 z-20 bg-bg-primary/95 backdrop-blur-sm border-b border-border-default">
        <div className="flex items-center gap-3 px-4 py-4 max-w-lg mx-auto">
          <button
            onClick={() => navigate(-1)}
            className="w-9 h-9 rounded-full bg-bg-secondary border border-border-default flex items-center justify-center flex-shrink-0 hover:bg-gray-100 transition-colors"
          >
            <ArrowLeft className="w-5 h-5 text-text-primary" />
          </button>
          <h2 className="flex-1 text-center font-bold text-lg text-text-primary">
            Confirmar Pago
          </h2>
          <div className="w-9" />
        </div>
      </div>

      <div className="px-4 py-6 pb-32 max-w-lg mx-auto space-y-4">

        {/* Resumen */}
        <div className="bg-bg-secondary rounded-2xl border border-border-subtle p-4">
          <p className="text-[10px] font-bold text-text-tertiary uppercase tracking-widest mb-3">Resumen</p>
          <div className="flex items-center gap-3 mb-4">
            <div className="w-12 h-12 rounded-full overflow-hidden flex-shrink-0 bg-brand/10 flex items-center justify-center">
              {professionalAvatar
                ? <img src={professionalAvatar} alt={professionalName} className="w-full h-full object-cover" />
                : <span className="text-[18px] font-bold text-brand">{inicialesDe(professionalName)}</span>
              }
            </div>
            <div>
              <p className="font-bold text-[15px] text-text-primary">{professionalName}</p>
              {especialidadLabel && <p className="text-[13px] text-text-secondary">{especialidadLabel}</p>}
            </div>
          </div>
          <div className="space-y-2">
            {paraFamiliarId && paraFamiliarNombre && (
              <div className="bg-white rounded-xl px-3 py-2.5 flex items-center justify-between border border-border-subtle">
                <span className="text-[13px] text-text-secondary">Paciente</span>
                <span className="text-[13px] font-semibold text-text-primary">{paraFamiliarNombre}</span>
              </div>
            )}
            <div className="bg-white rounded-xl px-3 py-2.5 flex items-center gap-2 border border-border-subtle">
              {modality === 'virtual'
                ? <VideoCamera className="w-4 h-4 text-brand" />
                : <MapPin className="w-4 h-4 text-emerald-600" />
              }
              <span className="text-[13px] font-semibold text-text-primary">
                {modality === 'virtual' ? 'Videoconsulta' : 'Presencial'}
              </span>
            </div>
            {price != null && (
              <div className="bg-white rounded-xl px-3 py-2.5 flex items-center justify-between border border-border-subtle">
                <span className="text-[13px] text-text-secondary">Precio</span>
                <span className="text-[15px] font-bold text-text-primary">${price.toLocaleString('es-AR')}</span>
              </div>
            )}
          </div>
        </div>

        {/* Healthy Credits */}
        {!isDemoMode && !paymentExempt && creditBalance > 0 && (
          <div className="bg-white rounded-2xl border border-brand/25 p-4 flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-brand-muted flex items-center justify-center shrink-0">
              <Sparkle className="w-4 h-4 text-brand" weight="fill" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-[13px] font-semibold text-text-primary">
                Healthy Credits: ${creditBalance.toLocaleString('es-AR')}
              </p>
              <label className="flex items-center gap-2 mt-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={useCredits}
                  onChange={e => setUseCredits(e.target.checked)}
                  className="h-4 w-4 accent-brand"
                />
                <span className="text-[13px] text-text-secondary">Usar mis créditos en este pago</span>
              </label>
            </div>
          </div>
        )}

        {/* Método de pago */}
        <div className="bg-white rounded-2xl border border-border-subtle p-4">
          <div className="flex items-center gap-2 mb-3">
            <p className="text-[10px] font-bold text-text-tertiary uppercase tracking-widest">Método de Pago</p>
            {isDemoMode && (
              <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 text-[10px] font-bold uppercase tracking-wide">DEMO</span>
            )}
            {paymentExempt && (
              <span className="px-2 py-0.5 rounded-full bg-brand-muted text-brand text-[10px] font-bold uppercase tracking-wide">Bonificado</span>
            )}
          </div>
          {isDemoMode ? (
            <div className="flex items-center gap-3 px-4 py-3 rounded-2xl border border-amber-200 bg-amber-50">
              <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-amber-100">
                <CreditCard size={18} weight="fill" className="text-amber-600" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[13px] font-semibold text-text-primary">Pago de demostración</p>
                <p className="text-[11px] text-text-tertiary">Sin cargo real</p>
              </div>
              <CheckCircle size={20} weight="fill" className="text-brand shrink-0" />
            </div>
          ) : paymentExempt ? (
            <div className="flex items-center gap-3 px-4 py-3 rounded-2xl border border-brand/30 bg-brand-muted">
              <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-white">
                <Sparkle size={18} weight="fill" className="text-brand" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[13px] font-semibold text-text-primary">Turno bonificado</p>
                <p className="text-[11px] text-text-tertiary">Sin cargo para tu cuenta</p>
              </div>
              <CheckCircle size={20} weight="fill" className="text-brand shrink-0" />
            </div>
          ) : chargeAmount === 0 ? (
            <div className="flex items-center gap-3 px-4 py-3 rounded-2xl border border-brand/30 bg-brand-muted">
              <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-white">
                <Sparkle size={18} weight="fill" className="text-brand" />
              </div>
              <p className="text-[13px] font-semibold text-text-primary flex-1">Se cubre por completo con tus Healthy Credits</p>
            </div>
          ) : (
            <SavedCardSelector
              ref={cardSelectorRef}
              selectedCardId={selectedCardId}
              onCardSelected={id => { setIntentoFallido(false); setSelectedCardId(id) }}
              publicKey={publicKey}
              payerEmail={profile?.email ?? ''}
              amount={chargeAmount}
              disabled={paying || paid}
              onNewCardCharge={handleNewCardCharge}
              onAddCardModeChange={next => { if (next) setIntentoFallido(false); setAddCardMode(next) }}
            />
          )}
          {price != null && (
            <div className="mt-4 pt-4 border-t border-border-subtle space-y-1.5">
              {(creditsApplied > 0 || descuento > 0) && (
                <div className="flex items-center justify-between text-[13px] text-text-secondary">
                  <span>Precio</span>
                  <span>${price.toLocaleString('es-AR')}</span>
                </div>
              )}
              {descuento > 0 && (
                <div className="flex items-center justify-between text-[13px] text-brand font-semibold">
                  <span>{etiquetaBeneficio(beneficio)}</span>
                  <span>−${descuento.toLocaleString('es-AR')}</span>
                </div>
              )}
              {creditsApplied > 0 && (
                <div className="flex items-center justify-between text-[13px] text-brand font-semibold">
                  <span>Créditos aplicados</span>
                  <span>−${creditsApplied.toLocaleString('es-AR')}</span>
                </div>
              )}
              <div className="flex items-center justify-between">
                <span className="text-[13px] font-semibold text-text-secondary">A pagar hoy</span>
                <span className="text-[24px] font-black text-text-primary">
                  {paymentExempt ? 'Bonificado' : `$${chargeAmount.toLocaleString('es-AR')}`}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* CTA — hidden while the "new card" Brick's own submit button is active */}
        {!addCardMode && (
          <button
            onClick={handlePay}
            disabled={paying || paid || (!isDemoMode && !paymentExempt && chargeAmount > 0 && !selectedCardId)}
            className={[
              'w-full py-5 rounded-full font-bold text-[16px] flex items-center justify-center gap-3 transition-all',
              paid
                ? 'bg-emerald-500 text-white scale-[1.02]'
                : (paying || (!paymentExempt && chargeAmount > 0 && !selectedCardId))
                  ? 'bg-bg-secondary text-text-tertiary cursor-not-allowed'
                  : 'bg-brand text-white hover:bg-brand-hover active:scale-[0.99]',
            ].join(' ')}
          >
            {paying         && <CircleNotch className="w-5 h-5 animate-spin" />}
            {paid           && <Check className="w-5 h-5" weight="bold" />}
            {!paid && !paying && intentoFallido && <ArrowClockwise className="w-5 h-5" />}
            {paid
              ? '¡Turno Confirmado!'
              : paying
                ? 'Procesando...'
                : intentoFallido ? 'Reintentar el pago' : 'Confirmar y Pagar'}
          </button>
        )}

      </div>
    </div>
  )
}
