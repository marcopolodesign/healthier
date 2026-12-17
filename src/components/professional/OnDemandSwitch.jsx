import { useState, useEffect, useCallback, useRef } from 'react'
import { Link } from 'react-router-dom'
import { Lightning, CircleNotch } from '@phosphor-icons/react'
import { disponibilidadService, textosGuardia } from '../../services/disponibilidadService'
import { toast } from '../Toast'

/**
 * El estado de la consulta inmediata en una línea, arriba del Inicio del
 * profesional, con su switch (guardia, migración 275).
 *
 * La disponibilidad ya no vence a la hora: la decide la base con las franjas
 * semanales y el switch manual (`guardia_estado`), y este componente sólo la
 * dibuja. Los textos son los mismos que la barra de la app.
 *
 * 🔴 **Es controlado** (2026-09-10): el padre tiene `value` (disponible ahora)
 * y se entera de cada cambio por `onChange`. Dos widgets del mismo dato con dos
 * estados separados siempre se desincronizan.
 */
export default function OnDemandSwitch({ profileId, value, onChange }) {
  const [estado, setEstado] = useState(null)
  const [saving, setSaving] = useState(false)
  // Una lectura que arrancó antes de la última escritura trae el valor viejo y
  // se descarta (si no, el refresco pisaba el resultado del switch).
  const escrituras = useRef(0)

  const cargar = useCallback(() => {
    if (!profileId) return
    const desde = escrituras.current
    // Un error de lectura es "no sé", nunca "apagado": se reintenta al minuto.
    disponibilidadService.estado()
      .then(e => { if (e && desde === escrituras.current) { setEstado(e); onChange?.(Boolean(e.disponible)) } })
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId])

  useEffect(() => { cargar() }, [cargar])
  useEffect(() => {
    if (!profileId) return
    const iv = setInterval(cargar, 60_000)
    return () => clearInterval(iv)
  }, [profileId, cargar])

  // Prendido desde afuera (el modal "¿Estás disponible…?" del Inicio): releer.
  useEffect(() => {
    if (!saving && estado && value != null && Boolean(value) !== Boolean(estado.disponible)) cargar()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])

  const on = estado?.disponible === true

  const toggle = async () => {
    if (saving || !estado) return
    const next = !on
    escrituras.current += 1
    setSaving(true)
    onChange?.(next)
    try {
      const e = await disponibilidadService.cambiar(next)
      setEstado(e)
      onChange?.(Boolean(e.disponible))
    } catch {
      onChange?.(!next)
      toast.error('No pudimos guardar el cambio')
    } finally {
      setSaving(false)
    }
  }

  const { titulo, detalle } = textosGuardia(estado)

  return (
    <div className="card flex items-center gap-3 py-3">
      <Lightning className={`h-5 w-5 shrink-0 ${on ? 'text-accent' : 'text-text-tertiary'}`} weight={on ? 'fill' : 'regular'} />
      <p className="flex-1 min-w-0 text-sm truncate">
        <span className="font-semibold text-text-primary">{titulo}</span>
        {detalle && <span className="text-text-secondary"> · {detalle}</span>}
      </p>
      <Link to="/profesional/configuracion?tab=inmediata" className="text-sm text-accent hover:text-accent-hover shrink-0">
        Franjas
      </Link>
      <button
        onClick={toggle}
        disabled={saving || !estado}
        aria-pressed={on}
        aria-label="Disponible para consulta inmediata"
        className={`w-12 h-7 rounded-full transition-colors relative shrink-0 disabled:opacity-60 ${on ? 'bg-accent' : 'bg-gray-300'}`}
      >
        {saving
          ? <CircleNotch className="h-4 w-4 animate-spin text-white absolute top-1.5 left-4" />
          : <div className={`w-5 h-5 bg-white rounded-full absolute top-1 transition-transform ${on ? 'translate-x-6' : 'translate-x-1'}`} />}
      </button>
    </div>
  )
}
