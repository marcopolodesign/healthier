import { useState, useEffect, useRef } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { CircleNotch, Check, CreditCard, CheckCircle, Sparkle, ArrowClockwise, ShieldCheck } from '@phosphor-icons/react'
import SavedCardSelector from '../../components/payment/SavedCardSelector'
import { mpService } from '../../services/mpService'
import { consultationsService } from '../../services/consultationsService'
import { toast } from '../../components/Toast'
import { track, getPaymentMethod, buildConsultaItem } from '../../utils/analytics'
import { inicialesDe } from '../../lib/format'
import { PagoEncabezado, CabeceraProfesional, TarjetaTurno, especialidadLegible, partesDelTurno, pesos } from '../../components/payment/FichaDeTurno'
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
  const especialidadLabel = especialidadLegible(specialty, porSlug)

  const [selectedCardId, setSelectedCardId] = useState(null)
  const [paying, setPaying]                 = useState(false)
  const [paid, setPaid]                     = useState(false)
  const [publicKey, setPublicKey]           = useState(null)
  const [configLoading, setConfigLoading]   = useState(true)
  const [consultationId, setConsultationId] = useState(existente?.id ?? null)
  const [addCardMode, setAddCardMode]       = useState(false)
  // Cuántas tarjetas guardadas tiene (null = todavía cargando): decide qué ficha va arriba
  // y si "volver" cierra el formulario de tarjeta nueva o sale de la pantalla.
  const [cantTarjetas, setCantTarjetas]      = useState(null)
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

  // Se puede volver a pedir desde el botón si falló la primera vez.
  const cargarConfigDePago = () =>
    mpService.getPaymentPlatformConfig().then(({ data }) => {
      setPublicKey(data?.publicKey ?? null)
      setConfigLoading(false)
      return data?.publicKey ?? null
    })

  useEffect(() => {
    cargarConfigDePago()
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
  // El selector de tarjetas sólo existe si hay algo para cobrar con tarjeta.
  const hayTarjeta     = !isDemoMode && !paymentExempt && chargeAmount > 0
  // Tarjeta nueva abierta: pantalla B (total arriba, formulario, botón fijo al pie).
  const modoNueva      = hayTarjeta && addCardMode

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

  // Triggered by the page's own "Confirmar y Pagar" button — covers the
  // demo bypass, a fully-credits payment, and a previously-saved card
  // (which needs CVV re-tokenization via the SavedCardSelector ref).
  const handlePay = async () => {
    if (paying || paid || modoNueva) return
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

    // Sin la configuración del medio de pago no se crea nada (la base ya no
    // acepta un turno confirmado sin pagar, migración 262).
    if (isDemoMode) {
      const pk = await cargarConfigDePago()
      if (pk) toast.info('Ya se conectó el medio de pago. Elegí la tarjeta para continuar.')
      else toast.error('No pudimos conectar con el medio de pago. Intentá de nuevo en unos minutos.')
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

  // Tarjeta nueva: el botón es de la pantalla, fijo al pie, y envía el Brick.
  const handleEnviarNueva = async () => {
    if (paying || paid) return
    setIntentoFallido(false)
    await cardSelectorRef.current?.enviarTarjetaNueva()
  }

  const volver = () => {
    if (modoNueva && cantTarjetas > 0) { cardSelectorRef.current?.cerrarTarjetaNueva(); return }
    // Desde el link del mail no hay historial dentro de la app.
    if (existente) navigate('/paciente/consultas')
    else navigate(-1)
  }

  // Mientras se sabe si hay tarjetas guardadas no se dibuja la ficha de arriba:
  // evita que salte de una a otra al cargar.
  const fichaLista = !hayTarjeta || cantTarjetas !== null
  const { dia: diaTxt, semana: semanaTxt, hora: horaTxt } = partesDelTurno(scheduledAt)
  const modalidadTxt = modality === 'virtual' ? 'Videoconsulta' : 'Presencial'
  const montoTxt = paymentExempt ? 'Bonificado' : pesos(chargeAmount)

  const desglose = price != null && (creditsApplied > 0 || descuento > 0) && (
    <div className="space-y-1.5 text-[14px] text-text-secondary">
      <div className="flex items-center justify-between"><span>Precio</span><span>{pesos(price)}</span></div>
      {descuento > 0 && (
        <div className="flex items-center justify-between text-ficha-verde-texto"><span>{etiquetaBeneficio(beneficio)}</span><span>−{pesos(descuento)}</span></div>
      )}
      {creditsApplied > 0 && (
        <div className="flex items-center justify-between text-ficha-verde-texto"><span>Créditos aplicados</span><span>−{pesos(creditsApplied)}</span></div>
      )}
    </div>
  )

  const textoBoton = paid
    ? '¡Turno Confirmado!'
    : paying
      ? 'Procesando...'
      : modoNueva
        ? (intentoFallido ? 'Reintentar el pago' : `Pagar ${pesos(chargeAmount)}`)
        : (intentoFallido ? 'Reintentar el pago' : 'Confirmar y Pagar')

  const claseBoton = [
    'w-full h-14 rounded-full text-[17px] font-medium text-white flex items-center justify-center gap-2 transition-colors',
    paid ? 'bg-emerald-500' : 'bg-brand hover:bg-brand-hover disabled:bg-border-default disabled:text-text-tertiary',
  ].join(' ')

  const iconoBoton = (
    <>
      {paying && <CircleNotch className="w-5 h-5 animate-spin" />}
      {paid && <Check className="w-5 h-5" weight="bold" />}
      {!paid && !paying && intentoFallido && <ArrowClockwise className="w-5 h-5" />}
    </>
  )

  const notaMP = (
    <p className="flex items-center justify-center gap-1.5 text-[14px] text-text-secondary">
      <ShieldCheck className="w-4 h-4" />
      Pago procesado por Mercado Pago
    </p>
  )

  return (
    <div className="absolute inset-0 overflow-y-auto bg-bg-primary">
      <div className="min-h-full flex flex-col">
        <PagoEncabezado titulo="Pago de consulta" onBack={volver} />

        <div className="flex-1 px-4 pb-6 space-y-4 pago-columna">

          {/* Ficha de arriba: B (total) con tarjeta nueva, A (profesional + turno) en el resto */}
          {fichaLista && (modoNueva ? (
            <div className="ficha-degrade-inversa rounded-3xl px-4 py-5">
              <div className="flex items-baseline justify-between">
                <span className="text-[17px] text-text-primary">Total</span>
                <span className="text-[40px] leading-[44px] tracking-tight text-text-primary">{montoTxt}</span>
              </div>
              <div className="flex items-center gap-3 mt-5">
                <div className="w-11 h-11 rounded-full overflow-hidden flex-shrink-0 bg-brand/20 flex items-center justify-center">
                  {professionalAvatar
                    ? <img src={professionalAvatar} alt={professionalName} className="w-full h-full object-cover" />
                    : <span className="text-[18px] font-medium text-ficha-verde-texto">{inicialesDe(professionalName)}</span>}
                </div>
                <div className="min-w-0">
                  <p className="text-[17px] leading-[22px] text-text-primary truncate">{professionalName}</p>
                  <p className="text-[14px] text-text-secondary truncate">
                    {scheduledAt ? `${semanaTxt.slice(0, 3)} ${diaTxt}, ${horaTxt}` : 'Ahora'} · {modalidadTxt}
                  </p>
                </div>
              </div>
              {desglose && <div className="mt-4">{desglose}</div>}
            </div>
          ) : (
            <>
              <CabeceraProfesional
                nombre={professionalName}
                avatar={professionalAvatar}
                especialidad={especialidadLabel}
                modalidad={modality}
              />
              {paraFamiliarId && paraFamiliarNombre && (
                <p className="text-[14px] text-text-secondary">Paciente: <span className="text-text-primary">{paraFamiliarNombre}</span></p>
              )}
              <TarjetaTurno scheduledAt={scheduledAt} etiquetaMonto="Total" monto={price != null ? montoTxt : '—'} />
              {desglose && <div className="bg-white rounded-3xl px-4 py-4">{desglose}</div>}
            </>
          ))}

          {/* Healthy Credits */}
          {!isDemoMode && !paymentExempt && creditBalance > 0 && (
            <div className="bg-white rounded-3xl p-4 flex items-start gap-3">
              <div className="w-10 h-10 rounded-full bg-brand-muted flex items-center justify-center shrink-0">
                <Sparkle className="w-4 h-4 text-brand" weight="fill" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[15px] text-text-primary">Healthy Credits: {pesos(creditBalance)}</p>
                <label className="flex items-center gap-2 mt-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useCredits}
                    onChange={e => setUseCredits(e.target.checked)}
                    className="h-4 w-4 accent-brand"
                  />
                  <span className="text-[14px] text-text-secondary">Usar mis créditos en este pago</span>
                </label>
              </div>
            </div>
          )}

          {/* Método de pago */}
          <section className="space-y-3">
            {!modoNueva && (
              <div className="flex items-center gap-2">
                <h2 className="font-serif font-normal text-[20px] leading-7 text-text-primary">Método de pago</h2>
                {paymentExempt && (
                  <span className="px-2 py-0.5 rounded-full bg-brand-muted text-ficha-verde-texto text-[11px] font-medium uppercase tracking-wide">Bonificado</span>
                )}
              </div>
            )}
            {isDemoMode ? (
              <div className="flex items-center gap-3 px-4 py-4 rounded-3xl bg-amber-50">
                <div className="w-10 h-10 rounded-full flex items-center justify-center shrink-0 bg-amber-100">
                  <CreditCard size={18} weight="fill" className="text-amber-600" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-[15px] text-text-primary">Medio de pago no disponible</p>
                  <p className="text-[13px] text-text-secondary">Tocá el botón para volver a intentar la conexión.</p>
                </div>
                <CheckCircle size={20} weight="fill" className="text-brand shrink-0" />
              </div>
            ) : paymentExempt ? (
              <div className="flex items-center gap-3 px-4 py-4 rounded-3xl bg-white">
                <div className="w-10 h-10 rounded-full flex items-center justify-center shrink-0 bg-brand-muted">
                  <Sparkle size={18} weight="fill" className="text-brand" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-[15px] text-text-primary">Turno bonificado</p>
                  <p className="text-[13px] text-text-secondary">Sin cargo para tu cuenta</p>
                </div>
                <CheckCircle size={20} weight="fill" className="text-brand shrink-0" />
              </div>
            ) : chargeAmount === 0 ? (
              <div className="flex items-center gap-3 px-4 py-4 rounded-3xl bg-white">
                <div className="w-10 h-10 rounded-full flex items-center justify-center shrink-0 bg-brand-muted">
                  <Sparkle size={18} weight="fill" className="text-brand" />
                </div>
                <p className="text-[15px] text-text-primary flex-1">Se cubre por completo con tus Healthy Credits</p>
              </div>
            ) : (
              <div className={modoNueva ? 'bg-white rounded-3xl p-4' : ''}>
                <SavedCardSelector
                  ref={cardSelectorRef}
                  variante="lista"
                  botonPropio
                  selectedCardId={selectedCardId}
                  onCardSelected={id => { setIntentoFallido(false); setSelectedCardId(id) }}
                  publicKey={publicKey}
                  payerEmail={profile?.email ?? ''}
                  amount={chargeAmount}
                  disabled={paying || paid}
                  onNewCardCharge={handleNewCardCharge}
                  onTarjetasCargadas={setCantTarjetas}
                  onAddCardModeChange={next => { if (next) setIntentoFallido(false); setAddCardMode(next) }}
                />
              </div>
            )}
          </section>

          {/* Tarjeta guardada / bonificado / créditos: el botón va debajo de la lista */}
          {!modoNueva && (
            <div className="space-y-4 pt-1">
              <button
                onClick={handlePay}
                disabled={paying || paid || (!isDemoMode && !paymentExempt && chargeAmount > 0 && !selectedCardId)}
                className={claseBoton}
              >
                {iconoBoton}
                {textoBoton}
              </button>
              {notaMP}
            </div>
          )}
        </div>

        {/* Con tarjeta nueva el botón es de la pantalla y queda siempre visible */}
        {modoNueva && (
          <div className="sticky bottom-0 mt-auto bg-bg-primary pt-3 pb-6 px-4">
            <div className="pago-columna space-y-3">
              {notaMP}
              <button onClick={handleEnviarNueva} disabled={paying || paid} className={claseBoton}>
                {iconoBoton}
                {textoBoton}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
