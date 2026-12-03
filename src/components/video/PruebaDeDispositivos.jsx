import { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { VideoCamera, VideoCameraSlash, Microphone, MicrophoneSlash, Check, DeviceMobile } from '@phosphor-icons/react'
import { consultationEventsService } from '../../services/consultationEventsService'
import { inicialesDe } from '../../lib/format'

/**
 * Prueba de cámara y micrófono antes de entrar a la videoconsulta (2026-12-03).
 *
 * Sale del caso real de la consulta 51c075cb: la profesional entró desde una
 * computadora sin cámara (Daily: "Requested device not found" cada vez que la
 * quiso prender) y la paciente se fue al minuto sin verla ni escucharla.
 *
 * "Avisar y probar" (decisión de Mateo): muestra la imagen propia y una
 * barrita que se mueve al hablar; si falta algo o el permiso está negado, lo
 * dice sin jerga y sugiere el celular (en la compu, con un QR al mismo link).
 * NUNCA bloquea: siempre se puede entrar igual.
 *
 * Al entrar deja un `device_check` en la bitácora de la consulta con lo que
 * encontró (y si el micrófono captó sonido), para verlo desde soporte.
 *
 * Diseño: versión A de Felipe ("espejo y panel").
 */

const BARRAS = ['h-2', 'h-3', 'h-4', 'h-5', 'h-4', 'h-6', 'h-5', 'h-4', 'h-6', 'h-3', 'h-4', 'h-2']

function navegador() {
  const ua = navigator.userAgent || ''
  const so = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android'
    : /Windows NT 6\.[23]/.test(ua) ? 'Windows 8' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : 'otro'
  const nav = /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Edg\//.test(ua) ? 'Edge'
    : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'otro'
  return { so, nav }
}

/** 'ok' | 'no_encontrada' | 'bloqueada' | 'en_uso' | 'error' */
function estadoDeError(e) {
  const n = e?.name ?? ''
  if (n === 'NotFoundError' || n === 'OverconstrainedError' || n === 'DevicesNotFoundError') return 'no_encontrada'
  if (n === 'NotAllowedError' || n === 'PermissionDeniedError' || n === 'SecurityError') return 'bloqueada'
  if (n === 'NotReadableError' || n === 'TrackStartError') return 'en_uso'
  return 'error'
}

async function pedir(constraints) {
  try {
    const s = await navigator.mediaDevices.getUserMedia(constraints)
    return { stream: s, estado: 'ok' }
  } catch (e) {
    return { stream: null, estado: estadoDeError(e), error: e?.name ?? String(e) }
  }
}

function comoDesbloquear({ so, nav }) {
  if (so === 'iOS') return 'En Safari, tocá aA › Configuración del sitio › Permitir cámara y micrófono.'
  if (so === 'Android') return 'Tocá el candado al lado de la dirección › Permisos, y permití cámara y micrófono.'
  if (nav === 'Safari') return 'En Safari › Configuración para este sitio web, permití cámara y micrófono.'
  return 'Tocá el candado al lado de la dirección y permití cámara y micrófono.'
}

/**
 * @param {object} props
 * @param {string} props.consultationId
 * @param {'patient'|'professional'} props.rol
 * @param {string} [props.actorId]
 * @param {string} [props.nombreOtro]   — con quién es la consulta
 * @param {string} [props.detalle]      — línea chica debajo del nombre (especialidad · hora)
 * @param {string} props.linkCelular    — el mismo link de la consulta, para el QR
 * @param {() => void} props.onEntrar
 */
export default function PruebaDeDispositivos({ consultationId, rol, actorId, nombreOtro, detalle, linkCelular, onEntrar }) {
  const videoRef = useRef(null)
  const streamsRef = useRef([])
  const audioCtxRef = useRef(null)
  const rafRef = useRef(null)
  const maxNivelRef = useRef(0)
  const [cam, setCam] = useState('probando')
  const [mic, setMic] = useState('probando')
  const [nivel, setNivel] = useState(0) // 0..BARRAS.length
  const [sinSonido, setSinSonido] = useState(false)
  const [qr, setQr] = useState(null)
  const [intento, setIntento] = useState(0)
  const [info] = useState(navegador)
  const esCompu = typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches

  const soltar = useCallback(() => {
    cancelAnimationFrame(rafRef.current)
    streamsRef.current.forEach(s => s.getTracks().forEach(t => t.stop()))
    streamsRef.current = []
    audioCtxRef.current?.close().catch(() => {})
    audioCtxRef.current = null
  }, [])

  // La prueba. Se pide todo junto (un solo cartel de permiso); si falla, cada
  // cosa por separado para saber cuál es la que falta.
  useEffect(() => {
    let vivo = true
    setCam('probando'); setMic('probando'); setSinSonido(false); maxNivelRef.current = 0
    ;(async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        if (vivo) { setCam('error'); setMic('error') }
        return
      }
      let video = null, audio = null
      const juntos = await pedir({ video: true, audio: true })
      if (juntos.stream) {
        video = audio = juntos.stream
        if (vivo) { setCam('ok'); setMic('ok') }
      } else {
        const [v, a] = [await pedir({ video: true }), await pedir({ audio: true })]
        video = v.stream; audio = a.stream
        if (vivo) { setCam(v.estado); setMic(a.estado) }
      }
      streamsRef.current = [...new Set([video, audio].filter(Boolean))]
      if (!vivo) { soltar(); return }
      if (video && videoRef.current) videoRef.current.srcObject = video

      if (audio) {
        const Ctx = window.AudioContext || window.webkitAudioContext
        if (!Ctx) return
        const ctx = new Ctx()
        audioCtxRef.current = ctx
        // Sin un gesto previo (se abrió desde un aviso) el contexto arranca
        // suspendido y la barra mediría silencio: se reanuda acá y al primer toque.
        ctx.resume?.().catch(() => {})
        const analizador = ctx.createAnalyser()
        analizador.fftSize = 512
        ctx.createMediaStreamSource(audio).connect(analizador)
        const datos = new Uint8Array(analizador.fftSize)
        let ultimo = 0
        const inicio = performance.now()
        const medir = (t) => {
          analizador.getByteTimeDomainData(datos)
          let suma = 0
          for (const x of datos) { const d = (x - 128) / 128; suma += d * d }
          const rms = Math.sqrt(suma / datos.length)
          maxNivelRef.current = Math.max(maxNivelRef.current, rms)
          if (t - ultimo > 70) {
            ultimo = t
            setNivel(Math.min(BARRAS.length, Math.round(rms * 60)))
            // Seis segundos sin un solo pico: el micrófono está pero no capta.
            // Sólo se juzga con el contexto andando.
            if (t - inicio > 6000 && ctx.state === 'running') setSinSonido(maxNivelRef.current < 0.02)
          }
          rafRef.current = requestAnimationFrame(medir)
        }
        rafRef.current = requestAnimationFrame(medir)
      }
    })()
    return () => { vivo = false; soltar() }
  }, [intento, soltar])

  useEffect(() => {
    if (!esCompu || !linkCelular || cam === 'ok' || cam === 'probando') return
    QRCode.toDataURL(linkCelular, { width: 360, margin: 1 }).then(setQr).catch(() => setQr(null))
  }, [esCompu, linkCelular, cam])

  const entrar = () => {
    consultationEventsService.log(consultationId, 'device_check', {
      camara: cam, microfono: mic,
      sonido: mic === 'ok' ? (maxNivelRef.current >= 0.02 ? 'capta' : 'sin_sonido') : null,
      nivel_max: Math.round(maxNivelRef.current * 1000) / 1000,
      navegador: `${info.nav} · ${info.so}`,
      dispositivo: esCompu ? 'computadora' : 'celular',
    }, { id: actorId, role: rol })
    soltar()
    onEntrar()
  }

  const probando = cam === 'probando' || mic === 'probando'
  const bloqueada = cam === 'bloqueada' || mic === 'bloqueada'
  const falta = cam !== 'ok' || mic !== 'ok'

  let titulo = 'Te vemos y te escuchamos.'
  let bajada = null
  if (probando) titulo = 'Probando cámara y micrófono…'
  else if (bloqueada) {
    titulo = cam === 'bloqueada' && mic === 'bloqueada' ? 'Tu cámara y tu micrófono están bloqueados.'
      : cam === 'bloqueada' ? 'Tu cámara está bloqueada.' : 'Tu micrófono está bloqueado.'
    bajada = comoDesbloquear(info)
  } else if (cam !== 'ok' && mic !== 'ok') {
    titulo = esCompu ? 'No encontramos cámara ni micrófono en esta computadora.' : 'No encontramos cámara ni micrófono.'
    bajada = esCompu ? 'Entrá desde tu celular: escaneá el código.' : 'Probá desde otro celular o computadora.'
  } else if (cam !== 'ok') {
    titulo = cam === 'en_uso' ? 'Otra aplicación está usando la cámara.'
      : esCompu ? 'No encontramos una cámara en esta computadora.' : 'No encontramos la cámara.'
    bajada = cam === 'en_uso' ? 'Cerrala y volvé a probar, o entrá desde tu celular.' : 'Podés entrar sólo con audio, o desde tu celular.'
  } else if (mic !== 'ok') {
    titulo = mic === 'en_uso' ? 'Otra aplicación está usando el micrófono.' : 'No encontramos un micrófono.'
    bajada = 'Sin micrófono no te van a escuchar. Probá desde tu celular.'
  } else if (sinSonido) {
    titulo = 'No te escuchamos.'
    bajada = 'Hablá para probar. Si la barra no se mueve, revisá que el micrófono no esté silenciado.'
  }

  const etiqueta = (e) => ({
    ok: null, probando: 'Probando…', no_encontrada: 'No encontrada', bloqueada: 'Bloqueada',
    en_uso: 'En uso', error: 'No disponible',
  })[e]

  const Medidor = ({ claro = false }) => (
    <span className="flex items-center gap-[3px]" aria-hidden>
      {BARRAS.map((h, i) => (
        <span key={i} className={`w-[3px] rounded-full ${h} ${
          i < nivel ? 'bg-brand' : claro ? 'bg-white/40' : 'bg-text-primary/15'
        }`} />
      ))}
    </span>
  )

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-bg-primary" onPointerDown={() => audioCtxRef.current?.resume?.().catch(() => {})}>
      <div className="min-h-full mx-auto max-w-5xl flex flex-col sm:flex-row sm:items-center gap-6 sm:gap-12 px-4 py-4 sm:px-8 sm:py-8">
        {/* Espejo — o el QR, si no hay cámara en la compu */}
        <div className="relative sm:flex-[1.3] aspect-[4/5] sm:aspect-auto sm:h-[min(78vh,620px)] max-h-[52vh] sm:max-h-none rounded-[28px] overflow-hidden bg-[#EFECE6] flex items-center justify-center">
          <video
            ref={videoRef}
            autoPlay playsInline muted
            className={`absolute inset-0 w-full h-full object-cover -scale-x-100 ${cam === 'ok' ? '' : 'hidden'}`}
          />
          {cam !== 'ok' && !probando && (esCompu && qr ? (
            <div className="flex flex-col items-center gap-4 px-6 text-center">
              <img src={qr} alt="Código para entrar desde el celular" className="w-44 h-44 rounded-2xl bg-white p-3" />
              <span className="flex items-center gap-2 text-[14px] text-text-primary">
                <DeviceMobile className="w-4 h-4" /> Escaneá con tu celular para entrar desde ahí
              </span>
            </div>
          ) : (
            <VideoCameraSlash className="w-12 h-12 text-[#C9705A]" />
          ))}
          {cam === 'ok' && mic === 'ok' && (
            <span className="sm:hidden absolute left-3 bottom-3 flex items-center gap-2 rounded-full bg-black/35 backdrop-blur px-3 py-2">
              <Microphone className="w-4 h-4 text-white" /> <Medidor claro />
            </span>
          )}
        </div>

        {/* Panel */}
        <div className="sm:flex-1 flex flex-col gap-5 pb-2">
          {nombreOtro && (
            <div className="flex items-center gap-3">
              <span className="w-8 h-8 rounded-full bg-brand-muted text-brand text-[12px] flex items-center justify-center">
                {inicialesDe(nombreOtro)}
              </span>
              <span className="leading-tight">
                <span className="block text-[14px] text-text-primary">{nombreOtro}</span>
                {detalle && <span className="block text-[12px] text-text-secondary">{detalle}</span>}
              </span>
            </div>
          )}

          <div>
            <h1 className="font-serif font-light text-[28px] sm:text-[34px] leading-[1.1] text-text-primary">{titulo}</h1>
            {bajada && <p className="mt-2 text-[14px] text-text-secondary leading-relaxed">{bajada}</p>}
          </div>

          <div className="hidden sm:flex flex-col gap-2">
            {[
              ['Cámara', cam, cam === 'ok' ? VideoCamera : VideoCameraSlash],
              ['Micrófono', mic, mic === 'ok' ? Microphone : MicrophoneSlash],
            ].map(([nombre, estado, Icono]) => (
              <div key={nombre} className="flex items-center justify-between rounded-2xl bg-bg-secondary px-4 py-3">
                <span className={`flex items-center gap-3 text-[14px] ${estado === 'ok' || estado === 'probando' ? 'text-text-primary' : 'text-[#C9705A]'}`}>
                  <Icono className="w-4 h-4" /> {nombre}
                </span>
                {nombre === 'Micrófono' && estado === 'ok'
                  ? (sinSonido ? <span className="text-[13px] text-[#C9705A]">Sin sonido</span> : <Medidor />)
                  : estado === 'ok'
                    ? <span className="flex items-center gap-1 text-[13px] text-brand"><Check className="w-3.5 h-3.5" /> Lista</span>
                    : <span className={`text-[13px] ${estado === 'probando' ? 'text-text-secondary' : 'text-[#C9705A]'}`}>{etiqueta(estado)}</span>}
              </div>
            ))}
          </div>

          <div className="flex flex-col gap-2 mt-auto sm:mt-2">
            {bloqueada && (
              <button onClick={() => setIntento(n => n + 1)} className="w-full py-4 rounded-full bg-brand text-white text-[16px] hover:bg-brand-hover active:scale-[0.99] transition">
                Volver a probar
              </button>
            )}
            <button
              onClick={entrar}
              className={bloqueada
                ? 'w-full py-3 text-[15px] text-text-primary'
                : 'w-full py-4 rounded-full bg-brand text-white text-[16px] hover:bg-brand-hover active:scale-[0.99] transition'}
            >
              {bloqueada || (falta && !probando) ? 'Entrar igual' : 'Entrar a la consulta'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
