/**
 * AgregarTarjeta — pantalla dedicada, a pantalla completa, para cargar una
 * tarjeta nueva.
 *
 * Existe porque la app mobile NO puede tener un formulario nativo de tarjeta:
 * el número completo nunca puede pasar por código nuestro (ver
 * `mobile/src/services/CardTokenService.ts`, que sólo tokeniza el CVV de una
 * tarjeta YA guardada). El Brick de Mercado Pago corre en un browser, así que
 * la app embebe ESTA ruta en un WebView ya logueado
 * (`mobile/app/tarjetas/agregar.tsx` + Edge Function `webview-session`) y los
 * datos sensibles viajan directo a MP desde sus propios iframes.
 *
 * Antes de esto, "Añadir tarjeta" en la app abría Safari en `/paciente/perfil`
 * y las tres pantallas de pago decían "por ahora se agregan desde el sitio
 * web": un paciente que llegaba a pagar sin tarjeta guardada no tenía forma de
 * terminar, ni en la app ni volviendo.
 *
 * Es la MISMA ruta para los dos usos:
 * - Dentro del WebView: al guardar avisa por `postMessage` y la app cierra la
 *   pantalla sola. El encabezado propio se oculta (`?embed=1`) porque el
 *   contenedor nativo ya trae el suyo.
 * - En el browser: se comporta como cualquier página del sitio, con su header
 *   y un botón para volver al perfil.
 */
import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Check, CircleNotch, LockSimple } from '@phosphor-icons/react'
import MPCardHolder from '../../components/payment/MPCardHolder'
import { mpService } from '../../services/mpService'
import { PagoEncabezado } from '../../components/payment/FichaDeTurno'
import { brandLabel } from '../../components/payment/cardBrand'

/**
 * Le avisa al contenedor nativo que la tarjeta quedó guardada.
 *
 * `window.ReactNativeWebView` sólo existe dentro del WebView de la app; en un
 * browser normal esto no hace nada y la pantalla sigue su curso mostrando la
 * confirmación. Se manda JSON (y no un string suelto) para que el día que haya
 * un segundo evento no haya que adivinar cuál es cuál del lado nativo.
 */
function avisarAlaApp(payload) {
  try {
    window.ReactNativeWebView?.postMessage(JSON.stringify(payload))
  } catch {
    // Un postMessage que falla no puede romper el guardado, que ya pasó.
  }
}

export default function AgregarTarjeta({ profile }) {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const embebido = params.get('embed') === '1'

  const [mpPublicKey, setMpPublicKey] = useState(null)
  const [configResuelta, setConfigResuelta] = useState(false)
  const [guardada, setGuardada] = useState(null) // { lastFour, cardBrand }
  const [guardando, setGuardando] = useState(false)
  const holderRef = useRef(null)

  useEffect(() => {
    mpService.getPaymentPlatformConfig()
      .then(({ data }) => setMpPublicKey(data?.publicKey ?? null))
      .catch(() => setMpPublicKey(null))
      .finally(() => setConfigResuelta(true))
  }, [])

  const handleSuccess = tarjeta => {
    setGuardada(tarjeta ?? {})
    avisarAlaApp({
      type: 'card-saved',
      lastFour: tarjeta?.lastFour ?? null,
      cardBrand: tarjeta?.cardBrand ?? null,
    })
  }

  // El botón es de la pantalla (fijo al pie): el Brick no pone el suyo.
  const guardar = async () => {
    if (guardando) return
    setGuardando(true)
    try { await holderRef.current?.enviar() } finally { setGuardando(false) }
  }

  const volver = () => {
    if (embebido) {
      // En la app el "volver" lo ejecuta el contenedor nativo: acá sólo se
      // avisa. El header propio está oculto, así que esto llega únicamente
      // desde el botón de la pantalla de confirmación.
      avisarAlaApp({ type: 'close' })
      return
    }
    navigate('/paciente/perfil')
  }

  return (
    <div className="absolute inset-0 overflow-y-auto bg-bg-primary">
      <div className="min-h-full flex flex-col">
        {!embebido && <PagoEncabezado titulo="Agregar tarjeta" onBack={volver} />}
        {embebido && <div className="pt-4" />}

        <div className="flex-1 px-4 pb-6 space-y-4 pago-columna">
          {guardada ? (
            <div className="ficha-degrade-inversa rounded-3xl p-5">
              <span className="w-14 h-14 rounded-full bg-brand text-white flex items-center justify-center">
                <Check className="w-7 h-7" weight="bold" />
              </span>
              <h2 className="font-serif font-normal text-[28px] leading-9 tracking-tight text-text-primary mt-10">Tarjeta guardada</h2>
              <p className="text-[15px] text-text-secondary mt-1">
                {brandLabel(guardada.cardBrand)} •••• {guardada.lastFour ?? '????'}
              </p>
            </div>
          ) : (
            <>
              <div className="bg-white rounded-3xl p-4">
                {!configResuelta ? (
                  <div className="space-y-3 animate-pulse">
                    <div className="h-[52px] bg-bg-primary rounded-full" />
                    <div className="h-[52px] bg-bg-primary rounded-full" />
                    <div className="h-[52px] bg-bg-primary rounded-full" />
                  </div>
                ) : mpPublicKey ? (
                  <MPCardHolder
                    ref={holderRef}
                    publicKey={mpPublicKey}
                    mode="save"
                    botonPropio
                    payerEmail={profile?.email ?? ''}
                    submitLabel="Guardar tarjeta"
                    onSuccess={handleSuccess}
                    onError={() => { /* el Brick ya muestra el motivo adentro */ }}
                  />
                ) : (
                  <p className="text-sm text-text-secondary text-center py-6">
                    Guardar tarjetas no está disponible en este momento. Probá de nuevo más tarde.
                  </p>
                )}
              </div>

              <p className="flex items-start gap-2 text-[14px] text-text-secondary px-1">
                <LockSimple size={16} className="mt-[2px] shrink-0" />
                <span>Healthier guarda sólo la marca y los últimos 4 dígitos</span>
              </p>
            </>
          )}
        </div>

        <div className="sticky bottom-0 mt-auto bg-bg-primary pt-3 pb-6 px-4">
          <div className="pago-columna">
            {guardada ? (
              <button
                onClick={volver}
                className="w-full h-14 rounded-full text-[17px] font-medium text-white bg-brand hover:bg-brand-hover transition-colors"
              >
                Listo
              </button>
            ) : (
              <button
                onClick={guardar}
                disabled={guardando || !mpPublicKey}
                className="w-full h-14 rounded-full text-[17px] font-medium text-white bg-brand hover:bg-brand-hover disabled:bg-border-default disabled:text-text-tertiary transition-colors flex items-center justify-center gap-2"
              >
                {guardando && <CircleNotch className="w-5 h-5 animate-spin" />}
                {guardando ? 'Guardando...' : 'Guardar tarjeta'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
