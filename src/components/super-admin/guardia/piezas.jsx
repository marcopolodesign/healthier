import { CaretLeft, CaretRight } from '@phosphor-icons/react'

/** Piezas chicas del calendario de guardia (escritorio y celular). */

export function Leyenda({ corta = false }) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-text-secondary">
      <span className="inline-flex items-center gap-2"><i className="h-3 w-3 rounded-[3px] bg-brand" />Disponible</span>
      <span className="inline-flex items-center gap-2"><i className="h-3 w-3 rounded-[3px] bg-guardia-vacio" />Sin profesionales</span>
      <span className="inline-flex items-center gap-2"><i className="h-2.5 w-2.5 rounded-full bg-danger" />{corta ? 'Sin atender' : 'Pedido sin atender'}</span>
    </div>
  )
}

/** Conmutador de dos o más opciones (Semana/Día, 1 día/3 días). */
export function Segmentado({ opciones, valor, onChange }) {
  return (
    <div className="inline-flex rounded-full bg-bg-surface-hover p-1" role="tablist">
      {opciones.map(o => (
        <button
          key={o.valor}
          type="button"
          role="tab"
          aria-selected={valor === o.valor}
          onClick={() => onChange(o.valor)}
          className={`rounded-full px-4 py-1.5 text-sm transition-colors ${valor === o.valor ? 'bg-bg-secondary text-text-primary' : 'text-text-secondary hover:text-text-primary'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** ‹ etiqueta › */
export function NavFecha({ etiqueta, onAnterior, onSiguiente, puedeSiguiente = true }) {
  return (
    <div className="flex items-center gap-2">
      <button type="button" onClick={onAnterior} aria-label="Anterior" className="flex h-9 w-9 items-center justify-center rounded-full bg-bg-surface-hover text-text-secondary hover:text-text-primary">
        <CaretLeft size={14} />
      </button>
      <span className="min-w-28 text-center text-sm text-text-primary tabular-nums" data-testid="guardia-rango">{etiqueta}</span>
      <button type="button" onClick={onSiguiente} disabled={!puedeSiguiente} aria-label="Siguiente" className="flex h-9 w-9 items-center justify-center rounded-full bg-bg-surface-hover text-text-secondary hover:text-text-primary disabled:opacity-40">
        <CaretRight size={14} />
      </button>
    </div>
  )
}

/** El punto rojo de un pedido sin atender. */
export function Punto({ grande = false, seleccionado = false }) {
  return (
    <span
      className={`block rounded-full bg-danger ring-2 ring-bg-secondary ${grande ? 'h-3 w-3' : 'h-2 w-2'} ${seleccionado ? 'outline-2 outline-offset-2 outline-text-primary' : ''}`}
      data-testid="guardia-punto"
    />
  )
}
