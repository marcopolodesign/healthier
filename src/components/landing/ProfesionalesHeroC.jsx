import { Link } from 'react-router-dom'
import { ArrowRight, ArrowDown, VideoCamera, MapPin } from '@phosphor-icons/react'
import { CompanyLogo } from '../common/CompanyLogo'

// Primera pantalla de /landing/profesionales, versión de Kontext `?kv=c` (maqueta aprobada 2026-12-29, "profesionales 2").
// Reemplaza la barra fija y el hero actuales; el resto de la página no cambia.
// Foto provisoria (sale del anuncio): public/images/landing/kontext-provisoria-hero-profesional-*.webp.
// Los botones son <Link> → <a href="/registro-profesional">: ese href exacto es el selector del embudo de Kontext.

const IMG = '/images/landing/kontext-provisoria-hero-profesional-'

const AGENDA = [
  { hora: '10:00', nombre: 'Camila Benítez', icon: VideoCamera, modalidad: 'Videoconsulta' },
  { hora: '16:30', nombre: 'Tomás Giménez', icon: MapPin, modalidad: 'Consultorio' },
  { hora: '18:00', nombre: 'Lucía Fernández', icon: VideoCamera, modalidad: 'Videoconsulta' },
]

export function ProfesionalesHeroC() {
  return (
    <header className="relative bg-[#F6F5F0] text-[17px] leading-[1.45] text-[#2D2A26] min-[900px]:h-[816px] min-[900px]:text-lg">
      <div className="absolute inset-x-0 top-0 z-[3] text-[#F6F5F0] min-[900px]:text-[#2D2A26]">
        <div className="mx-auto flex h-16 w-full max-w-[1200px] items-center justify-between px-5 text-[15px] min-[900px]:h-[84px] min-[900px]:px-10 min-[900px]:text-base">
          <Link to="/" aria-label="Healthier">
            <CompanyLogo inverted className="h-auto w-[88px] min-[900px]:hidden" />
            <CompanyLogo className="hidden h-auto w-[112px] min-[900px]:block" />
          </Link>
          <Link to="/login?entry_intent=profesional" className="py-3 min-[900px]:text-[#F6F5F0]">Ya soy profesional</Link>
        </div>
      </div>

      <div className="relative h-[330px] overflow-hidden bg-[#6B8B63] min-[900px]:absolute min-[900px]:inset-y-4 min-[900px]:right-4 min-[900px]:h-auto min-[900px]:w-[calc(50%-16px)] min-[900px]:rounded-[32px]">
        <img
          src={`${IMG}1080.webp`}
          srcSet={`${IMG}640.webp 640w, ${IMG}1080.webp 1080w`}
          sizes="(min-width: 1752px) calc(50vw + 24px), (min-width: 900px) 900px, 440px"
          width="1080" height="1080"
          alt="Médica atendiendo desde su notebook"
          fetchPriority="high"
          decoding="async"
          className="absolute -top-[22px] right-0 h-[440px] w-[440px] max-w-none min-[441px]:[mask-image:linear-gradient(90deg,transparent,#000_25%)] min-[900px]:[mask-image:none] min-[900px]:-right-10 min-[900px]:-top-[60px] min-[900px]:h-[max(900px,calc(50vw+24px))] min-[900px]:w-[max(900px,calc(50vw+24px))]"
        />
        {/* Oscurece apenas el borde superior para que el texto blanco sobre la foto llegue a contraste AA */}
        <div className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-[linear-gradient(rgba(24,33,22,.6),transparent)]" />
      </div>

      <div className="relative mx-auto w-full max-w-[1200px] px-5 pb-7 pt-[22px] min-[900px]:grid min-[900px]:grid-cols-2 min-[900px]:px-10 min-[900px]:pb-0 min-[900px]:pt-[140px]">
        <div className="min-[900px]:pr-12">
          <div className="text-sm font-medium uppercase leading-[1.3] tracking-[.07em] text-[#3F6B45] min-[900px]:text-[15px]">Médicos de toda Latinoamérica</div>
          <h1 className="mt-2.5 text-[34px] font-light leading-[1.1] tracking-[-.015em] text-balance min-[900px]:mt-5 min-[900px]:text-[58px] min-[900px]:leading-[1.05]">
            Atendés desde donde quieras, con tu agenda y a tu ritmo.
          </h1>
          <p className="mb-[18px] mt-2.5 text-pretty text-[#5D5A53] min-[900px]:mb-[30px] min-[900px]:mt-[22px] min-[900px]:text-[21px]">
            Sin horarios fijos ni días obligatorios. En consultorio o por telemedicina, junto a una red de profesionales verificados.
          </p>
          <Link to="/registro-profesional" className="flex h-14 w-full items-center justify-center gap-2.5 rounded-[28px] bg-[#2B2825] px-7 text-[17px] font-medium leading-none text-[#F6F5F0] min-[900px]:inline-flex min-[900px]:w-auto min-[900px]:px-8">
            Sumarme como profesional <ArrowRight size={18} aria-hidden="true" />
          </Link>
          <div className="mt-1.5 flex items-center justify-between text-base min-[900px]:mt-3.5 min-[900px]:justify-start min-[900px]:gap-7">
            <span>Alta gratuita</span>
            <a href="#funcionalidades" className="inline-flex min-h-11 items-center gap-2">Ver cómo funciona <ArrowDown size={20} aria-hidden="true" /></a>
          </div>
        </div>

        <div className="mt-5 overflow-hidden rounded-[20px] bg-white px-[18px] pb-1.5 pt-4 font-serif text-[15px] leading-[1.3] text-[#2D2A26] min-[900px]:absolute min-[900px]:left-[calc(50%+40px)] min-[900px]:top-14 min-[900px]:z-[2] min-[900px]:m-0 min-[900px]:w-[310px]">
          <h2 className="mb-1 text-sm font-normal leading-[1.3] text-[#5D5A53]">Viernes, 30 de octubre</h2>
          {AGENDA.map(({ hora, nombre, icon: Icon, modalidad }, i) => (
            <div key={hora} className={`grid grid-cols-[62px_1fr] items-baseline py-[11px] text-[17px] ${i > 0 ? 'border-t border-[#ECEAE3]' : ''}`}>
              <b className="font-normal tabular-nums">{hora}</b>
              <span>{nombre}<em className="mt-[3px] flex items-center gap-1.5 text-sm not-italic text-[#2F6B45]"><Icon size={16} aria-hidden="true" />{modalidad}</em></span>
            </div>
          ))}
        </div>
      </div>
    </header>
  )
}
