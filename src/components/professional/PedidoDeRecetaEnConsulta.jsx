import { useCallback, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Prescription, CircleNotch, MagicWand } from '@phosphor-icons/react'
import { pedidosDeRecetaService, mensajeDeCobro } from '../../services/pedidosDeRecetaService'
import { usePolling } from '../../hooks/usePolling'
import { toast } from '../Toast'
import NoCorrespondeSheet from './NoCorrespondeSheet'

/**
 * En la consulta que abrió un médico de Healthier al tomar un pedido de receta
 * (migración 254): qué compró el paciente y los dos cierres — cobrar con la
 * receta emitida, o no recetar. Se refresca solo: apenas la receta sale del
 * Recetario de abajo, el botón de cobrar se habilita (lo dice el servidor).
 *
 * "Preparar receta" (Mateo, 2026-12-09): busca los productos en el vademécum y
 * deja el Recetario armado (`onPreparar`). No emite: el médico revisa y toca
 * "Emitir receta". No hace falta entrar a la videollamada.
 */
export default function PedidoDeRecetaEnConsulta({ consultationId, onPreparar }) {
  const navigate = useNavigate()
  const [pedido, setPedido] = useState(null)
  const [cobrando, setCobrando] = useState(false)
  const [rechazando, setRechazando] = useState(null)
  const [preparando, setPreparando] = useState(false)

  const cargar = useCallback(() => {
    pedidosDeRecetaService.deConsulta(consultationId).then(setPedido).catch(() => {})
  }, [consultationId])
  usePolling(cargar, 10_000)

  if (!pedido) return null

  const cobrar = async () => {
    setCobrando(true)
    try {
      const r = await pedidosDeRecetaService.cobrar(pedido.orderId)
      toast.success(mensajeDeCobro(r))
      navigate('/profesional/pedidos-receta')
    } catch (err) {
      toast.error(err?.message || 'No pudimos cobrar el pedido')
    } finally {
      setCobrando(false)
    }
  }

  const preparar = async () => {
    setPreparando(true)
    try {
      // Sólo en una consulta sin receta (emitida, en curso o a revisar): lo
      // dice la base, no la pantalla. Así no hay forma de emitir dos recetas.
      if (await pedidosDeRecetaService.consultaTieneReceta(consultationId)) {
        toast.info('Esta consulta ya tiene una receta. Revisala en el Recetario.')
        return
      }
      const renglones = await pedidosDeRecetaService.prepararReceta(pedido.items)
      if (!renglones.length) {
        toast.info('Este pedido no tiene medicamentos para recetar.')
        return
      }
      // Más de 3 envases: ninguna receta lo cubre y el cobro no se habilitaría.
      // No se prepara nada (una receta parcial dejaría el pedido sin cobrar).
      const excedidos = renglones.filter(r => r.excede)
      if (excedidos.length) {
        toast.error(`${excedidos.map(r => `${r.producto}: ${r.excede} envases`).join(' · ')}. Una receta cubre hasta 3 envases por medicamento, así que este pedido no se puede resolver con una receta. Pedile al paciente que lo haga de nuevo con 3 o menos.`)
        return
      }
      onPreparar?.(renglones)
      const fallidos = renglones.filter(r => r.fallo).map(r => r.producto)
      if (fallidos.length) {
        toast.warning(`No pudimos consultar el vademécum para ${fallidos.join(', ')}: elegí la presentación de la lista.`)
      }
      const sinElegir = renglones.filter(r => !r.catalogo && !r.fallo).map(r => r.producto)
      if (sinElegir.length) {
        toast.info(`No hay una coincidencia única en el vademécum para ${sinElegir.join(', ')}: elegí la presentación de la lista.`)
      }
    } catch (err) {
      toast.error(err?.message || 'No pudimos consultar el vademécum')
    } finally {
      setPreparando(false)
    }
  }

  return (
    <div className="rounded-2xl bg-receta-nivel p-5 flex flex-col gap-3">
      <div className="flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[0.14em] text-brand-tertiary-hover">
        <Prescription className="w-4 h-4" /> Pedido de receta de farmacia
      </div>
      <ul className="text-[15px] text-text-primary space-y-1">
        {(pedido.items ?? []).map((it, i) => (
          <li key={i}>{it.nombre}{it.presentacion ? ` — ${it.presentacion}` : ''}{it.cantidad > 1 ? ` × ${it.cantidad}` : ''}</li>
        ))}
      </ul>
      <p className="text-[14px] text-text-secondary">
        {pedido.listaParaCobrar
          ? 'La receta ya está emitida. Cobrá y el pedido pasa a la farmacia.'
          : 'Preparar receta deja el Recetario de abajo armado con estos medicamentos. Lo revisás, emitís y después cobrás desde acá.'}
      </p>
      {!pedido.listaParaCobrar && onPreparar && (
        <button
          onClick={preparar}
          disabled={preparando}
          className="w-full py-3.5 rounded-full bg-brand hover:bg-brand-hover text-white text-[15px] font-medium flex items-center justify-center gap-2 disabled:opacity-60"
        >
          {preparando ? <CircleNotch className="w-4 h-4 animate-spin" /> : <MagicWand className="w-4 h-4" />}
          {preparando ? 'Buscando en el vademécum…' : 'Preparar receta'}
        </button>
      )}
      <button
        onClick={cobrar}
        disabled={!pedido.listaParaCobrar || cobrando}
        className={`w-full py-3.5 rounded-full text-[15px] font-medium flex items-center justify-center gap-2 disabled:opacity-40 ${
          pedido.listaParaCobrar || !onPreparar
            ? 'bg-brand hover:bg-brand-hover text-white'
            : 'bg-white/70 text-text-primary'
        }`}
      >
        {cobrando && <CircleNotch className="w-4 h-4 animate-spin" />} Receta lista: cobrar y enviar a la farmacia
      </button>
      <button onClick={() => setRechazando(pedido)} className="text-[14px] text-text-secondary">No corresponde recetar</button>

      <NoCorrespondeSheet
        pedido={rechazando}
        onCerrar={() => setRechazando(null)}
        onConfirmar={async motivo => {
          await pedidosDeRecetaService.rechazar(pedido.orderId, motivo)
          toast.success('Listo. Se canceló el pedido y no se le cobró nada.')
          navigate('/profesional/pedidos-receta')
        }}
      />
    </div>
  )
}
