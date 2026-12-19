/**
 * El catálogo de avisos push. **Es la única fuente del copy.**
 *
 * Hasta acá cada texto vivía escrito a mano adentro de un trigger, repartido
 * en cuatro migraciones (091, 097, 149, 150). Eso tenía dos consecuencias
 * feas: nadie podía leer de corrido lo que la plataforma le dice al usuario, y
 * cambiar una palabra era escribir una migración.
 *
 * Ahora el trigger dice **qué pasó** (`tipo` + los ids), y el texto se arma
 * acá. Lo mismo que ya hacen los mails con `_shared/email/templates.ts`.
 *
 * `scripts/push-textos.ts` genera la página de revisión desde este mismo
 * archivo, así que lo que el equipo lee es exactamente lo que se manda.
 */

export type Destinatario = 'paciente' | 'profesional' | 'farmacia'

export type Aviso = {
  title: string
  body: string
  /** A dónde lleva al tocarla. */
  url: string
}

/** Lo que el aviso necesita saber, ya buscado en la base por quien lo manda. */
export type Datos = {
  scheduledAt?: string | null
  isOnDemand?: boolean
  consultationId?: string
  hasRoom?: boolean
  /** Farmacia */
  orderId?: string
  pharmacyName?: string | null
  /** Recetas */
  medicamentos?: string[]
  /** Verificación */
  motivo?: string | null
  permanente?: boolean
  /** Post-consulta */
  professionalName?: string | null
  tieneReceta?: boolean
  /** Recetas: para llevar al detalle y no a la lista */
  prescriptionId?: string
  /** Certificados (migración 222) */
  certificadoId?: string
  certificadoTipo?: string | null
  /** Órdenes de estudios (migración 227) */
  ordenEstudiosId?: string
  /** Devoluciones */
  monto?: number | null
  aCreditos?: boolean
  /** Derivaciones (migración 195) */
  derivacionId?: string
  derivadoPor?: string | null
  /** A quién se derivó: el nombre del profesional o la especialidad. */
  destino?: string | null
  patientName?: string | null
  /** Teleclínica (migración 198): el área del pedido, para volver a su pantalla. */
  vertical?: string | null
  /** Novedades de la consulta (migración 198): qué cargó el profesional. */
  receta?: boolean
  indicaciones?: boolean
  /** Consulta inmediata (275): el pedido y cuánto falta para que venza. */
  requestId?: string
  expiraEn?: string | null
  /** Nombre visible del área (vertical_settings.nombre). */
  verticalNombre?: string | null
  /** Estado de la consulta y si el paciente ya la calificó: deciden a qué pantalla lleva. */
  status?: string | null
  yaCalifico?: boolean
}

const pesos = (n?: number | null) =>
  n == null ? null : '$' + Math.round(n).toLocaleString('es-AR')

const TZ = 'America/Argentina/Buenos_Aires'

function fechaHora(iso: string) {
  const d = new Date(iso)
  return d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', timeZone: TZ }) +
    ' a las ' + d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ })
}

function hora(iso: string) {
  return new Date(iso).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ })
}

/** "lunes 14/12" — para avisos que nombran el día del turno. */
function dia(iso: string) {
  const d = new Date(iso)
  return d.toLocaleDateString('es-AR', { weekday: 'long', timeZone: TZ }) + ' ' +
    d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', timeZone: TZ })
}

const corto = (id?: string) => `#${(id ?? '').slice(0, 8).toUpperCase()}`

/**
 * Cada entrada: para quién es, cuándo se dispara (se muestra en la página de
 * revisión) y cómo se arma el texto.
 */
export const AVISOS = {
  // ── Al paciente ───────────────────────────────────────────────────────────
  'turno-agendado': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional le agenda un turno desde su agenda (si lo reservó el paciente, no se manda: ya lo sabe).',
    build: (d: Datos): Aviso => ({
      title: 'Te agendaron un turno',
      body: d.scheduledAt
        ? `Tu profesional agendó una consulta para el ${fechaHora(d.scheduledAt)}.`
        : 'Tu profesional agendó una consulta de seguimiento.',
      url: '/paciente/consultas',
    }),
  },

  'ondemand-aceptado': {
    para: 'paciente' as Destinatario,
    cuando: 'Consulta inmediata: un profesional aceptó el pedido. Reemplaza a "Te agendaron un turno" y "Turno confirmado", que en una consulta inmediata no van.',
    build: (d: Datos): Aviso => ({
      title: 'Te encontramos un profesional',
      body: `${d.professionalName ?? 'Un profesional'} aceptó tu consulta. Entrá cuando estés listo.`,
      // La pantalla del pedido retoma el aceptado: "Te atiende" + "Entrar a la
      // consulta", o el reintento de tarjeta si la reserva se rechazó.
      url: d.vertical ? `/paciente/ondemand/${d.vertical}` : `/paciente/sala-espera/${d.consultationId}`,
    }),
  },

  'consulta-novedades': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional carga indicaciones o emite la receta de una consulta. Un solo aviso por tanda (90 s de calma o 5 min como techo); si la consulta se está cerrando, lo cuenta el aviso del cierre.',
    build: (d: Datos): Aviso => {
      const que = d.receta && d.indicaciones ? 'tu receta y tus indicaciones'
        : d.receta ? 'tu receta' : 'tus indicaciones'
      const quien = d.professionalName ?? 'Tu profesional'
      // "Gracias por tu consulta" mientras no la calificó; después, el resumen.
      const cierre = (d.status === 'closing' || d.status === 'completed') && !d.yaCalifico
      return {
        title: `Tu profesional ya cargó ${que}`,
        body: d.receta
          ? `${quien} dejó ${que}. Presentá la receta desde el celular en cualquier farmacia.`
          : `${quien} dejó ${que} de la consulta.`,
        url: cierre
          ? `/paciente/consulta/review/${d.consultationId}`
          : `/paciente/consulta/resumen/${d.consultationId}`,
      }
    },
  },

  'pagar-turno': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional pide completar el pago de un turno que quedó sin pagar (migración 263, "Enviar para pagar").',
    build: (d: Datos): Aviso => ({
      title: 'Completá el pago de tu turno',
      body: d.scheduledAt
        ? `Completá el pago de tu turno con ${d.professionalName ?? 'tu profesional'} del ${dia(d.scheduledAt)} a las ${hora(d.scheduledAt)} para confirmarlo.`
        : `Completá el pago de tu turno con ${d.professionalName ?? 'tu profesional'} para confirmarlo.`,
      url: `/paciente/pagar/${d.consultationId}`,
    }),
  },

  'turno-confirmado': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional confirma el turno.',
    build: (): Aviso => ({
      title: 'Turno confirmado',
      body: 'Tu consulta fue confirmada por el profesional.',
      url: '/paciente/consultas',
    }),
  },

  'profesional-listo': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional entra a la sala. Es el aviso que hace que una videoconsulta empiece.',
    build: (d: Datos): Aviso => ({
      title: '¡El profesional está listo!',
      body: 'Tu consulta comenzó. Entrá a la sala ahora.',
      url: d.hasRoom
        ? `/paciente/videollamada/${d.consultationId}`
        : `/paciente/sala-espera/${d.consultationId}`,
    }),
  },

  'recordatorio-manana': {
    para: 'paciente' as Destinatario,
    cuando: 'La noche anterior al turno (lo manda el cron, no un trigger).',
    build: (d: Datos): Aviso => ({
      title: 'Recordatorio de turno',
      body: d.scheduledAt
        ? `Mañana tenés una consulta con ${d.professionalName ?? 'tu profesional'} a las ${hora(d.scheduledAt)}.`
        : `Mañana tenés una consulta con ${d.professionalName ?? 'tu profesional'}.`,
      url: '/paciente/consultas',
    }),
  },

  'recordatorio-pronto': {
    para: 'paciente' as Destinatario,
    cuando: 'Media hora antes del turno (cron).',
    build: (d: Datos): Aviso => ({
      title: 'Tu consulta comienza pronto',
      body: d.scheduledAt
        ? `Tu consulta con ${d.professionalName ?? 'tu profesional'} es a las ${hora(d.scheduledAt)}. ¡Preparate!`
        : `Tu consulta con ${d.professionalName ?? 'tu profesional'} empieza en un rato.`,
      url: '/paciente/consultas',
    }),
  },

  'consulta-cancelada': {
    para: 'paciente' as Destinatario,
    cuando: 'Se cancela el turno, y no lo canceló el paciente.',
    build: (): Aviso => ({
      title: 'Consulta cancelada',
      body: 'Tu consulta fue cancelada. Podés reservar un nuevo turno.',
      url: '/paciente/consultas',
    }),
  },

  // ── NUEVOS: acompañan a los mails que ya existían ─────────────────────────
  'post-consulta': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional cierra la consulta. Recién ahí existen el resumen, el diagnóstico y las recetas.',
    build: (d: Datos): Aviso => ({
      title: 'Tu resumen ya está listo',
      body: d.tieneReceta
        ? `${d.professionalName ?? 'Tu profesional'} dejó el resumen de la consulta y tu receta.`
        : `${d.professionalName ?? 'Tu profesional'} dejó el resumen de la consulta y las indicaciones.`,
      url: `/paciente/consulta/resumen/${d.consultationId}`,
    }),
  },

  'receta-emitida': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional emite una receta electrónica.',
    build: (d: Datos): Aviso => ({
      title: 'Tu receta ya está disponible',
      body: d.medicamentos?.length
        ? `${d.medicamentos.join(' · ')}. Presentala desde el celular en cualquier farmacia.`
        : 'Presentala desde el celular en cualquier farmacia.',
      url: d.prescriptionId ? `/paciente/receta/${d.prescriptionId}` : '/paciente/recetas',
    }),
  },

  // Migración 223: la farmacia autorizó una receta que había quedado
  // "Pendiente de autorización" de la obra social.
  'receta-autorizada': {
    para: 'paciente' as Destinatario,
    cuando: 'La farmacia de Healthier autoriza una receta que estaba pendiente de autorización de la obra social. Una vez por receta.',
    build: (d: Datos): Aviso => ({
      title: d.medicamentos?.length
        ? `Ya podés comprar tu ${d.medicamentos[0]}`
        : 'Ya podés comprar tu medicamento',
      body: 'Tu obra social autorizó la receta. Pedila en la farmacia de la app.',
      url: '/paciente/farmacia',
    }),
  },

  // Migración 216: tratamiento prolongado. Cada receta posdatada se puede
  // comprar recién desde su fecha; ese día se le avisa una vez.
  'receta-habilitada': {
    para: 'paciente' as Destinatario,
    cuando: 'Empieza a valer una receta posdatada (tratamiento prolongado). Una vez por receta, a las 9 de la mañana del día en que se habilita.',
    build: (d: Datos): Aviso => ({
      title: d.medicamentos?.length
        ? `Ya podés comprar tu ${d.medicamentos[0]}`
        : 'Ya podés comprar tu medicamento',
      body: 'Tu próxima receta está habilitada desde hoy. Pedila en la farmacia de la app o presentala en cualquier farmacia.',
      url: '/paciente/farmacia',
    }),
  },

  // Migración 222: constancia de atención o certificado de reposo.
  'certificado-emitido': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional emite un certificado (constancia de atención, reposo, escolar o libre).',
    build: (d: Datos): Aviso => ({
      title: d.certificadoTipo === 'reposo' ? 'Tu certificado de reposo ya está disponible'
        : d.certificadoTipo === 'escolar' ? 'Tu certificado escolar ya está disponible'
        : d.certificadoTipo === 'libre' ? 'Tu certificado ya está disponible'
        : 'Tu constancia de atención ya está disponible',
      body: `${d.professionalName ?? 'Tu profesional'} te lo emitió. Lo encontrás en tu Bóveda, listo para compartir.`,
      url: '/paciente/certificados',
    }),
  },

  // Migración 227: orden de estudios emitida por el servicio de recetas.
  'orden-estudios-emitida': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional emite una orden de estudios.',
    build: (d: Datos): Aviso => ({
      title: 'Tu orden de estudios ya está disponible',
      body: `${d.professionalName ?? 'Tu profesional'} te la emitió. La encontrás en tu Bóveda, lista para presentar en el laboratorio.`,
      url: '/paciente/ordenes-estudios',
    }),
  },

  'pedido-confirmado': {
    para: 'paciente' as Destinatario,
    cuando: 'Se acredita el pago del pedido de farmacia.',
    build: (d: Datos): Aviso => ({
      title: 'Pedido confirmado',
      body: `${d.pharmacyName ?? 'La farmacia'} ya está preparando tu pedido ${corto(d.orderId)}.`,
      url: `/paciente/farmacia/pedido/${d.orderId}`,
    }),
  },

  'pedido-enviado': {
    para: 'paciente' as Destinatario,
    cuando: 'La farmacia marca el pedido como enviado.',
    build: (d: Datos): Aviso => ({
      title: 'Tu pedido está en camino',
      body: 'Va hacia tu domicilio. Abrí el pedido: adentro está el código que tenés que dar al recibirlo.',
      url: `/paciente/farmacia/pedido/${d.orderId}`,
    }),
  },

  'pedido-entregado': {
    para: 'paciente' as Destinatario,
    cuando: 'La farmacia marca el pedido como entregado.',
    build: (d: Datos): Aviso => ({
      title: 'Pedido entregado',
      body: 'Listo. Cualquier cosa, escribinos desde la app.',
      url: `/paciente/farmacia/pedido/${d.orderId}`,
    }),
  },

  'pedido-cancelado': {
    para: 'paciente' as Destinatario,
    cuando: 'La farmacia cancela el pedido.',
    build: (d: Datos): Aviso => ({
      title: 'Tu pedido se canceló',
      body: d.motivo
        ? `${d.motivo}. Si ya lo pagaste, la devolución sale automáticamente.`
        : 'Si ya lo pagaste, la devolución sale automáticamente.',
      url: `/paciente/farmacia/pedido/${d.orderId}`,
    }),
  },

  // ── Pedidos de receta (migraciones 254/256) ──────────────────────────────
  // El pago se RETIENE hasta que la receta queda resuelta: nada de "pagaste" ni
  // de "devolución" mientras no se cobró.
  'pedido-receta-tomado': {
    para: 'paciente' as Destinatario,
    cuando: 'Un médico de Healthier toma el pedido de receta del paciente.',
    build: (d: Datos): Aviso => ({
      title: 'Un médico tomó tu pedido',
      body: `${d.professionalName ?? 'Un médico de Healthier'} está haciendo tu receta. Si necesita algún dato, te llama. Hasta que esté lista, no se te cobra.`,
      url: `/paciente/farmacia/pedido/${d.orderId}`,
    }),
  },

  'pedido-receta-lista': {
    para: 'paciente' as Destinatario,
    cuando: 'La receta del pedido quedó resuelta (la hizo el médico o la farmacia aprobó la que subió) y se cobró la reserva.',
    build: (d: Datos): Aviso => ({
      title: 'Receta lista: tu pedido está en preparación',
      body: `Cobramos ${pesos(d.monto) ?? 'el pedido'} y ${d.pharmacyName ?? 'la farmacia'} ya lo está preparando.`,
      url: `/paciente/farmacia/pedido/${d.orderId}`,
    }),
  },

  'pedido-receta-liberado': {
    para: 'paciente' as Destinatario,
    cuando: 'El pedido retenido se cancela (el médico no recetó, la farmacia rechazó la receta subida o venció la reserva). Se libera la reserva de la tarjeta.',
    build: (d: Datos): Aviso => ({
      title: 'No se te cobró nada',
      // Algunos motivos (el del barrido) ya dicen que no se cobró.
      body: !d.motivo ? 'Cancelamos el pedido y liberamos la reserva de tu tarjeta.'
        : /cobr|liber/i.test(d.motivo) ? d.motivo
        : `${d.motivo.replace(/\.$/, '')}. Liberamos la reserva de tu tarjeta.`,
      url: `/paciente/farmacia/pedido/${d.orderId}`,
    }),
  },

  // ── Pagos ─────────────────────────────────────────────────────────────────
  // El pago aprobado no tiene aviso propio: el turno confirmado y el pedido
  // confirmado ya lo dicen. Lo que faltaba es enterarse de la devolución.
  'devolucion-hecha': {
    para: 'paciente' as Destinatario,
    cuando: 'Se hace la devolución de un pago (a la tarjeta o como crédito en Healthier).',
    build: (d: Datos): Aviso => ({
      title: d.aCreditos ? 'Te acreditamos la devolución' : 'Te devolvimos el pago',
      body: d.aCreditos
        ? `${pesos(d.monto) ?? 'El importe'} ya está disponible como crédito para tu próxima consulta.`
        : `${pesos(d.monto) ?? 'El importe'} vuelve a tu medio de pago. Puede tardar entre 5 y 10 días hábiles en verse.`,
      url: '/paciente/comprobantes',
    }),
  },

  'devolucion-rechazada': {
    para: 'paciente' as Destinatario,
    cuando: 'Healthier rechaza un pedido de devolución.',
    build: (d: Datos): Aviso => ({
      title: 'No pudimos hacer la devolución',
      body: d.motivo
        ? `${d.motivo}. Si tenés dudas, escribinos desde la app.`
        : 'Revisamos tu pedido y no corresponde la devolución. Si tenés dudas, escribinos desde la app.',
      url: '/paciente/comprobantes',
    }),
  },

  'derivacion-nueva': {
    para: 'paciente' as Destinatario,
    cuando: 'Un profesional lo deriva a otro profesional o a una especialidad.',
    build: (d: Datos): Aviso => ({
      title: 'Tu profesional te derivó',
      body: `${d.derivadoPor ?? 'Tu profesional'} te derivó a ${d.destino ?? 'otro profesional'}. Entrá para ver el motivo y reservar.`,
      url: `/paciente/derivaciones/${d.derivacionId}`,
    }),
  },

  'derivacion-rechazada': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional al que lo derivaron no puede tomar la derivación.',
    build: (d: Datos): Aviso => ({
      title: 'Elegí otro profesional',
      body: `${d.destino ?? 'El profesional'} no puede tomar tu derivación. Podés reservar con otro de la misma especialidad.`,
      url: `/paciente/derivaciones/${d.derivacionId}`,
    }),
  },

  // ── A la farmacia (migración 278) ─────────────────────────────────────────
  // A todas las cuentas de farmacia (pharmacy_admin / pharmacy_operator). Sólo
  // pedidos con plata de por medio: un carrito sin pagar no le suena a nadie.
  // Sin medicamentos ni nombre del paciente: se lee en la pantalla bloqueada.
  'farmacia-pedido-nuevo': {
    para: 'farmacia' as Destinatario,
    cuando: 'Un pedido de farmacia queda pago (o bonificado): ya se puede preparar.',
    build: (d: Datos): Aviso => ({
      title: 'Nuevo pedido para preparar',
      body: `Entró el pedido ${corto(d.orderId)}${d.monto != null ? ` (${pesos(d.monto)})` : ''}. Ya se puede preparar: entrá para verlo.`,
      url: `/farmacia/pedidos/${d.orderId}`,
    }),
  },

  'farmacia-confirmar-receta': {
    para: 'farmacia' as Destinatario,
    cuando: 'La receta de un pedido retenido no coincide exacto con el producto y la farmacia tiene que confirmarla. Si nadie la confirma en 5 días se libera la retención.',
    build: (d: Datos): Aviso => ({
      title: 'Confirmá una receta',
      body: `El pedido ${corto(d.orderId)} tiene la receta lista y espera tu confirmación para cobrarse.`,
      url: `/farmacia/pedidos/${d.orderId}`,
    }),
  },

  // ── Al profesional ────────────────────────────────────────────────────────
  'pedido-receta-nuevo': {
    para: 'profesional' as Destinatario,
    cuando: 'Entra un pedido de farmacia que necesita receta (sólo a los médicos de Healthier). Se manda a todos: el primero que lo toma se lo queda.',
    build: (d: Datos): Aviso => ({
      title: 'Nuevo pedido de receta',
      // Sin el nombre del medicamento: el aviso se lee en la pantalla bloqueada.
      body: `${d.patientName ?? 'Un paciente'} necesita una receta para su pedido de farmacia. El primero que lo toma, lo atiende.`,
      url: '/profesional/pedidos-receta',
    }),
  },

  'pro-consulta-nueva': {
    para: 'profesional' as Destinatario,
    cuando: 'Un paciente le reserva un turno o le pide una consulta inmediata.',
    build: (d: Datos): Aviso => ({
      title: d.isOnDemand ? 'Consulta inmediata disponible' : 'Nueva consulta reservada',
      body: d.isOnDemand
        ? 'Un paciente está buscando atención ahora.'
        : 'Un paciente reservó un turno con vos.',
      url: '/profesional/dashboard',
    }),
  },

  'pro-derivacion-recibida': {
    para: 'profesional' as Destinatario,
    cuando: 'Otro profesional le deriva un paciente a él (no se manda si la derivación es a una especialidad).',
    build: (d: Datos): Aviso => ({
      title: 'Te derivaron un paciente',
      body: `${d.derivadoPor ?? 'Un profesional'} te derivó a ${d.patientName ?? 'un paciente'}. Va a reservar un turno en tu agenda.`,
      url: `/profesional/derivaciones/${d.derivacionId}`,
    }),
  },

  'pro-pago-recibido': {
    para: 'profesional' as Destinatario,
    cuando: 'El paciente paga la consulta.',
    build: (): Aviso => ({
      title: 'Te pagaron la consulta',
      body: 'El paciente ya abonó. El turno queda confirmado.',
      url: '/profesional/dashboard',
    }),
  },

  'pro-paciente-esperando': {
    para: 'profesional' as Destinatario,
    cuando: 'El paciente entra a la sala de espera.',
    build: (d: Datos): Aviso => ({
      title: d.isOnDemand ? 'Consulta inmediata — paciente listo' : 'Tenés un paciente esperando',
      body: 'Entrá a la sala para atenderlo.',
      url: `/profesional/videollamada/${d.consultationId}`,
    }),
  },

  'pro-consulta-cancelada': {
    para: 'profesional' as Destinatario,
    cuando: 'El paciente cancela el turno.',
    build: (): Aviso => ({
      title: 'Un paciente canceló',
      body: 'Se liberó el turno en tu agenda.',
      url: '/profesional/agenda',
    }),
  },

  'pro-recordatorio-1h': {
    para: 'profesional' as Destinatario,
    cuando: 'Una hora antes del turno (cron).',
    build: (d: Datos): Aviso => ({
      title: 'Tenés una consulta en una hora',
      body: d.scheduledAt ? `Tu próxima consulta es a las ${hora(d.scheduledAt)}.` : 'Tenés una consulta pronto.',
      url: '/profesional/agenda',
    }),
  },

  // Urgente (migración 275): canal propio en Android y time-sensitive en iOS.
  // Sin el motivo del paciente: el texto viaja por Expo/Apple/Google y se ve en
  // la pantalla bloqueada; el motivo se lee recién al abrir el pedido.
  'pro-consulta-inmediata': {
    para: 'profesional' as Destinatario,
    urgente: true,
    cuando: 'Entra un pedido de consulta inmediata y el profesional está de guardia (franja o switch manual). Les suena a todos los elegibles a la vez.',
    build: (d: Datos): Aviso => {
      const area = d.verticalNombre ?? (d.vertical ? d.vertical.charAt(0).toUpperCase() + d.vertical.slice(1) : null)
      const min = d.expiraEn ? Math.max(1, Math.ceil((new Date(d.expiraEn).getTime() - Date.now()) / 60_000)) : null
      return {
        title: area ? `Consulta inmediata · ${area}` : 'Consulta inmediata',
        body: min ? `Un paciente busca atención ahora. Responder en ${min} min.` : 'Un paciente busca atención ahora.',
        url: d.requestId ? `/profesional/dashboard?pedido=${d.requestId}` : '/profesional/dashboard',
      }
    },
  },

  'pro-disponibilidad-por-vencer': {
    para: 'profesional' as Destinatario,
    cuando: 'Al latido de consulta inmediata le quedan 10 minutos de vigencia (cron).',
    build: (): Aviso => ({
      title: '¿Seguís disponible?',
      body: 'En 10 minutos dejás de aparecer para los pacientes. Abrí Healthier para seguir disponible.',
      url: '/profesional/dashboard',
    }),
  },

  'pro-verificado': {
    para: 'profesional' as Destinatario,
    cuando: 'El equipo aprueba su documentación.',
    build: (): Aviso => ({
      title: '¡Tu perfil fue verificado!',
      body: 'Ya podés recibir consultas en Healthier.',
      url: '/profesional/dashboard',
    }),
  },

  'pro-observado': {
    para: 'profesional' as Destinatario,
    cuando: 'El equipo le devuelve la documentación con observaciones.',
    build: (d: Datos): Aviso => ({
      title: d.permanente ? 'Tu perfil fue rechazado' : 'Tu perfil necesita revisión',
      body: d.motivo ?? 'Revisá el detalle en tu panel.',
      url: '/profesional/dashboard',
    }),
  },

  // ── Emergencias ───────────────────────────────────────────────────────────
  'pro-emergencia-asignada': {
    para: 'profesional' as Destinatario,
    cuando: 'Se le asigna una emergencia.',
    build: (): Aviso => ({
      title: 'Emergencia asignada',
      body: 'Te asignaron una emergencia. Entrá para ver la dirección.',
      url: '/profesional/emergencias',
    }),
  },

  'emergencia-en-camino': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional sale hacia el domicilio.',
    build: (): Aviso => ({
      title: 'La ambulancia está en camino',
      body: 'Ya salió hacia tu domicilio. Podés seguirla desde la app.',
      url: '/paciente/sos',
    }),
  },

  'emergencia-llego': {
    para: 'paciente' as Destinatario,
    cuando: 'El profesional llega al domicilio.',
    build: (): Aviso => ({
      title: 'La ambulancia llegó',
      body: 'Está en la puerta de tu domicilio.',
      url: '/paciente/sos',
    }),
  },

  'emergencia-cancelada': {
    para: 'paciente' as Destinatario,
    cuando: 'Se cancela la emergencia; se avisa siempre al otro lado, nunca a quien la canceló.',
    build: (): Aviso => ({
      title: 'Emergencia cancelada',
      body: 'La emergencia fue cancelada.',
      url: '/paciente/sos',
    }),
  },
} as const

export type Tipo = keyof typeof AVISOS

export function construir(tipo: Tipo, datos: Datos = {}): Aviso | null {
  const a = AVISOS[tipo]
  if (!a) return null
  return (a.build as (d: Datos) => Aviso)(datos)
}
