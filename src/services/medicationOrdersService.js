/**
 * medicationOrdersService.js — lifecycle of a medication_orders row.
 *
 * The order is always created by the patient — whether they got there by
 * browsing the catalog or by tapping a match under "Recetados por tu
 * médico". There is no professional-side creation path (see RLS on
 * medication_orders, migration 106): the doctor only ever issues a receta,
 * never a purchase, on the patient's behalf.
 *
 * El carrito **es** el borrador: `addToCart` lo crea en la primera llamada,
 * antes de que el paciente vea nada de pago — mismo principio de resiliencia
 * de estado que el booking de consultas, pero ahora desde el primer "Agregar"
 * en vez de desde el checkout, así que un carrito abandonado se puede retomar
 * en lugar de perderse en silencio.
 *
 * `createDraft` (armaba el pedido entero desde el cliente) y `setItemQuantity`
 * (cambiaba un item por su id) se retiraron el 2026-09-02 al pasar el carrito
 * a la base: los dos caminos escribían precios que venían del front. La RPC
 * por item (`actualizar_item_pedido_medicamentos`, migración 137) sigue viva en
 * la base y la usan los scripts de verificación.
 */
import { supabase, toCamelCase } from '../lib/supabase'
import { sinPrueba } from '../lib/cuentasDePrueba'
import { aBlobSubible, extensionDe, TIPOS_RECETA } from '../lib/archivoSubible'

const PHARMACY_ID = '10000000-0000-0000-0000-000000000001' // single MVP tenant

const ORDER_ITEMS_SELECT = `
  *,
  items:medication_order_items(*)
`

/** Pagados, bonificados, reservados esperando receta y retenciones liberadas. */
const PEDIDOS_DEL_PACIENTE = 'payment_status.in.(pagado,exento,autorizado),receta_estado.not.is.null'

const BUCKET_RECETAS = 'recetas-subidas'

/**
 * Le pega el nombre del paciente a los pedidos, para el panel de la farmacia.
 *
 * No se puede hacer con el join de PostgREST a `profiles`: la farmacia no tiene
 * —ni debe tener— permiso sobre esa tabla, y el join devolvía `patient: null`
 * en silencio, así que la columna "Paciente" salía con un guion (2026-09-17).
 * Los datos salen de la vista `pharmacy_order_patients` (migración 164), que
 * expone sólo nombre y teléfono y sólo al personal de farmacia.
 *
 * Una consulta para todos los pedidos, no una por pedido.
 */
async function conPacientes(orders) {
  const lista = orders ?? []
  const ids = [...new Set(lista.map(o => o.patient_id).filter(Boolean))]
  if (ids.length === 0) return lista
  const { data, error } = await supabase
    .from('pharmacy_order_patients')
    .select('id, full_name, phone')
    .in('id', ids)
  // Si la vista falla, el pedido igual se muestra: quedarse sin el nombre es
  // mejor que dejar a la farmacia sin la lista.
  if (error) return lista
  const porId = new Map((data ?? []).map(p => [p.id, p]))
  return lista.map(o => ({ ...o, patient: porId.get(o.patient_id) ?? null }))
}

export const medicationOrdersService = {
  async updateDeliveryAddress(orderId, deliveryAddress) {
    const { data, error } = await supabase
      .from('medication_orders')
      .update({ delivery_address: deliveryAddress })
      .eq('id', orderId)
      // Con el join, igual que getById: devolver el pedido sin sus items es
      // justo lo que rompía el listado del checkout.
      .select(ORDER_ITEMS_SELECT)
      .single()
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * Suma (o resta, con delta negativo) un producto del catálogo en el carrito
   * del paciente. El carrito ES el borrador: esta llamada lo crea si todavía
   * no existe — ver migración 138. El nombre, la presentación y el precio se
   * leen del catálogo del lado del servidor, no se mandan desde acá.
   *
   * @returns {Promise<Object|null>} el pedido, o `null` si quedó vacío.
   */
  async addToCart(productId, delta = 1, { recetaVia = null, recetaArchivoPath = null } = {}) {
    // `recetaVia` (migración 254): 'solicitar' = un médico de Healthier le hace
    // la receta; 'subida' = la farmacia aprueba la que subió (va con la ruta
    // del archivo). La base valida todo: que el producto pida receta, que el
    // archivo sea del paciente y exista.
    const { data: orderId, error } = await supabase.rpc('agregar_item_pedido_medicamentos', {
      p_product_id: productId,
      p_delta: delta,
      ...(recetaVia ? { p_receta_via: recetaVia, p_receta_archivo_path: recetaArchivoPath } : {}),
    })
    if (error) throw error
    if (!orderId) return null
    return this.getById(orderId)
  },

  /**
   * Deja anotado en el carrito de qué receta salió.
   *
   * `agregar_item_pedido_medicamentos` no recibe la receta —el carrito se creó
   * pensando en el catálogo suelto—, así que se sella después. Sin esto,
   * `rcta_prescription_id` queda null y el "Ya la pediste" de la pantalla de la
   * receta **no se activaría nunca**; tampoco funcionaría el descarte de
   * `getPrescribedMatches`, que mira esa misma columna.
   *
   * Un carrito puede mezclar lo de una receta con navegación suelta: se guarda
   * la primera receta que lo originó y no se pisa, que es lo que hace falta
   * para no ofrecerle dos veces la misma receta al paciente.
   */
  async linkPrescription(orderId, prescriptionId) {
    if (!orderId || !prescriptionId) return null
    const { data, error } = await supabase
      .from('medication_orders')
      .update({ rcta_prescription_id: prescriptionId })
      .eq('id', orderId)
      .is('rcta_prescription_id', null)
      .select('id, rcta_prescription_id')
      .maybeSingle()
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * Para el panel de la farmacia: la receta que cubre cada item con receta de
   * un pedido cobrado (médico, fecha, código verificador, PDF) — migración
   * 214. La farmacia no lee `clinical_medications`; esto es lo único que ve.
   * Devuelve un mapa itemId → receta.
   */
  async getRecetasDelPedido(orderId) {
    const { data, error } = await supabase.rpc('farmacia_recetas_del_pedido', { p_order: orderId })
    if (error) throw error
    return Object.fromEntries(toCamelCase(data ?? []).map(r => [r.itemId, r]))
  },

  async getById(orderId) {
    const { data, error } = await supabase
      .from('medication_orders')
      .select(ORDER_ITEMS_SELECT)
      .eq('id', orderId)
      .maybeSingle()
    if (error) throw error
    if (!data) return null
    // El detalle del panel de farmacia muestra a quién se le entrega. Para el
    // paciente la vista devuelve vacío y queda en null, que es lo correcto.
    const [conPaciente] = await conPacientes([data])
    return toCamelCase(conPaciente)
  },

  /** Last unpaid draft for the patient — used to resume an abandoned checkout. */
  async getPendingDraft(patientId) {
    const { data, error } = await supabase
      .from('medication_orders')
      .select(ORDER_ITEMS_SELECT)
      .eq('patient_id', patientId)
      .eq('payment_status', 'no_pagado')
      // Una retención liberada (254) vuelve a 'no_pagado' pero queda cancelada:
      // eso no es el carrito.
      .eq('status', 'pendiente')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * Pedidos ya pagados del paciente, del más nuevo al más viejo. El borrador
   * sin pagar queda afuera a propósito: ése es el carrito, no un pedido.
   */
  async getMyOrders(patientId) {
    const { data, error } = await supabase
      .from('medication_orders')
      .select(ORDER_ITEMS_SELECT)
      .eq('patient_id', patientId)
      // 'exento' cuenta igual que 'pagado': el pedido existe y se despacha,
      // sólo que no se cobró (migración 165). 'autorizado' = pago reservado
      // esperando la receta, y los liberados (receta_estado) también son
      // pedidos suyos (migración 254).
      .or(PEDIDOS_DEL_PACIENTE)
      .order('created_at', { ascending: false })
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * Los que todavía están en curso — lo que alimenta el módulo de seguimiento
   * del Inicio. Entregado y cancelado son finales y salen de la lista.
   */
  async getActiveOrders(patientId) {
    const { data, error } = await supabase
      .from('medication_orders')
      .select(ORDER_ITEMS_SELECT)
      .eq('patient_id', patientId)
      .in('payment_status', ['pagado', 'exento', 'autorizado'])
      .in('status', ['pendiente', 'en_preparacion', 'enviado'])
      .order('created_at', { ascending: false })
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * Pharmacy back-office list — filters mirror paymentsService.getAllPayments.
   * @param {Object} filters
   * @param {string} [filters.status]
   * @param {string} [filters.paymentStatus]
   * @param {string} [filters.dateFrom]
   * @param {string} [filters.dateTo]
   */
  async listForPharmacy(filters = {}) {
    let query = supabase
      .from('medication_orders')
      .select(`
        *,
        items:medication_order_items(*),
        medico:profiles!receta_medico_id(full_name)
      `)
      .order('created_at', { ascending: false })

    if (filters.status) query = query.eq('status', filters.status)
    if (filters.paymentStatus) query = query.eq('payment_status', filters.paymentStatus)
    // Panel de la farmacia: sin carritos. Misma regla que ve el paciente en
    // "Mis pedidos" (pagado, bonificado, reservado o con receta en curso).
    // El super admin no la pasa y sigue viendo todo.
    if (filters.sinCarritos) query = query.or(PEDIDOS_DEL_PACIENTE)
    if (filters.dateFrom) query = query.gte('created_at', filters.dateFrom)
    if (filters.dateTo) query = query.lte('created_at', filters.dateTo)
    // Super admin: sin cuentas de prueba salvo que se pidan (migración 229).
    if (filters.incluirPrueba === false) query = sinPrueba(query)

    const { data, error } = await query
    if (error) throw error
    return toCamelCase(await conPacientes(data))
  },

  /**
   * Deja el pedido en 'exento' — bonificado, sin pasar por Mercado Pago.
   *
   * La autorización NO está acá: el trigger
   * `proteger_payment_status_pedidos_medicamentos` (migración 165) sólo acepta
   * 'exento' si el que escribe es el propio paciente y su perfil tiene
   * `payment_exempt`. Si no, la base rechaza con 42501 y el error se ve.
   */
  async marcarBonificado(orderId) {
    const { data, error } = await supabase
      .from('medication_orders')
      .update({ payment_status: 'exento' })
      .eq('id', orderId)
      .select(ORDER_ITEMS_SELECT)
      .single()
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * Todos los pagos de un grupo de pedidos (funnel del super admin). Sólo
   * admin y super admin leen todas las filas (policy payments_select_admin).
   */
  async listPagosDePedidos(orderIds) {
    if (!orderIds?.length) return []
    // De a tandas: un .in() con cientos de uuids pasa el largo de la URL.
    const tandas = []
    for (let i = 0; i < orderIds.length; i += 150) tandas.push(orderIds.slice(i, i + 150))
    const respuestas = await Promise.all(tandas.map(ids => supabase
      .from('payments')
      .select('id, order_id, status, status_detail, charged_amount, created_at, updated_at, authorized_at, captured_at, auth_cancelled_at, refunded_at')
      .in('order_id', ids)))
    const conError = respuestas.find(r => r.error)
    if (conError) throw conError.error
    return toCamelCase(respuestas.flatMap(r => r.data ?? []))
  },

  async getPaymentForOrder(orderId) {
    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .eq('order_id', orderId)
      // Un pedido puede tener más de un pago (uno devuelto y el que reservó
      // después, Pedir receta): el que cuenta es el último.
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * Cancela el pedido con un motivo. El motivo se muestra en el seguimiento
   * del paciente: un pedido que aparece cancelado y no dice por qué es peor
   * que no mostrarlo. pharmacy_admin / pharmacy_operator, por RLS.
   */
  async cancelOrder(orderId, reason) {
    const { data, error } = await supabase
      .from('medication_orders')
      .update({ status: 'cancelado', cancellation_reason: reason?.trim() || null })
      .eq('id', orderId)
      .select()
      .single()
    if (error) throw error
    return toCamelCase(data)
  },

  /** pharmacy_admin / pharmacy_operator only — enforced by RLS. */
  async updateStatus(orderId, status) {
    const { data, error } = await supabase
      .from('medication_orders')
      .update({ status })
      .eq('id', orderId)
      .select()
      .single()
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * Entregar contra el código que el paciente ve en la app (migración 155).
   * La farmacia nunca lee el código: lo manda y la base contesta. Si acierta,
   * el pedido queda `entregado` en el mismo movimiento — separar "verificar" de
   * "entregar" es lo que permitiría entregar sin verificar.
   *
   * Devuelve `{ ok, motivo, intentosRestantes }`.
   */
  async verificarCodigoEntrega(orderId, codigo) {
    const { data, error } = await supabase.rpc('verificar_codigo_entrega', {
      p_order: orderId,
      p_codigo: codigo,
    })
    if (error) throw error
    return {
      ok: Boolean(data?.ok),
      motivo: data?.motivo ?? null,
      intentosRestantes: data?.intentos_restantes ?? null,
    }
  },

  /** El código de MI pedido. Sólo lo puede leer el paciente dueño (RLS). */
  async getDeliveryCode(orderId) {
    const { data, error } = await supabase
      .from('medication_order_delivery_codes')
      .select('code, verified_at')
      .eq('order_id', orderId)
      .maybeSingle()
    if (error) throw error
    return data ? { code: data.code, verifiedAt: data.verified_at } : null
  },

  /**
   * El pedido para la pantalla del paciente, con el médico de Healthier que lo
   * tomó (el paciente lee perfiles de profesionales por RLS).
   */
  async getForPatient(orderId) {
    const { data, error } = await supabase
      .from('medication_orders')
      .select(`${ORDER_ITEMS_SELECT}, medico:profiles!receta_medico_id(full_name)`)
      .eq('id', orderId)
      .maybeSingle()
    if (error) throw error
    return toCamelCase(data)
  },

  /**
   * "Ya tengo receta": sube la foto o el PDF a su carpeta del bucket privado
   * `recetas-subidas` (sólo la leen el paciente, la farmacia y el super admin).
   * Devuelve la ruta que va en el item.
   */
  async subirReceta(file) {
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error('Tu sesión venció. Volvé a entrar.')
    const patientId = user.id
    // Lee el archivo entero y resuelve el tipo por extensión si el teléfono no
    // lo declaró (ver archivoSubible: 0 KB de Android, handles de iCloud).
    const { blob, contentType } = await aBlobSubible(file, TIPOS_RECETA)
    const ext = extensionDe(file) || (contentType === 'application/pdf' ? 'pdf' : 'jpg')
    const path = `${patientId}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`
    const { error } = await supabase.storage.from(BUCKET_RECETAS).upload(path, blob, { contentType, upsert: false })
    if (error) throw error
    return path
  },

  /** Link temporal para ver una receta subida (paciente dueño, farmacia, super admin). */
  async urlDeRecetaSubida(path, segundos = 600) {
    const { data, error } = await supabase.storage.from(BUCKET_RECETAS).createSignedUrl(path, segundos)
    if (error) throw error
    return data.signedUrl
  },

  /** Farmacia: las recetas subidas de un pedido (migración 254). */
  async getRecetasSubidas(orderId) {
    const { data, error } = await supabase.rpc('farmacia_recetas_subidas_del_pedido', { p_order: orderId })
    if (error) throw error
    return toCamelCase(data ?? [])
  },

  /**
   * Farmacia: aprueba o rechaza la receta subida. Aprobar cobra solo (si no
   * falta lo del médico); rechazar libera la retención. Lo decide la base.
   * Devuelve `{ estado }`: 'rechazada' | 'aprobada_esperando_medico' | 'aprobada_cobrando'.
   */
  async resolverRecetaSubida(orderId, aprobar, motivo = null) {
    const { data, error } = await supabase.rpc('farmacia_resolver_receta_subida', {
      p_order: orderId, p_aprobar: aprobar, p_motivo: motivo,
    })
    if (error) throw error
    return data
  },

  /** Farmacia: items cuya receta coincide sólo en la droga, con la receta al lado (migración 260). */
  async getCoberturasAConfirmar(orderId) {
    const { data, error } = await supabase.rpc('farmacia_coberturas_a_confirmar', { p_order: orderId })
    if (error) throw error
    return toCamelCase(data ?? [])
  },

  /**
   * Farmacia: confirma que la receta cubre el producto (cobra) o lo rechaza
   * (libera y cancela). Lo decide la base. Devuelve `{ estado }`:
   * 'confirmada_cobrando' | 'rechazada'.
   */
  async confirmarCoberturaReceta(orderId, confirmar, motivo = null) {
    const { data, error } = await supabase.rpc('farmacia_confirmar_cobertura_receta', {
      p_order: orderId, p_confirmar: confirmar, p_motivo: motivo,
    })
    if (error) throw error
    return data
  },

  PHARMACY_ID,
}
