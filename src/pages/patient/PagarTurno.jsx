import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, CircleNotch } from '@phosphor-icons/react'
import PaymentPage from './PaymentPage'
import { consultationsService } from '../../services/consultationsService'

/**
 * `/paciente/pagar/:consultationId` — pagar un turno que ya existe y quedó sin
 * pagar (migración 263). Llega del link del mail o del push "Enviar para pagar"
 * del profesional, o de cualquier turno `pending_payment` del paciente.
 *
 * La base decide qué se ve (`consulta_para_pagar`): sólo el paciente o quien
 * lo gestiona; si el turno ya está pago, cancelado o vencido, se dice eso en
 * vez de mostrar el formulario. El cobro es el mismo `PaymentPage` en modo
 * `existente`: no crea una consulta nueva, cobra ésta.
 */
const MENSAJES = {
  pagada:    { titulo: 'Este turno ya está pago', texto: 'No hace falta hacer nada más. Lo vas a ver en tus turnos.' },
  cancelada: { titulo: 'Este turno está cancelado', texto: 'Ya no se puede pagar. Si querés atenderte, reservá un turno nuevo.' },
  vencida:   { titulo: 'El horario de este turno ya pasó', texto: 'Ya no se puede pagar. Si querés atenderte, reservá un turno nuevo.' },
  en_revision: { titulo: 'Tu pago está en revisión', texto: 'Mercado Pago está revisando el pago de este turno. Te avisamos cuando se acredite.' },
  sin_cargo: { titulo: 'Este turno no tiene un monto a cobrar', texto: 'No hace falta hacer nada. Lo vas a ver en tus turnos.' },
}

export default function PagarTurno({ profile }) {
  const { consultationId } = useParams()
  const navigate = useNavigate()
  const [turno, setTurno] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    let vivo = true
    consultationsService.paraPagar(consultationId)
      .then((d) => { if (vivo) setTurno(d) })
      .catch((e) => { if (vivo) setError(e?.message || 'No encontramos este turno.') })
    return () => { vivo = false }
  }, [consultationId])

  if (turno?.estado === 'pagable') return <PaymentPage profile={profile} existente={turno} />

  const mensaje = error
    ? { titulo: 'No encontramos este turno', texto: 'El link puede ser de otra cuenta. Entrá con la cuenta con la que se reservó el turno.' }
    : MENSAJES[turno?.estado]

  return (
    <div className="absolute inset-0 overflow-y-auto bg-bg-primary">
      <div className="sticky top-0 z-20 bg-bg-primary/95 backdrop-blur-sm border-b border-border-default">
        <div className="flex items-center gap-3 px-4 py-4 max-w-lg mx-auto">
          <button
            onClick={() => navigate('/paciente/consultas')}
            className="w-9 h-9 rounded-full bg-bg-secondary border border-border-default flex items-center justify-center flex-shrink-0 hover:bg-gray-100 transition-colors"
          >
            <ArrowLeft className="w-5 h-5 text-text-primary" />
          </button>
          <h2 className="flex-1 text-center font-bold text-lg text-text-primary">Pago del turno</h2>
          <div className="w-9" />
        </div>
      </div>

      <div className="px-4 py-6 pb-32 max-w-lg mx-auto">
        {!mensaje ? (
          <div className="flex justify-center py-16">
            <CircleNotch className="w-6 h-6 text-text-tertiary animate-spin" />
          </div>
        ) : (
          <div className="bg-bg-secondary rounded-2xl border border-border-default p-6 text-center space-y-3">
            <h3 className="text-[17px] text-text-primary">{mensaje.titulo}</h3>
            <p className="text-[14px] text-text-secondary">{mensaje.texto}</p>
            <button onClick={() => navigate('/paciente/consultas')} className="btn-primary w-full mt-2">
              Ver mis turnos
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
