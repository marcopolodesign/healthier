import { useEffect } from 'react'
import { Link, useLocation } from 'react-router-dom'
import {
  ArrowRight, Plus, SealCheck, Microphone, VideoCamera, PhoneDisconnect,
  Pill, ClipboardText, ChartLineUp, FileText,
} from '@phosphor-icons/react'
import { CompanyLogo } from '../../components/common/CompanyLogo'
import { SUPPORT_PHONE_DISPLAY, supportWhatsAppLink } from '../../lib/support'
import { captureUtms } from '../../lib/utms'

// Landing de pacientes para la prueba de Kontext (maqueta aprobada 2026-12-29, "pacientes 1").
// Parte del anuncio «Sin obra social. Sin cuotas. Sin vueltas.». Las fotos son provisorias
// (salen de los anuncios): public/images/landing/kontext-provisoria-*.webp.
// Los botones son <Link to="/registro"> → <a href="/registro">: ese href exacto es el selector del embudo de Kontext.

const IMG = '/images/landing/kontext-provisoria-'
const dosAnchos = (nombre, a, b) => ({ src: `${IMG}${nombre}-${b}.webp`, srcSet: `${IMG}${nombre}-${a}.webp ${a}w, ${IMG}${nombre}-${b}.webp ${b}w` })

const BOVEDA = [
  { icon: ClipboardText, label: 'Historia clínica' },
  { icon: Pill, label: 'Recetas' },
  { icon: ChartLineUp, label: 'Análisis' },
  { icon: FileText, label: 'Estudios' },
]

const FAQ = [
  { q: '¿Hace falta obra social?', a: 'No. La consulta se paga de forma particular, solo cuando la usás.' },
  { q: '¿La cuenta tiene costo?', a: 'No. Crear la cuenta es gratis y no hay cuotas mensuales.' },
  { q: '¿Cómo llega la receta?', a: 'Si el médico la indica, la receta electrónica queda en tu cuenta al terminar la consulta.' },
  { q: '¿Sirve para una emergencia?', a: 'No reemplaza a una guardia. Ante riesgo de vida, llamá al 107 o al número de emergencias de tu zona.' },
]

const H2 = 'font-light text-[34px] leading-[1.1] tracking-[-.015em] text-balance min-[900px]:text-[52px]'
const BTN = 'flex w-full h-14 items-center justify-center gap-2.5 rounded-[28px] bg-[#F6F5F0] px-7 text-[17px] font-medium leading-none text-[#2B2825] min-[900px]:inline-flex min-[900px]:w-auto min-[900px]:px-8'
const COL = 'mx-auto w-full max-w-[1200px] px-5 min-[900px]:px-10'

function Boveda({ className = '' }) {
  return (
    <div className={`grid grid-cols-2 gap-2 font-serif ${className}`}>
      {BOVEDA.map(({ icon: Icon, label }) => (
        <div key={label} className="flex min-h-[104px] flex-col justify-between rounded-2xl bg-white p-4 text-[17px] leading-[1.3] text-[#2D2A26]">
          <Icon size={24} className="text-[#2F6B45]" aria-hidden="true" />
          {label}
        </div>
      ))}
    </div>
  )
}

export default function LandingConsultaOnline() {
  useEffect(() => { captureUtms() }, [])
  // Mostrada en la home por Kontext (`/?kv=c`), el logo conserva la versión: sin el parámetro pasaría a la home de siempre en la misma visita.
  const { pathname, search } = useLocation()
  const inicio = pathname === '/' ? { pathname: '/', search } : '/'
  const hero = dosAnchos('hero-paciente', 640, 1080)
  const videollamada = dosAnchos('videollamada', 480, 900)
  const inset = dosAnchos('paciente-inset', 240, 400)
  const receta = dosAnchos('receta', 540, 1080)
  const boveda = dosAnchos('boveda', 480, 916)

  return (
    <div className="bg-[#FDFCF9] text-[17px] leading-[1.45] text-[#2D2A26] min-[900px]:text-lg">

      {/* Primera pantalla */}
      <header className="relative h-[177.78vw] overflow-hidden bg-[#474641] text-[#F6F5F0] min-[480px]:h-[620px] min-[900px]:h-[816px] min-[900px]:bg-[#4b4a46]">
        {/* De 480 a 899px la foto se corre hacia arriba y el alto queda fijo: el botón entra en la primera pantalla y el que trae impreso la foto provisoria (81 % de su alto) queda afuera. */}
        <img
          src={hero.src}
          srcSet={hero.srcSet}
          sizes="(min-width: 1660px) calc(50vw + 170px), (min-width: 900px) 1000px, 100vw"
          width="1080" height="1920"
          alt="Hombre hablando por celular en el sillón de su casa"
          fetchPriority="high"
          decoding="async"
          className="absolute left-0 top-0 h-full w-full max-w-none object-cover min-[480px]:top-[calc(330px-81.8vw)] min-[480px]:h-[177.78vw] min-[900px]:left-[calc(50%-170px)] min-[900px]:top-[-574px] min-[900px]:h-[1778px] min-[900px]:w-[max(1000px,calc(50vw+170px))] min-[900px]:[mask-image:linear-gradient(90deg,transparent,#000_40%)]"
        />
        {/* Velo para el texto sobre la foto: en escritorio también a la izquierda, donde el título llega a la pared clara (la maqueta lo dejaba en ~1,3:1 a 2,7:1) */}
        <div className="absolute inset-x-0 top-0 bottom-[48%] z-[1] bg-[linear-gradient(rgba(58,56,52,.5),rgba(58,56,52,.62)_72%,transparent)] min-[480px]:bottom-[22%] min-[900px]:bottom-0 min-[900px]:bg-[linear-gradient(rgba(58,56,52,.6),transparent_20%),linear-gradient(90deg,rgba(75,74,70,.8),rgba(75,74,70,.7)_50%,transparent_85%)]" />

        <div className={`${COL} relative z-[3] flex h-16 items-center justify-between text-[15px] min-[900px]:h-[84px] min-[900px]:text-base`}>
          <Link to={inicio} aria-label="Healthier"><CompanyLogo inverted className="h-auto w-[88px] min-[900px]:w-[112px]" /></Link>
          <Link to="/login" className="py-3">Iniciar sesión</Link>
        </div>

        <div className={`${COL} relative z-[2] pt-1 min-[900px]:pt-[130px]`}>
          <span className="inline-block rounded-[20px] bg-[#7CB38B] px-[15px] py-2 text-[13px] font-medium uppercase leading-none tracking-[.06em] text-[#1d2a1c] min-[900px]:px-[18px] min-[900px]:py-2.5 min-[900px]:text-[15px]">
            Pagás solo cuando lo usás
          </span>
          <h1 className="mt-4 whitespace-nowrap text-[min(8.45vw,40px)] font-light leading-[1.1] tracking-[-.02em] min-[900px]:mt-6 min-[900px]:text-[64px] min-[900px]:leading-[1.05]">
            Sin obra social.<br />Sin cuotas. Sin vueltas.
          </h1>
          <p className="mt-3 text-lg leading-[1.4] min-[900px]:mt-[22px] min-[900px]:max-w-[30ch] min-[900px]:text-[22px]">
            Un profesional verificado en minutos y la receta en el acto.
          </p>
        </div>

        <div className="absolute inset-x-5 top-[calc(145.1vw-9px)] z-[2] min-[480px]:relative min-[480px]:inset-x-auto min-[480px]:top-auto min-[480px]:mt-6 min-[480px]:px-5 min-[900px]:mx-auto min-[900px]:mt-[34px] min-[900px]:max-w-[1200px] min-[900px]:px-10">
          <Link to="/registro" className={`${BTN} min-[480px]:max-w-[320px]`}>Probá Healthier <ArrowRight size={18} aria-hidden="true" /></Link>
          <div className="mt-3 text-[15px] min-[900px]:mt-3.5">Crear la cuenta es gratis.</div>
        </div>
      </header>

      <main>
        <section className="bg-[#7CB38B] py-[72px] text-[#1d2a1c] min-[900px]:py-28">
          <div className={`${COL} min-[900px]:grid min-[900px]:grid-cols-[7fr_5fr] min-[900px]:items-end min-[900px]:gap-10`}>
            <h2 className={H2}>Sin cuotas mensuales</h2>
            <p className="mt-3 max-w-[26ch] text-[19px] min-[900px]:m-0 min-[900px]:text-[22px]">Pagás solo cuando lo usás. Crear la cuenta es gratis.</p>
          </div>
        </section>

        {/* Profesional verificado: la videollamada a la izquierda en escritorio */}
        <section className="bg-[#F6F5F0]">
          <div className="min-[900px]:grid min-[900px]:grid-cols-2 min-[900px]:items-center">
            <div className="px-5 pb-7 pt-16 min-[900px]:order-2 min-[900px]:p-0 min-[900px]:pl-24 min-[900px]:pr-10">
              <h2 className={H2}>Profesional verificado</h2>
              <p className="mt-3 max-w-[34ch] text-pretty min-[900px]:mt-[18px] min-[900px]:text-xl">Por videollamada, estés donde estés, en minutos. Con turno o en el momento, según disponibilidad.</p>
              <p className="mt-3 max-w-[34ch] text-pretty min-[900px]:mt-[18px] min-[900px]:text-xl">Título y matrícula se validan antes de publicar cada perfil.</p>
            </div>
            <div className="relative h-[480px] overflow-hidden font-serif min-[900px]:h-[640px]">
              <img src={videollamada.src} srcSet={videollamada.srcSet} sizes="(min-width: 900px) 50vw, 100vw" width="900" height="900" loading="lazy" decoding="async" alt="Médica saludando en una videollamada" className="h-full w-full object-cover" />
              <img src={inset.src} srcSet={inset.srcSet} sizes="140px" width="400" height="400" loading="lazy" decoding="async" alt="" className="absolute right-3.5 top-3.5 z-[2] aspect-[3/4] h-auto w-[27%] rounded-2xl object-cover object-[78%_40%]" />
              <div className="pointer-events-none absolute inset-x-0 bottom-0 top-[55%] bg-[linear-gradient(transparent,rgba(24,33,22,.78))]" />
              <div className="absolute bottom-[92px] left-4 z-[2] text-lg leading-tight text-white">
                Medicina general
                <span className="mt-1 flex items-center gap-1.5 text-sm"><SealCheck size={16} weight="fill" className="text-[#C9E489]" aria-hidden="true" />Matrícula verificada</span>
              </div>
              <div className="absolute inset-x-0 bottom-5 z-[2] flex justify-center gap-3.5" aria-hidden="true">
                <i className="grid size-[54px] place-items-center rounded-full bg-white/[.24] text-white"><Microphone size={20} /></i>
                <i className="grid size-[54px] place-items-center rounded-full bg-white/[.24] text-white"><VideoCamera size={20} weight="fill" /></i>
                <i className="grid size-[54px] place-items-center rounded-full bg-[#C9443F] text-white"><PhoneDisconnect size={20} weight="fill" /></i>
              </div>
            </div>
          </div>
        </section>

        {/* Receta */}
        <section className="bg-[#2B2825] text-[#F6F5F0]">
          <div className="min-[900px]:grid min-[900px]:grid-cols-2 min-[900px]:items-center">
            <div className="px-5 pb-7 pt-16 min-[900px]:p-0 min-[900px]:pl-[max(40px,calc(50vw-560px))] min-[900px]:pr-10">
              <h2 className={H2}>Receta en la app</h2>
              <p className="mt-3 max-w-[34ch] text-pretty min-[900px]:mt-[18px] min-[900px]:text-xl">Si el médico la indica, la receta electrónica queda en tu app en el acto.</p>
            </div>
            <div className="relative">
              <img src={receta.src} srcSet={receta.srcSet} sizes="(min-width: 900px) 50vw, 100vw" width="1080" height="770" loading="lazy" decoding="async" alt="Mujer mirando el celular en la cocina" className="h-[540px] w-full object-cover object-[72%_0] min-[900px]:h-[640px]" />
              <div className="absolute inset-x-5 bottom-5 overflow-hidden rounded-[20px] bg-white p-[18px] font-serif text-[15px] leading-[1.3] text-[#2D2A26] min-[900px]:inset-x-auto min-[900px]:bottom-10 min-[900px]:right-10 min-[900px]:w-[350px]">
                <div className="mb-3 flex items-center gap-2.5 text-[17px] text-[#2F6B45]"><Pill size={20} aria-hidden="true" />Tu receta</div>
                <span className="block py-3"><b className="block text-[17px] font-normal">Ibuprofeno 600 mg</b><span className="block text-sm text-[#5D5A53] text-balance">1 comprimido cada 8 horas con las comidas</span></span>
                <span className="block border-t border-[#ECEAE3] py-3"><b className="block text-[17px] font-normal">Amoxicilina 500 mg</b><span className="block text-sm text-[#5D5A53] text-balance">1 comprimido cada 8 horas durante 7 días</span></span>
              </div>
            </div>
          </div>
        </section>

        {/* Bóveda */}
        <section className="bg-[#F6F5F0]">
          <div className="min-[900px]:grid min-[900px]:grid-cols-2 min-[900px]:items-center">
            <div className="px-5 pb-7 pt-16 min-[900px]:order-2 min-[900px]:p-0 min-[900px]:pl-24 min-[900px]:pr-10">
              <h2 className={H2}>Bóveda Clínica</h2>
              <p className="mt-3 max-w-[34ch] text-pretty min-[900px]:mt-[18px] min-[900px]:text-xl">Tus estudios y recetas, ordenados en un solo lugar.</p>
              <Boveda className="mt-8 hidden max-w-[460px] min-[900px]:grid" />
            </div>
            <img src={boveda.src} srcSet={boveda.srcSet} sizes="(min-width: 900px) 50vw, 100vw" width="916" height="770" loading="lazy" decoding="async" alt="Hombre mirando el celular en su casa" className="h-[420px] w-full object-cover min-[900px]:h-[640px] min-[900px]:object-[50%_40%]" />
            <Boveda className="p-5 min-[900px]:hidden" />
          </div>
        </section>

        {/* Preguntas frecuentes: <details> nativo, se opera con teclado */}
        <section className="py-[72px] min-[900px]:py-28">
          <div className={`${COL} min-[900px]:grid min-[900px]:grid-cols-[5fr_7fr] min-[900px]:gap-10`}>
            <h2 className={`${H2} mb-5`}>Preguntas frecuentes</h2>
            <div>
              {FAQ.map(({ q, a }, i) => (
                <details key={q} open={i === 0} className={`group py-5 ${i > 0 ? 'border-t border-[#2D2A26]/10' : 'min-[900px]:pt-2'}`}>
                  <summary className="flex cursor-pointer list-none justify-between gap-4 text-[18px] font-medium leading-[1.35] marker:hidden min-[900px]:text-xl [&::-webkit-details-marker]:hidden">
                    {q}<Plus size={20} className="shrink-0" aria-hidden="true" />
                  </summary>
                  <p className="mt-2.5 max-w-[60ch] text-pretty text-[#5D5A53]">{a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section className="bg-[#2B2825] py-[72px] text-[#F6F5F0] min-[900px]:py-28">
          <div className={`${COL} min-[900px]:flex min-[900px]:items-center min-[900px]:justify-between`}>
            <div>
              <h2 className={H2}>Tu salud, más cerca.</h2>
              <p className="mb-7 mt-3 min-[900px]:mb-0">Crear la cuenta es gratis. Con Google o con tu email.</p>
            </div>
            <Link to="/registro" className={BTN}>Probá Healthier <ArrowRight size={18} aria-hidden="true" /></Link>
          </div>
        </section>
      </main>

      <footer className="bg-[#1f1d1a] pb-12 pt-10 text-sm leading-[1.6] text-white">
        <div className={`${COL} flex flex-col gap-[18px] min-[900px]:flex-row min-[900px]:items-start min-[900px]:justify-between`}>
          <CompanyLogo inverted className="h-auto w-[88px] min-[900px]:w-[112px]" />
          <nav className="flex flex-wrap gap-x-6 gap-y-1.5">
            {/* Páginas estáticas (public/*.html): con <a>, no <Link>, para que las sirva el servidor. */}
            <a href="/terminos">Términos y condiciones</a>
            <a href="/privacidad">Política de privacidad</a>
            <a href={supportWhatsAppLink('Hola, quiero hacer una consulta sobre Healthier:')} target="_blank" rel="noreferrer">WhatsApp {SUPPORT_PHONE_DISPLAY}</a>
          </nav>
          <div>© 2026 Healthier · United Health S.A. · Buenos Aires, Argentina<br />Ley 26.529 · Ley 27.553 · Ley 25.326</div>
        </div>
      </footer>
    </div>
  )
}
