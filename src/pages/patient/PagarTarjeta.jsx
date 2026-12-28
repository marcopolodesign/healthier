/**
 * PagarTarjeta — `/paciente/pagar-tarjeta?embed=1&monto=<ARS>&profesional=<nombre>&detalle=<texto>`
 *
 * Pantalla de la app mobile (WebView) para pagar con una tarjeta nueva. La app
 * no puede tener un formulario nativo de tarjeta (el número nunca pasa por
 * código nuestro), así que embebe esta ruta: el Brick de Mercado Pago corre
 * acá, adentro de sus propios iframes.
 *
 * 🔴 NO COBRA. Al enviar el formulario manda por `window.ReactNativeWebView`
 * el token de un solo uso y espera; la app cobra llamando a `mp-payment`
 * (que decide el monto en el servidor). `monto` es sólo para mostrar.
 *
 * Contrato de mensajes (JSON por `postMessage`):
 *   { type: 'card-charge-token', cardToken, paymentMethodId, payerEmail,
 *     payerDocType, payerDocNumber, lastFour, cardBrand }
 *   { type: 'card-charge-cancel' }                    — el paciente tocó volver
 *   { type: 'card-charge-error', message }            — el Brick falló
 * Opcional, de la app hacia la página (si el cobro falló y la pantalla sigue abierta):
 *   { type: 'card-charge-retry' } — vuelve a habilitar el botón para reintentar.
 * Nunca viaja el número de tarjeta: sólo el token.
 */
import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { CircleNotch, ShieldCheck } from '@phosphor-icons/react'
import MPCardHolder from '../../components/payment/MPCardHolder'
import { PagoEncabezado, pesos } from '../../components/payment/FichaDeTurno'
import { mpService } from '../../services/mpService'

function avisarAlaApp(payload) {
  try {
    window.ReactNativeWebView?.postMessage(JSON.stringify(payload))
  } catch {
    // Un postMessage que falla no puede romper la pantalla.
  }
}

export default function PagarTarjeta({ profile }) {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const embebido = params.get('embed') === '1'
  const montoNum = Number(params.get('monto'))
  const monto = Number.isFinite(montoNum) && montoNum > 0 ? Math.round(montoNum) : null
  const profesional = params.get('profesional') ?? ''
  const detalle = params.get('detalle') ?? ''

  const holderRef = useRef(null)
  const [publicKey, setPublicKey] = useState(null)
  const [configResuelta, setConfigResuelta] = useState(false)
  const [enviando, setEnviando] = useState(false)

  useEffect(() => {
    mpService.getPaymentPlatformConfig()
      .then(({ data }) => setPublicKey(data?.publicKey ?? null))
      .catch(() => setPublicKey(null))
      .finally(() => setConfigResuelta(true))
  }, [])

  useEffect(() => {
    if (configResuelta && !publicKey) {
      avisarAlaApp({ type: 'card-charge-error', message: 'El pago con tarjeta no está disponible en este momento.' })
    }
  }, [configResuelta, publicKey])

  useEffect(() => {
    const alRecibir = (e) => {
      try {
        const msg = typeof e.data === 'string' ? JSON.parse(e.data) : e.data
        if (msg?.type === 'card-charge-retry') setEnviando(false)
      } catch { /* mensajes ajenos */ }
    }
    window.addEventListener('message', alRecibir)
    document.addEventListener('message', alRecibir)
    return () => {
      window.removeEventListener('message', alRecibir)
      document.removeEventListener('message', alRecibir)
    }
  }, [])

  const handleSuccess = (t) => {
    avisarAlaApp({
      type: 'card-charge-token',
      cardToken: t.cardToken,
      paymentMethodId: t.paymentMethodId,
      payerEmail: t.payerEmail,
      payerDocType: t.payerDocType ?? null,
      payerDocNumber: t.payerDocNumber ?? null,
      lastFour: t.lastFour ?? null,
      cardBrand: t.cardBrand ?? t.paymentMethodId ?? null,
    })
    // Queda esperando: la app cobra y cierra esta pantalla.
    setEnviando(true)
  }

  const handleError = (err) => {
    avisarAlaApp({ type: 'card-charge-error', message: typeof err === 'string' ? err : 'Error en el formulario de pago' })
    setEnviando(false)
  }

  const volver = () => {
    if (embebido) { avisarAlaApp({ type: 'card-charge-cancel' }); return }
    navigate(-1)
  }

  const enviar = async () => {
    if (enviando) return
    await holderRef.current?.enviar()
  }

  return (
    <div className="absolute inset-0 overflow-y-auto bg-bg-primary">
      <div className="min-h-full flex flex-col">
        {!embebido && <PagoEncabezado titulo="Pago de consulta" onBack={volver} />}
        {embebido && <div className="pt-4" />}

        <div className="flex-1 px-4 pb-6 space-y-4 pago-columna">
          <div className="ficha-degrade-inversa rounded-3xl px-4 py-5">
            <div className="flex items-baseline justify-between">
              <span className="text-[17px] text-text-primary">Total</span>
              <span className="text-[40px] leading-[44px] tracking-tight text-text-primary">{monto ? pesos(monto) : '—'}</span>
            </div>
            {(profesional || detalle) && (
              <div className="mt-5 min-w-0">
                {profesional && <p className="text-[17px] leading-[22px] text-text-primary truncate">{profesional}</p>}
                {detalle && <p className="text-[14px] text-text-secondary truncate">{detalle}</p>}
              </div>
            )}
          </div>

          <div className="bg-white rounded-3xl p-4">
            {!configResuelta ? (
              <div className="space-y-3 animate-pulse">
                <div className="h-[52px] bg-bg-primary rounded-full" />
                <div className="h-[52px] bg-bg-primary rounded-full" />
                <div className="h-[52px] bg-bg-primary rounded-full" />
              </div>
            ) : publicKey ? (
              <MPCardHolder
                ref={holderRef}
                publicKey={publicKey}
                mode="charge"
                botonPropio
                amount={monto ?? undefined}
                payerEmail={profile?.email ?? ''}
                onSuccess={handleSuccess}
                onError={handleError}
              />
            ) : (
              <p className="text-sm text-text-secondary text-center py-6">
                El pago con tarjeta no está disponible en este momento. Probá de nuevo más tarde.
              </p>
            )}
          </div>
        </div>

        <div className="sticky bottom-0 mt-auto bg-bg-primary pt-3 pb-6 px-4">
          <div className="pago-columna space-y-3">
            <p className="flex items-center justify-center gap-1.5 text-[14px] text-text-secondary">
              <ShieldCheck className="w-4 h-4" />
              Pago procesado por Mercado Pago
            </p>
            <button
              type="button"
              onClick={enviar}
              disabled={enviando || !publicKey}
              className="w-full h-14 rounded-full text-[17px] font-medium text-white bg-brand hover:bg-brand-hover disabled:bg-border-default disabled:text-text-tertiary flex items-center justify-center gap-2 transition-colors"
            >
              {enviando && <CircleNotch className="w-5 h-5 animate-spin" />}
              {enviando ? 'Procesando...' : monto ? `Pagar ${pesos(monto)}` : 'Pagar'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
