import { useEffect } from 'react'
import { X } from '@phosphor-icons/react'
import { inicioDia, etiquetaDiaLarga, hora, quienes, pedidosEn, desenlace, TIPOS_DE_PEDIDO, SIN_DATO } from '../../../lib/guardia'

/**
 * Panel de una franja de 1 hora: los pedidos sin atender (paciente, vertical,
 * hora, tipo y qué pasó después) y quién estuvo en línea, con su horario real.
 * Panel lateral en escritorio; hoja desde abajo en el celular.
 */
const ESTILO_TIPO = {
  sin_disponibilidad: 'bg-danger/15 text-danger-hover',
  nadie_acepto: 'bg-warning/20 text-text-primary',
}

export default function PanelFranja({ seleccion, verticales, intervalos, pedidos, onCerrar }) {
  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape') onCerrar() }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onCerrar])

  if (!seleccion) return null
  const { fecha, hora: h, carril } = seleccion
  const a = inicioDia(fecha).getTime() + h * 3600000
  const b = a + 3600000
  const nombreDe = (id) => verticales.find(v => v.id === id)?.nombre
  const peds = pedidosEn(pedidos, carril, a, b)
  const enLinea = quienes(intervalos, carril, a, b)
  const titulo = carril === SIN_DATO ? 'Sin dato' : nombreDe(carril)
  const dosDig = (n) => String(n).padStart(2, '0')

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={`${titulo} ${etiquetaDiaLarga(fecha)}`}>
      <button type="button" className="absolute inset-0 bg-midnight/25" onClick={onCerrar} aria-label="Cerrar" />
      <div
        className="absolute inset-x-0 bottom-0 max-h-[80vh] overflow-y-auto rounded-t-[28px] bg-bg-secondary px-6 pb-10 pt-3 md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:w-[420px] md:rounded-none md:rounded-l-[28px] md:pt-8"
        data-testid="guardia-panel"
      >
        <div className="mx-auto mb-5 h-1 w-10 rounded-full bg-guardia-vacio md:hidden" />
        <button type="button" onClick={onCerrar} aria-label="Cerrar" className="absolute right-5 top-6 hidden h-10 w-10 items-center justify-center rounded-full bg-bg-surface-hover text-text-secondary hover:text-text-primary md:flex">
          <X size={16} />
        </button>

        <p className="text-xs uppercase tracking-wide text-text-tertiary">{titulo}</p>
        <h2 className="mt-1.5 text-3xl font-light text-text-primary">{etiquetaDiaLarga(fecha)}</h2>
        <p className="mt-1 text-text-secondary tabular-nums">{dosDig(h)}:00–{dosDig(h + 1 === 24 ? 0 : h + 1)}:00</p>

        {peds.length > 0 && (
          <section className="mt-8">
            <h3 className="mb-3 text-xs uppercase tracking-wide text-text-tertiary">Pedidos sin atender</h3>
            <div className="space-y-3">
              {peds.map(p => (
                <div key={`${p.tipo}-${p.id}`} className="rounded-2xl bg-danger-muted p-4" data-testid="guardia-pedido">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="font-semibold text-text-primary">{p.paciente || 'Paciente sin nombre'}</span>
                    <span className="text-text-secondary tabular-nums">{hora(p.t)}</span>
                  </div>
                  <p className="mt-1 text-text-secondary">{p.vertical ? nombreDe(p.vertical) : 'Vertical sin dato'}</p>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    <span className={`rounded-full px-3 py-1 text-sm ${ESTILO_TIPO[p.tipo] ?? ''}`} data-testid="guardia-pedido-tipo">{TIPOS_DE_PEDIDO[p.tipo] ?? p.tipo}</span>
                    <span className="rounded-full bg-bg-surface-hover px-3 py-1 text-sm text-text-secondary">{desenlace(p)}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="mt-8">
          <h3 className="mb-1 text-xs uppercase tracking-wide text-text-tertiary">En línea</h3>
          {enLinea.length === 0 ? (
            <p className="py-3 text-text-secondary">Nadie en línea</p>
          ) : enLinea.map((i, k) => (
            <div key={`${i.professional_id}-${k}`} className="flex items-start justify-between gap-3 py-3" data-testid="guardia-en-linea">
              <div className="min-w-0">
                <p className="truncate text-text-primary">{i.nombre || 'Sin nombre'}</p>
                <p className="text-sm text-text-tertiary">{i.verticales.map(nombreDe).filter(Boolean).join(' · ')}</p>
              </div>
              <span className="shrink-0 text-text-secondary tabular-nums">{hora(i.inicioReal)}–{hora(i.finReal)}</span>
            </div>
          ))}
        </section>
      </div>
    </div>
  )
}
