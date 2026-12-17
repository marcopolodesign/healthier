import { franjasDelDia, pedidosEn, inicioDia, etiquetaDia, hora, SIN_DATO } from '../../../lib/guardia'
import { Punto } from './piezas'

/**
 * Celular: formato calendario de 1 o 3 días. Columnas por día, carriles por
 * vertical, las horas de arriba hacia abajo. Las horas disponibles seguidas se
 * dibujan como un solo bloque. Los pedidos sin vertical van como punto sobre la
 * línea del día; los que tienen vertical, dentro de su carril.
 */
const HORAS_EJE = [3, 6, 9, 12, 15, 18, 21]
const H = 3600000

function esLaSeleccion(sel, fecha, horaN, carril) {
  return sel && sel.fecha === fecha && sel.hora === horaN && sel.carril === carril
}

export default function CalendarioCelular({ dias, verticales, abrev, intervalos, pedidos, seleccion, onElegir, ahora }) {
  const unDia = dias.length === 1
  return (
    <div className="flex w-full min-w-0" data-testid="guardia-celular">
      {/* Eje de horas */}
      <div className="w-7 shrink-0 pt-12">
        {Array.from({ length: 24 }, (_, h) => (
          <div key={h} className="h-9 text-xs leading-none text-text-tertiary tabular-nums">
            {HORAS_EJE.includes(h) ? String(h).padStart(2, '0') : ''}
          </div>
        ))}
      </div>

      <div className="flex min-w-0 flex-1 gap-2">
        {dias.map(fecha => {
          const base = inicioDia(fecha).getTime()
          return (
            <div key={fecha} className="flex min-w-0 flex-1 flex-col">
              <div className="h-12 pl-4">
                <p className="text-text-primary">{etiquetaDia(fecha)}</p>
                <div className="flex min-w-0 gap-1">
                  {verticales.map(v => (
                    <span key={v.id} className="min-w-0 flex-1 truncate text-xs text-text-tertiary">{unDia ? v.nombre : abrev[v.id]}</span>
                  ))}
                </div>
              </div>
              <div className="flex min-w-0">
                {/* Línea del día con los pedidos sin vertical */}
                <div className="relative w-4 shrink-0">
                  <span className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-guardia-linea" />
                  {Array.from({ length: 24 }, (_, h) => {
                    const peds = pedidosEn(pedidos, SIN_DATO, base + h * H, base + (h + 1) * H)
                    return (
                      <div key={h} className="relative flex h-9 items-center justify-center">
                        {peds.length > 0 && (
                          <button type="button" onClick={() => onElegir({ fecha, hora: h, carril: SIN_DATO })} className="relative z-10" aria-label={`Pedido sin vertical ${h}:00`}>
                            <Punto grande seleccionado={esLaSeleccion(seleccion, fecha, h, SIN_DATO)} />
                            {unDia && <span className="absolute left-4 top-1/2 -translate-y-1/2 whitespace-nowrap rounded-full bg-bg-secondary px-2 py-0.5 text-xs text-danger tabular-nums">{hora(peds[0].t)}</span>}
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
                <div className="flex min-w-0 flex-1 gap-1">
                  {verticales.map(v => {
                    const franjas = franjasDelDia(intervalos, v.id, fecha, 60, ahora)
                    return (
                      <div key={v.id} className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-guardia-linea">
                        {franjas.map((f, i) => {
                          const antes = franjas[i - 1]?.on
                          const despues = franjas[i + 1]?.on
                          const peds = pedidosEn(pedidos, v.id, f.a, f.b)
                          return (
                            <button
                              key={f.k}
                              type="button"
                              onClick={() => onElegir({ fecha, hora: f.k, carril: v.id })}
                              aria-label={`${v.nombre} ${f.k}:00`}
                              className={`relative h-9 w-full ${f.on ? 'bg-brand' : ''} ${f.on && !antes ? 'rounded-t-lg' : ''} ${f.on && !despues ? 'rounded-b-lg' : ''} ${f.futura ? 'opacity-40' : ''} ${esLaSeleccion(seleccion, fecha, f.k, v.id) ? 'outline-2 -outline-offset-2 outline-text-primary' : ''}`}
                              data-testid={f.on ? 'guardia-celda-on' : 'guardia-celda-off'}
                            >
                              {peds.length > 0 && (
                                <span className="absolute inset-0 flex items-center justify-center gap-1">
                                  <Punto grande />
                                  {unDia && <span className="rounded-full bg-bg-secondary px-1.5 text-xs text-danger tabular-nums">{hora(peds[0].t)}</span>}
                                </span>
                              )}
                            </button>
                          )
                        })}
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
