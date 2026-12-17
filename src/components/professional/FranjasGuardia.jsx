import { useState, useEffect, useMemo } from 'react'
import { Plus, Copy, X, CircleNotch } from '@phosphor-icons/react'
import { disponibilidadService, mensajeGuardia, textosGuardia } from '../../services/disponibilidadService'
import { toast } from '../Toast'

/**
 * Configuración › Consulta inmediata: las franjas semanales de guardia
 * (migración 275, diseño V1 · lista por día). Dentro de una franja el
 * profesional figura disponible sin tener el panel abierto; fuera de franja
 * manda el switch del Inicio. Se guarda la semana entera y la base valida
 * (de 15 en 15, sin superponer) y recalcula el estado.
 *
 * No confundir con "Horarios de atención" (los turnos agendados).
 */
const DIAS = [
  { dia: 1, corto: 'Lun', largo: 'lunes' },
  { dia: 2, corto: 'Mar', largo: 'martes' },
  { dia: 3, corto: 'Mié', largo: 'miércoles' },
  { dia: 4, corto: 'Jue', largo: 'jueves' },
  { dia: 5, corto: 'Vie', largo: 'viernes' },
  { dia: 6, corto: 'Sáb', largo: 'sábado' },
  { dia: 7, corto: 'Dom', largo: 'domingo' },
]

const aMin = h => { const [a, b] = h.split(':').map(Number); return a * 60 + b }
const deMin = m => (m >= 1440 ? '24:00' : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`)
const mostrar = h => h.replace(/^0(\d)/, '$1')
// <input type="time"> no admite 24:00: se muestra 00:00 y se guarda 24:00 si es el fin.
const aInput = h => (h === '24:00' ? '00:00' : h)
const deInput = (v, esFin) => (esFin && v === '00:00' ? '24:00' : v)

let seq = 0
const nueva = f => ({ ...f, k: `f${seq++}` })

export default function FranjasGuardia() {
  const [estado, setEstado] = useState(null)
  const [filas, setFilas] = useState(null)
  const [abierta, setAbierta] = useState(null)
  const [copiando, setCopiando] = useState(null)
  const [sucio, setSucio] = useState(false)
  const [guardando, setGuardando] = useState(false)

  useEffect(() => {
    disponibilidadService.estado()
      .then(e => { setEstado(e); setFilas((e?.franjas ?? []).map(nueva)) })
      .catch(() => toast.error('No pudimos cargar las franjas'))
  }, [])

  const porDia = useMemo(() => {
    const m = new Map(DIAS.map(d => [d.dia, []]))
    for (const f of filas ?? []) m.get(f.dia).push(f)
    for (const l of m.values()) l.sort((a, b) => aMin(a.desde) - aMin(b.desde))
    return m
  }, [filas])

  const cambiar = fn => { setFilas(p => fn(p ?? [])); setSucio(true) }

  const agregar = dia => {
    const ult = porDia.get(dia).at(-1)
    const ini = ult ? Math.min(aMin(ult.hasta) + 60, 1380) : 540
    const f = nueva({ dia, desde: deMin(ini), hasta: deMin(Math.min(ini + 240, 1440)) })
    cambiar(p => [...p, f])
    setAbierta(f.k)
  }

  const copiar = (dia, destinos) => {
    const base = porDia.get(dia)
    cambiar(p => [
      ...p.filter(f => !destinos.includes(f.dia) || f.dia === dia),
      ...destinos.filter(d => d !== dia).flatMap(d => base.map(f => nueva({ dia: d, desde: f.desde, hasta: f.hasta }))),
    ])
    setCopiando(null)
  }

  const setCampo = (k, campo, v) => cambiar(p => p.map(f => (f.k === k ? { ...f, [campo]: v } : f)))

  const guardar = async () => {
    setGuardando(true)
    try {
      const e = await disponibilidadService.guardarFranjas(filas.map(({ dia, desde, hasta }) => ({ dia, desde, hasta })))
      setEstado(e)
      setSucio(false)
      setAbierta(null)
      toast.success('Franjas guardadas')
    } catch (err) {
      toast.error(mensajeGuardia(err))
    } finally {
      setGuardando(false)
    }
  }

  const { titulo, detalle } = textosGuardia(estado)

  return (
    <div className="card space-y-4">
      <div>
        <h2 className="font-semibold text-text-primary">Consulta inmediata</h2>
        <p className="text-sm text-text-secondary mt-0.5">
          Dentro de una franja figurás disponible sin tener el panel abierto. Fuera de franja,
          el switch del Inicio queda prendido hasta que lo apagues.
        </p>
      </div>

      {estado && (
        <p className="text-sm">
          <span className="font-medium text-text-primary">{titulo}</span>
          {detalle && <span className="text-text-secondary"> · {detalle}</span>}
        </p>
      )}

      <div>
        <p className="text-sm text-text-secondary mb-2">Franjas semanales</p>
        {filas === null ? (
          <div className="h-40 bg-bg-surface rounded-xl animate-pulse" />
        ) : (
          <div className="bg-bg-surface rounded-xl px-4 divide-y divide-bg-primary">
            {DIAS.map(({ dia, corto, largo }) => {
              const delDia = porDia.get(dia)
              return (
                <div key={dia} className="py-2.5">
                  <div className="flex items-center gap-3 min-h-9">
                    <span className={`w-10 text-sm font-medium ${delDia.length ? 'text-text-primary' : 'text-text-tertiary'}`}>{corto}</span>
                    <div className="flex-1 flex flex-wrap gap-1.5">
                      {delDia.length === 0 && <span className="text-sm text-text-tertiary">Sin franja</span>}
                      {delDia.map(f => (
                        <button
                          key={f.k}
                          onClick={() => setAbierta(abierta === f.k ? null : f.k)}
                          className={`text-sm tabular-nums rounded-lg px-3 py-1.5 ${abierta === f.k ? 'bg-accent-muted text-text-primary' : 'bg-bg-primary text-text-primary hover:bg-bg-surface-hover'}`}
                          aria-label={`${largo} de ${mostrar(f.desde)} a ${mostrar(f.hasta)}. Editar`}
                        >
                          {mostrar(f.desde)} – {mostrar(f.hasta)}
                        </button>
                      ))}
                    </div>
                    <button onClick={() => agregar(dia)} className="p-1.5 text-text-secondary hover:text-text-primary" aria-label={`Agregar franja el ${largo}`}>
                      <Plus className="h-4 w-4" />
                    </button>
                    <button
                      onClick={() => setCopiando(copiando === dia ? null : dia)}
                      disabled={!delDia.length}
                      className="p-1.5 text-text-secondary hover:text-text-primary disabled:invisible"
                      aria-label={`Copiar ${largo} a otros días`}
                    >
                      <Copy className="h-4 w-4" />
                    </button>
                  </div>

                  {copiando === dia && (
                    <div className="flex flex-wrap items-center gap-2 pl-[3.25rem] pt-2 text-sm">
                      <span className="text-text-secondary">Copiar a:</span>
                      <button onClick={() => copiar(dia, [1, 2, 3, 4, 5])} className="text-accent hover:text-accent-hover">Lunes a viernes</button>
                      <button onClick={() => copiar(dia, [1, 2, 3, 4, 5, 6, 7])} className="text-accent hover:text-accent-hover">Todos los días</button>
                    </div>
                  )}

                  {delDia.filter(f => f.k === abierta).map(f => (
                    <div key={f.k} className="flex items-center gap-2 pl-[3.25rem] pt-2">
                      <input type="time" step={900} value={aInput(f.desde)} onChange={e => setCampo(f.k, 'desde', deInput(e.target.value, false))} className="form-input text-sm w-28" aria-label="Desde" />
                      <span className="text-text-tertiary">–</span>
                      <input type="time" step={900} value={aInput(f.hasta)} onChange={e => setCampo(f.k, 'hasta', deInput(e.target.value, true))} className="form-input text-sm w-28" aria-label="Hasta" />
                      <button
                        onClick={() => { cambiar(p => p.filter(x => x.k !== f.k)); setAbierta(null) }}
                        className="ml-auto p-1.5 text-text-secondary hover:text-danger"
                        aria-label="Quitar franja"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                  ))}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <button onClick={guardar} disabled={!sucio || guardando} className="btn-primary w-full disabled:opacity-50">
        {guardando ? <CircleNotch className="h-4 w-4 animate-spin mx-auto" /> : 'Guardar'}
      </button>
    </div>
  )
}
