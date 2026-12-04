import { useState, useEffect, useRef } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { ArrowLeft, CircleNotch, Check, CheckCircle, ArrowClockwise } from '@phosphor-icons/react'
import SavedCardSelector from '../../components/payment/SavedCardSelector'
import { medicationOrdersService } from '../../services/medicationOrdersService'
import { usePharmacyCart } from '../../context/PharmacyCartContext'
import { mpService } from '../../services/mpService'
import { toast } from '../../components/Toast'
import { formatARS as fmtPrice } from '../../lib/format'
import { puedeBonificarTeleclinica } from '../../lib/featureFlags'
import { bonificarPorDefecto } from '../../lib/bonificar'

export default function PharmacyPayment({ profile }) {
  const navigate = useNavigate()
  const location = useLocation()
  const orderId = location.state?.orderId
  const cardSelectorRef = useRef(null)
  const { clear: vaciarCarrito } = usePharmacyCart()

  const [order, setOrder] = useState(null)
  const [selectedCardId, setSelectedCardId] = useState(null)
  const [publicKey, setPublicKey] = useState(null)
  const [configLoading, setConfigLoading] = useState(true)
  const [addCardMode, setAddCardMode] = useState(false)
  const [paying, setPaying] = useState(false)
  const [paid, setPaid] = useState(false)
  const [intentoFallido, setIntentoFallido] = useState(false)

  const isDemoMode = !configLoading && !publicKey
  // El paciente tiene el pedido bonificado (profiles.payment_exempt, migración
  // 135). Hasta el 2026-09-17 la farmacia era el único lugar que NO miraba esta
  // marca: las consultas ya se salteaban Mercado Pago y acá se seguía pidiendo
  // tarjeta, así que una cuenta exenta podía atenderse pero no comprar.
  const paymentExempt = Boolean(profile?.paymentExempt)
  const amount = order?.total ?? 0
  const description = 'Pedido de medicamentos — Healthier'
  // "Solicitar receta" / "Ya tengo receta" (migración 254): el servidor
  // reserva el pago en vez de cobrarlo y lo cobra cuando la receta queda
  // resuelta. Acá sólo se avisa; la decisión la toma mp-payment con la base.
  const conReceta = (order?.items ?? []).some(it => it.recetaVia)
  // Un pedido con receta por resolver siempre va con tarjeta, aun bonificado:
  // la base no deja marcarlo 'exento' (254) y se cobra recién con la receta.
  // Interruptor "Bonificar este pedido" (Mateo, 2026-12-04), igual que en la
  // consulta inmediata: sólo lo ve la cuenta de la allowlist y arranca prendido
  // si el perfil es exento. Apagado, el pedido se paga con tarjeta. No abre
  // nada en el servidor: bonificar sigue exigiendo `payment_exempt` en el
  // trigger de la base (165) y pagar con tarjeta siempre estuvo permitido.
  const puedeBonificar = puedeBonificarTeleclinica(profile)
  const [bonificarElegido, setBonificar] = useState(null)
  const bonificar = bonificarElegido ?? bonificarPorDefecto(paymentExempt)
  const bonificado = paymentExempt && !conReceta && (puedeBonificar ? bonificar : true)

  useEffect(() => {
    mpService.getPaymentPlatformConfig().then(({ data }) => {
      setPublicKey(data?.publicKey ?? null)
      setConfigLoading(false)
    })
  }, [])

  useEffect(() => { if (isDemoMode) setSelectedCardId('__demo__') }, [isDemoMode])

  useEffect(() => {
    if (!orderId) return
    medicationOrdersService.getById(orderId).then(setOrder).catch(err => toast.error(err?.message || 'Error al cargar el pedido'))
  }, [orderId])

  const handlePaymentResult = (data) => {
    const status = data?.status
    if (data?.authorized) {
      setPaid(true)
      vaciarCarrito()
      toast.success('Reservamos el pago. Se cobra cuando la receta esté lista.')
      setTimeout(() => navigate(`/paciente/farmacia/pedido/${orderId}`, { replace: true }), 800)
    } else if (data?.approved || status === 'paid' || status === 'approved') {
      setPaid(true)
      // El borrador dejó de ser carrito en el momento en que se pagó: si no se
      // vacía acá, la píldora sigue mostrando un pedido que ya se compró hasta
      // que el paciente recargue.
      vaciarCarrito()
      setTimeout(() => navigate(`/paciente/farmacia/pedido/${orderId}`, { replace: true }), 800)
    } else if (status === 'in_process' || status === 'pending') {
      toast.info('Tu pago está siendo procesado. Te avisaremos cuando se confirme.')
      vaciarCarrito()
      navigate(`/paciente/farmacia/pedido/${orderId}`, { replace: true })
    } else {
      setIntentoFallido(true)
      toast.error('El pago no pudo procesarse. Intentá con otra tarjeta.')
    }
  }

  const chargeWith = async (chargeInfo) => {
    setPaying(true)
    setIntentoFallido(false)
    try {
      const { data, error } = await mpService.createPayment({ orderId, ...chargeInfo, description })
      if (error) throw new Error(error)
      handlePaymentResult(data)
    } catch (err) {
      setIntentoFallido(true)
      toast.error(err?.message || 'Error al procesar el pago')
    } finally {
      setPaying(false)
    }
  }

  const handlePay = async () => {
    if (paying || paid || addCardMode) return
    if (bonificado) {
      // Bonificado: el pedido pasa a 'exento' y no se toca Mercado Pago. El
      // trigger de la base sólo lo deja si el perfil está realmente exento
      // (migración 165), así que esto no es una puerta de atrás.
      setPaying(true)
      try {
        await medicationOrdersService.marcarBonificado(order.id)
        handlePaymentResult({ approved: true, status: 'paid' })
      } catch (err) {
        setIntentoFallido(true)
        toast.error(err?.message || 'No pudimos confirmar el pedido')
      } finally {
        setPaying(false)
      }
      return
    }
    if (isDemoMode) {
      // Demo/sin MP configurado: no hay cobro real posible.
      toast.error('Mercado Pago no está configurado en este ambiente')
      return
    }
    if (!selectedCardId) return
    const chargeInfo = await cardSelectorRef.current?.getSavedCardCharge()
    await chargeWith(chargeInfo)
  }

  if (!orderId || !order) {
    return (
      <div className="absolute inset-0 flex items-center justify-center bg-bg-primary">
        {orderId ? <div className="h-8 w-8"><CircleNotch className="w-8 h-8 animate-spin text-brand" /></div> : (
          <p className="text-text-tertiary text-[14px]">No hay un pedido para pagar. <button onClick={() => navigate('/paciente/farmacia')} className="text-brand underline">Volver</button></p>
        )}
      </div>
    )
  }

  return (
    <div className="absolute inset-0 overflow-y-auto bg-bg-primary">
      <div className="sticky top-0 z-20 bg-bg-primary/95 backdrop-blur-sm border-b border-border-default">
        <div className="flex items-center gap-3 px-4 py-4 max-w-lg mx-auto">
          <button onClick={() => navigate(-1)} className="w-9 h-9 rounded-full bg-bg-secondary border border-border-default flex items-center justify-center flex-shrink-0 hover:bg-gray-100 transition-colors">
            <ArrowLeft className="w-5 h-5 text-text-primary" />
          </button>
          <h2 className="flex-1 text-center font-bold text-lg text-text-primary">Confirmar Pago</h2>
          <div className="w-9" />
        </div>
      </div>

      <div className="px-4 py-6 pb-32 max-w-lg mx-auto space-y-4">
        <div className="bg-bg-secondary rounded-2xl border border-border-subtle p-4">
          <p className="text-[10px] font-bold text-text-tertiary uppercase tracking-widest mb-3">Resumen</p>
          <div className="flex items-center justify-between">
            <span className="text-[13px] text-text-secondary">{(order.items ?? []).length} medicamento{(order.items ?? []).length !== 1 ? 's' : ''}</span>
            <span className="text-[20px] font-black text-text-primary">{fmtPrice(amount)}</span>
          </div>

          {!isDemoMode && !bonificado && (
            <SavedCardSelector
              ref={cardSelectorRef}
              selectedCardId={selectedCardId}
              onCardSelected={id => { setIntentoFallido(false); setSelectedCardId(id) }}
              publicKey={publicKey}
              payerEmail={profile?.email ?? ''}
              amount={amount}
              disabled={paying || paid}
              onNewCardCharge={chargeWith}
              onAddCardModeChange={next => { if (next) setIntentoFallido(false); setAddCardMode(next) }}
            />
          )}
        </div>

        {puedeBonificar && paymentExempt && !conReceta && !paid && (
          <label className="flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border border-brand/30 bg-brand-muted/30 cursor-pointer">
            <span className="min-w-0">
              <span className="block text-[14px] font-semibold text-text-primary">Bonificar este pedido</span>
              <span className="block text-[14px] text-text-secondary">Sólo lo ve tu cuenta. Apagalo para pagar con tarjeta.</span>
            </span>
            <input
              type="checkbox"
              role="switch"
              data-testid="farmacia-bonificar"
              checked={bonificar}
              disabled={paying}
              onChange={e => { setBonificar(e.target.checked); setIntentoFallido(false) }}
              className="switch-bonificar"
            />
          </label>
        )}

        {conReceta && !addCardMode && (
          <p className="rounded-2xl bg-receta-nivel px-4 py-3 text-[14px] leading-[20px] text-brand-tertiary-hover">
            Reservamos el pago en tu tarjeta de crédito. Se cobra cuando la receta esté lista; si no corresponde, se libera y no pagás nada.
          </p>
        )}

        {!addCardMode && (
          <button
            onClick={handlePay}
            disabled={paying || paid || (!isDemoMode && !bonificado && !selectedCardId)}
            className={[
              'w-full py-5 rounded-full font-bold text-[16px] flex items-center justify-center gap-3 transition-all',
              paid
                ? 'bg-emerald-500 text-white scale-[1.02]'
                : (paying || (!isDemoMode && !bonificado && !selectedCardId))
                  ? 'bg-bg-secondary text-text-tertiary cursor-not-allowed'
                  : 'bg-brand text-white hover:bg-brand-hover active:scale-[0.99]',
            ].join(' ')}
          >
            {paying && <CircleNotch className="w-5 h-5 animate-spin" />}
            {paid && <Check className="w-5 h-5" weight="bold" />}
            {!paid && !paying && intentoFallido && <ArrowClockwise className="w-5 h-5" />}
            {paid ? <><CheckCircle className="w-5 h-5" /> {conReceta ? '¡Pago reservado!' : '¡Pedido confirmado!'}</> : paying ? 'Procesando...' : intentoFallido ? 'Reintentar el pago' : conReceta ? 'Reservar y pedir receta' : 'Confirmar y Pagar'}
          </button>
        )}
      </div>
    </div>
  )
}
