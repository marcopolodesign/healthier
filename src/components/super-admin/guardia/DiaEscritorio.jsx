import { franjasDelDia, franjasDelProfesional, profesionalesDelDia, pedidosEn, franjaDe, inicioDia, hora, SIN_DATO } from '../../../lib/guardia'
import { Punto } from './piezas'

/**
 * Escritorio, vista Día: franjas de 5 minutos. Por vertical, la barra de
 * disponibilidad y una fila por profesional que estuvo conectado. Los pedidos
 * sin atender van en una línea propia arriba de la barra, con la hora exacta.
 */
const MIN = 5
const N = (24 * 60) / MIN
const HORAS_EJE = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22]

/** Línea fina con los pedidos del carril en su franja de 5 min y la hora al lado. */
function LineaDePedidos({ pedidos, fecha, onElegir, carril }) {
  const porFranja = new Map()
  for (const p of pedidos) {
    const k = franjaDe(p.t, fecha, MIN)
    if (!porFranja.has(k)) porFranja.set(k, p)
  }
  return (
    <div className="relative flex h-6 flex-1">
      <span className="absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 rounded-full bg-guardia-linea" />
      {Array.from({ length: N }, (_, k) => {
        const p = porFranja.get(k)
        return (
          <span key={k} className="relative flex flex-1 items-center justify-center">
            {p && (
              <button
                type="button"
                onClick={() => onElegir({ fecha, hora: Math.floor((k * MIN) / 60), carril })}
                className="relative z-10 flex items-center"
                aria-label={`Pedido sin atender ${hora(p.t)}`}
              >
                <Punto grande />
                <span className="absolute bottom-full left-2 mb-0.5 whitespace-nowrap text-xs text-danger tabular-nums">{hora(p.t)}</span>
              </button>
            )}
          </span>
        )
      })}
    </div>
  )
}

export default function DiaEscritorio({ fecha, verticales, intervalos, pedidos, conSinDato, onElegir, ahora }) {
  const base = inicioDia(fecha).getTime()
  const fin = base + 24 * 3600000
  const sinDato = pedidosEn(pedidos, SIN_DATO, base, fin)

  return (
    <div data-testid="guardia-dia">
      <div className="flex">
        <div className="w-56 shrink-0" />
        <div className="flex flex-1">
          {Array.from({ length: 24 }, (_, h) => (
            <span key={h} className="flex-1 text-xs text-text-tertiary tabular-nums">
              {HORAS_EJE.includes(h) ? String(h).padStart(2, '0') : ''}
            </span>
          ))}
        </div>
      </div>

      {conSinDato && (
        <>
          <div className="mt-2 h-px bg-border-subtle" />
          <div className="flex items-center py-3">
            <div className="w-56 shrink-0 text-text-secondary">Sin dato</div>
            <LineaDePedidos pedidos={sinDato} fecha={fecha} onElegir={onElegir} carril={SIN_DATO} />
          </div>
        </>
      )}

      {verticales.map(v => {
        const franjas = franjasDelDia(intervalos, v.id, fecha, MIN, ahora)
        const peds = pedidosEn(pedidos, v.id, base, fin)
        const pros = profesionalesDelDia(intervalos, v.id, fecha)
        return (
          <div key={v.id}>
            <div className="mt-2 h-px bg-border-subtle" />
            <div className="py-3" data-testid={`guardia-dia-${v.id}`}>
              {peds.length > 0 && (
                <div className="flex items-center pb-1">
                  <div className="w-56 shrink-0" />
                  <LineaDePedidos pedidos={peds} fecha={fecha} onElegir={onElegir} carril={v.id} />
                </div>
              )}
              <div className="flex items-center">
                <div className="w-56 shrink-0 text-text-primary">{v.nombre}</div>
                <div className="flex h-9 flex-1 overflow-hidden rounded-md">
                  {franjas.map(f => (
                    <button
                      key={f.k}
                      type="button"
                      onClick={() => onElegir({ fecha, hora: Math.floor((f.k * MIN) / 60), carril: v.id })}
                      aria-label={`${v.nombre} ${String(Math.floor((f.k * MIN) / 60)).padStart(2, '0')}:${String((f.k * MIN) % 60).padStart(2, '0')}`}
                      className={`h-full flex-1 ${f.on ? 'bg-brand' : 'bg-guardia-vacio'} ${f.futura ? 'opacity-40' : ''}`}
                    />
                  ))}
                </div>
              </div>
              {pros.map(pr => {
                const propias = franjasDelProfesional(intervalos, pr.id, fecha, MIN)
                return (
                  <div key={pr.id} className="mt-2 flex items-center" data-testid="guardia-dia-profesional">
                    <div className="w-56 shrink-0 truncate pr-3 text-sm text-text-secondary">{pr.nombre}</div>
                    <div className="flex h-1.5 flex-1">
                      {propias.map(f => (
                        <span key={f.k} className={`h-full flex-1 ${f.on ? 'bg-brand/60' : ''}`} />
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}
