/**
 * Pedidos de receta — el lado del médico de Healthier (migraciones 254/256).
 *
 * Todo pasa por RPC que validan en la base que quien llama sea médico de
 * Healthier (`professional_profiles.medico_healthier`, sólo lo marca el super
 * admin). El cobro y la liberación de la reserva los hace `mp-capture`, que
 * vuelve a validar del lado del servidor.
 */
import { supabase, toCamelCase } from '../lib/supabase'
import { mpService } from './mpService'
import { rctaService } from './rctaService'
import { capitalizarNombreCatalogo } from '../lib/format'
import {
  elegirDelVademecum, busquedasPara, concentracionDelVademecum,
  cantidadEnEnvases, INDICACION_POR_DEFECTO, MAX_ENVASES_POR_RECETA,
} from '../lib/prepararReceta'

/**
 * Qué decirle al médico después de "Cobrar". Si la receta coincide con el
 * producto sólo en la droga (migración 260), el servidor no cobra: la farmacia
 * confirma que la receta cubre el producto y ahí se cobra.
 */
export const mensajeDeCobro = r => r?.pendienteFarmacia
  ? 'Listo. La farmacia confirma que tu receta cubre el producto y ahí se cobra.'
  : 'Cobrado. El pedido ya está en la farmacia.'

export const pedidosDeRecetaService = {
  /** Lo vivo: nuevos (nadie los tomó) y los que tomé yo. */
  async listar() {
    const { data, error } = await supabase.rpc('medico_pedidos_de_receta')
    if (error) throw error
    return toCamelCase(data ?? [])
  },

  /** Lo que resolví hoy (cobrado o no recetado). */
  async resueltosHoy() {
    const { data, error } = await supabase.rpc('medico_pedidos_de_receta_hoy')
    if (error) throw error
    return toCamelCase(data ?? [])
  },

  /** El primero que lo toma se lo queda. Devuelve el id de la consulta creada. */
  async tomar(orderId) {
    const { data, error } = await supabase.rpc('medico_tomar_pedido_de_receta', { p_order: orderId })
    if (error) throw error
    return data
  },

  /** No corresponde recetar: el pedido se cancela y se libera la reserva. */
  async rechazar(orderId, motivo) {
    const { error } = await supabase.rpc('medico_rechazar_pedido_de_receta', { p_order: orderId, p_motivo: motivo })
    if (error) throw error
  },

  /** Receta lista: cobra la reserva y el pedido pasa a la farmacia. */
  async cobrar(orderId) {
    const { data, error } = await mpService.capturarPedidoFarmacia(orderId)
    if (error) throw new Error(error)
    return data
  },

  /**
   * "Preparar receta": busca cada producto del pedido en el vademécum y arma
   * lo que se prellena en el Recetario. No guarda ni emite nada — el médico
   * revisa el formulario y toca "Emitir receta" (acto médico, siempre explícito).
   *
   * Devuelve un renglón por producto: `catalogo` con la fila elegida del
   * vademécum, o `null` si no hubo una coincidencia única (entonces queda la
   * búsqueda escrita para que el médico elija de la lista).
   */
  /**
   * ¿La consulta ya tiene una receta de medicamentos mandada al servicio de
   * recetas (emitida, en curso o a revisar)? Se pregunta a la base, no al
   * estado de la pantalla: "Preparar receta" sólo arma en una consulta sin
   * receta, así no hay forma de duplicar una receta legal.
   */
  async consultaTieneReceta(consultationId) {
    const { data: encs, error: e1 } = await supabase.from('clinical_encounters')
      .select('id').eq('consultation_id', consultationId)
    if (e1) throw e1
    const ids = (encs ?? []).map(e => e.id)
    if (!ids.length) return false
    const { count, error: e2 } = await supabase.from('clinical_medications')
      .select('id', { count: 'exact', head: true })
      .in('encounter_id', ids)
      .or('rcta_status.in.(issued,pending),rcta_a_revisar.is.true')
    if (e2) throw e2
    return (count ?? 0) > 0
  },

  async prepararReceta(items) {
    const pedidos = (items ?? []).filter(it => it.via === 'solicitar')
    const nombres = [...new Set(pedidos.map(it => it.nombre))]
    // La droga de cada producto (`medication_match`): es lo que mira el
    // servidor para decidir si la receta lo cubre. El catálogo es público.
    // Si no se pudo leer, no se preelige nada: sin la droga no se sabe qué
    // va a aceptar el servidor.
    const { data: productos, error: errorProductos } = nombres.length
      ? await supabase.from('pharmacy_products').select('name, medication_match').in('name', nombres)
      : { data: [], error: null }
    if (errorProductos) throw new Error('No pudimos leer los productos del pedido. Probá de nuevo en un momento.')
    const drogaDe = n => (productos ?? []).find(p => p.name === n && p.medication_match)?.medication_match ?? null

    // Por producto: si uno falla, ese queda sin preelegir y los demás siguen.
    return Promise.all(pedidos.map(async it => {
      try {
        return await renglonDe(it)
      } catch {
        return {
          producto: it.nombre, catalogo: null, fallo: true,
          inicial: { quantity: cantidadEnEnvases(it.cantidad), dosage: INDICACION_POR_DEFECTO, medicationName: capitalizarNombreCatalogo(it.nombre) },
        }
      }
    }))

    async function renglonDe(it) {
      // Más de 3 envases no lo cubre ninguna receta (el servidor exige
      // max_envases >= cantidad y sólo lee 1 a 3): no se prepara.
      if (Number(it.cantidad) > MAX_ENVASES_POR_RECETA) {
        return { producto: it.nombre, excede: Number(it.cantidad), catalogo: null, inicial: null }
      }
      const producto = { nombre: it.nombre, presentacion: it.presentacion ?? null, droga: drogaDe(it.nombre) }
      const busquedas = busquedasPara(producto)
      let candidatos = []
      let eleccion = { elegido: null }
      let error = null
      for (const q of busquedas) {
        candidatos = candidatos.concat(await rctaService.buscarMedicamentos(q).catch(e => { error = e; return [] }))
        eleccion = elegirDelVademecum(producto, candidatos)
        if (eleccion.seguro) break
      }
      // Si el vademécum no contestó, se dice eso: no es lo mismo que "no está".
      if (!candidatos.length && error) throw error
      // Sin la droga del producto no se sabe qué va a aceptar el servidor.
      const m = producto.droga ? eleccion.elegido : null
      const comun = { quantity: cantidadEnEnvases(it.cantidad), dosage: INDICACION_POR_DEFECTO }
      return {
        producto: it.nombre,
        catalogo: m,
        inicial: m
          ? {
              ...comun,
              catalogo: m,
              medicationName: capitalizarNombreCatalogo(m.nombreProducto),
              presentation: m.presentacion ?? '',
              concentration: concentracionDelVademecum(m),
            }
          : { ...comun, medicationName: capitalizarNombreCatalogo(busquedas[0] ?? it.nombre) },
      }
    }
  },

  /** El pedido de receta asociado a una consulta (si la consulta salió de uno). */
  async deConsulta(consultationId) {
    const lista = await this.listar()
    return lista.find(p => p.consultaId === consultationId) ?? null
  },
}
