import { Fragment } from 'react'
import { franjasDelDia, pedidosEn, etiquetaDia, inicioDia, SIN_DATO } from '../../../lib/guardia'
import { Punto } from './piezas'

/**
 * Escritorio, vista Semana: una fila por día y, adentro, una franja por
 * vertical a lo largo de 24 h en celdas de 1 hora. Debajo, el carril "Sin dato"
 * (pedidos viejos sin vertical) cuando hace falta.
 */
const HORAS_EJE = [0, 3, 6, 9, 12, 15, 18, 21]

function esLaSeleccion(sel, fecha, horaN, carril) {
  return sel && sel.fecha === fecha && sel.hora === horaN && sel.carril === carril
}

export default function SemanaEscritorio({ dias, verticales, abrev, intervalos, pedidos, conSinDato, seleccion, onElegir, ahora }) {
  return (
    <div data-testid="guardia-semana">
      {/* Eje de horas */}
      <div className="flex">
        <div className="w-28 shrink-0" />
        <div className="w-11 shrink-0" />
        <div className="flex flex-1">
          {Array.from({ length: 24 }, (_, h) => (
            <span key={h} className="flex-1 text-xs text-text-tertiary tabular-nums">
              {HORAS_EJE.includes(h) ? String(h).padStart(2, '0') : ''}
            </span>
          ))}
        </div>
      </div>

      {dias.map((fecha, d) => (
        <Fragment key={fecha}>
          {d > 0 && <div className="my-1 h-px bg-border-subtle" />}
          <div className="flex items-start py-1.5">
            <div className="w-28 shrink-0 pt-0.5 text-text-primary">{etiquetaDia(fecha)}</div>
            <div className="flex flex-1 flex-col gap-1">
              {verticales.map(v => {
                const franjas = franjasDelDia(intervalos, v.id, fecha, 60, ahora)
                return (
                  <div key={v.id} className="flex items-center">
                    <span className="w-11 shrink-0 pr-1.5 text-right text-xs text-text-tertiary">{d === 0 ? abrev[v.id] : ''}</span>
                    <div className="flex flex-1 gap-0.5">
                      {franjas.map(f => {
                        const peds = pedidosEn(pedidos, v.id, f.a, f.b)
                        return (
                          <button
                            key={f.k}
                            type="button"
                            onClick={() => onElegir({ fecha, hora: f.k, carril: v.id })}
                            aria-label={`${v.nombre} ${etiquetaDia(fecha)} ${f.k}:00`}
                            className={`relative h-3.5 flex-1 rounded-[3px] ${f.on ? 'bg-brand' : 'bg-guardia-vacio'} ${f.futura ? 'opacity-40' : ''} ${esLaSeleccion(seleccion, fecha, f.k, v.id) ? 'outline-2 outline-offset-1 outline-text-primary' : ''} hover:opacity-80`}
                            data-testid={f.on ? 'guardia-celda-on' : 'guardia-celda-off'}
                          >
                            {peds.length > 0 && <span className="absolute inset-0 flex items-center justify-center"><Punto /></span>}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
              {conSinDato && (
                <div className="flex items-center">
                  <span className="w-11 shrink-0 pr-1.5 text-right text-xs text-text-tertiary">{d === 0 ? 'S/d' : ''}</span>
                  <div className="relative flex flex-1 gap-0.5">
                    <span className="absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 rounded-full bg-guardia-linea" />
                    {Array.from({ length: 24 }, (_, h) => {
                      const a = inicioDia(fecha).getTime() + h * 3600000
                      const peds = pedidosEn(pedidos, SIN_DATO, a, a + 3600000)
                      return (
                        <span key={h} className="relative flex h-3 flex-1 items-center justify-center">
                          {peds.length > 0 && (
                            <button type="button" onClick={() => onElegir({ fecha, hora: h, carril: SIN_DATO })} aria-label={`Pedido sin vertical ${etiquetaDia(fecha)} ${h}:00`}>
                              <Punto seleccionado={esLaSeleccion(seleccion, fecha, h, SIN_DATO)} />
                            </button>
                          )}
                        </span>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </Fragment>
      ))}
    </div>
  )
}
