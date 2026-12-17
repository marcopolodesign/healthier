import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { CircleNotch } from '@phosphor-icons/react'
import { toast } from '../../components/Toast'
import { guardiaService } from '../../services/guardiaService'
import IncluirPruebaToggle from '../../components/super-admin/IncluirPruebaToggle'
import { useIncluirPrueba } from '../../hooks/useIncluirPrueba'
import {
  hoyAR, lunesDe, sumarDias, diasDesde, inicioDia, etiquetaRango, etiquetaDiaLarga,
  abreviaturas, porcentajeCubierto, hayPedidosSinDato,
} from '../../lib/guardia'
import { Leyenda, Segmentado, NavFecha } from '../../components/super-admin/guardia/piezas'
import SemanaEscritorio from '../../components/super-admin/guardia/SemanaEscritorio'
import DiaEscritorio from '../../components/super-admin/guardia/DiaEscritorio'
import CalendarioCelular from '../../components/super-admin/guardia/CalendarioCelular'
import PanelFranja from '../../components/super-admin/guardia/PanelFranja'

/**
 * Guardia on demand — /super-admin/guardia (migración 271, mocks aprobados en
 * docs/reports/guardia-ondemand/final-*).
 *
 * Por vertical con consulta inmediata y por franja: verde si hubo al menos un
 * profesional conectado, gris si no hubo nadie, punto rojo si un pedido quedó
 * sin atender ("Sin disponibilidad" o "Nadie aceptó"). Al tocar una franja se
 * abre el detalle: los pedidos y quién estuvo en línea.
 *
 * Escritorio: Semana (celdas de 1 h) o Día (franjas de 5 min, una fila por
 * profesional). Celular: calendario de 1 o 3 días, con la hoja desde abajo.
 */

const ESCRITORIO = '(min-width: 768px)'

function useEsEscritorio() {
  const [es, setEs] = useState(() => typeof window !== 'undefined' && window.matchMedia(ESCRITORIO).matches)
  useEffect(() => {
    const mq = window.matchMedia(ESCRITORIO)
    const cambio = () => setEs(mq.matches)
    mq.addEventListener('change', cambio)
    return () => mq.removeEventListener('change', cambio)
  }, [])
  return es
}

export default function SuperAdminGuardia() {
  const esEscritorio = useEsEscritorio()
  const [incluirPrueba] = useIncluirPrueba()
  const hoy = hoyAR()
  const [vistaEscritorio, setVistaEscritorio] = useState('semana')
  const [diasCelular, setDiasCelular] = useState(3)
  const [fecha, setFecha] = useState(hoy)          // día de referencia
  const [datos, setDatos] = useState(null)
  const [cargando, setCargando] = useState(true)
  const [error, setError] = useState(null)
  const [seleccion, setSeleccion] = useState(null)
  const [ahora, setAhora] = useState(() => Date.now())

  // Qué días se ven según la vista.
  const dias = useMemo(() => {
    if (esEscritorio) return vistaEscritorio === 'semana' ? diasDesde(lunesDe(fecha), 7) : [fecha]
    if (diasCelular === 1) return [fecha]
    // 3 días: termina en el día de referencia (hoy, al entrar), así se ve lo último.
    return diasDesde(sumarDias(fecha, -2), 3)
  }, [esEscritorio, vistaEscritorio, diasCelular, fecha])

  const desde = inicioDia(dias[0])
  const hasta = inicioDia(sumarDias(dias[dias.length - 1], 1))
  const paso = esEscritorio ? (vistaEscritorio === 'semana' ? 7 : 1) : diasCelular

  // Sólo vale la respuesta del último pedido: navegando rápido, una semana
  // lenta no puede pisar a la que ya se está mirando.
  const ultimoPedido = useRef(0)
  const cargar = useCallback(async () => {
    const n = ++ultimoPedido.current
    setCargando(true)
    setError(null)
    try {
      const d = await guardiaService.getRango({ desde, hasta, incluirPrueba })
      if (n !== ultimoPedido.current) return
      setDatos(d)
      setError(null)
      setAhora(Date.now())
    } catch (err) {
      if (n === ultimoPedido.current) {
        setError(err.message || 'No se pudo cargar la guardia')
        toast.error(err.message || 'No se pudo cargar la guardia')
      }
    } finally {
      if (n === ultimoPedido.current) setCargando(false)
    }
  }, [desde.getTime(), hasta.getTime(), incluirPrueba]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { cargar() }, [cargar])

  const verticales = datos?.verticales ?? []
  const intervalos = datos?.intervalos ?? []
  const pedidos = datos?.pedidos ?? []
  const abrev = useMemo(() => abreviaturas(verticales), [verticales])
  const conSinDato = hayPedidosSinDato(pedidos)
  const ultimoDia = dias[dias.length - 1]
  const etiqueta = dias.length === 1 ? etiquetaDiaLarga(dias[0]) : etiquetaRango(dias[0], ultimoDia)

  const mover = (n) => { setSeleccion(null); setFecha(f => sumarDias(f, n * paso)) }
  const cerrar = useCallback(() => setSeleccion(null), [])

  const vistaSemana = esEscritorio && vistaEscritorio === 'semana'

  return (
    <div className="space-y-6 animate-fade-in">
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="text-3xl font-light text-text-primary md:text-4xl">Guardia on demand</h1>
          <IncluirPruebaToggle className="mt-2" />
        </div>
        <div className="flex items-center justify-between gap-3">
          {esEscritorio ? (
            <Segmentado
              opciones={[{ valor: 'semana', label: 'Semana' }, { valor: 'dia', label: 'Día' }]}
              valor={vistaEscritorio}
              onChange={(v) => { setSeleccion(null); setVistaEscritorio(v) }}
            />
          ) : (
            <Segmentado
              opciones={[{ valor: 1, label: '1 día' }, { valor: 3, label: '3 días' }]}
              valor={diasCelular}
              onChange={(v) => { setSeleccion(null); setDiasCelular(v) }}
            />
          )}
          <NavFecha
            etiqueta={etiqueta}
            onAnterior={() => mover(-1)}
            onSiguiente={() => mover(1)}
            puedeSiguiente={ultimoDia < hoy}
          />
        </div>
      </div>

      {vistaSemana && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="guardia-resumen">
          {verticales.map(v => {
            const pct = porcentajeCubierto(intervalos, v.id, desde.getTime(), hasta.getTime(), ahora)
            return (
              <div key={v.id} className="rounded-3xl bg-bg-primary p-5">
                <p className="text-xs uppercase tracking-wide text-text-secondary">{v.nombre}</p>
                <p className="mt-1 text-5xl font-light text-text-primary tabular-nums">{pct === null ? '—' : `${pct} %`}</p>
              </div>
            )
          })}
          <div className="rounded-3xl bg-bg-primary p-5">
            <p className="text-xs uppercase tracking-wide text-text-secondary">Pedidos sin atender</p>
            <p className={`mt-1 text-5xl font-light tabular-nums ${pedidos.length ? 'text-danger' : 'text-text-primary'}`} data-testid="guardia-sin-atender">{pedidos.length}</p>
          </div>
        </div>
      )}

      <Leyenda corta={!esEscritorio} />

      {cargando && !datos ? (
        <div className="flex justify-center py-16"><CircleNotch className="h-6 w-6 animate-spin text-brand" /></div>
      ) : error ? (
        <div className="flex flex-col items-center gap-4 py-16 text-center" data-testid="guardia-error">
          <p className="text-text-secondary">No se pudo cargar la guardia: {error}</p>
          <button type="button" onClick={cargar} className="btn-secondary">Reintentar</button>
        </div>
      ) : verticales.length === 0 ? (
        <p className="py-16 text-center text-text-secondary">No hay verticales con consulta inmediata prendida.</p>
      ) : (
        <div className={`transition-opacity ${cargando ? 'opacity-50' : ''}`}>
          {vistaSemana && (
            <SemanaEscritorio dias={dias} verticales={verticales} abrev={abrev} intervalos={intervalos} pedidos={pedidos} conSinDato={conSinDato} seleccion={seleccion} onElegir={setSeleccion} ahora={ahora} />
          )}
          {esEscritorio && vistaEscritorio === 'dia' && (
            <DiaEscritorio fecha={dias[0]} verticales={verticales} intervalos={intervalos} pedidos={pedidos} conSinDato={conSinDato} onElegir={setSeleccion} ahora={ahora} />
          )}
          {!esEscritorio && (
            <CalendarioCelular dias={dias} verticales={verticales} abrev={abrev} intervalos={intervalos} pedidos={pedidos} seleccion={seleccion} onElegir={setSeleccion} ahora={ahora} />
          )}
        </div>
      )}

      <PanelFranja seleccion={seleccion} verticales={verticales} intervalos={intervalos} pedidos={pedidos} onCerrar={cerrar} />
    </div>
  )
}
