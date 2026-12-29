// Título, descripción y canonical propios de cada landing con pauta.
// Lo usa el plugin `headsPorLanding` de vite.config.js; está aparte para que
// `npm run test:indexacion` lo pruebe sin cargar Vite.

export const LANDINGS = {
  '/landing/profesionales': {
    titulo: 'Healthier para profesionales — Atendé online, cuando quieras',
    descripcion: 'Agenda, historia clínica, recetas electrónicas y cobros al instante en una sola plataforma. Sumá tu práctica a Healthier: el alta es gratuita.',
  },
  '/landing/pediatria': {
    titulo: 'Pediatra online — Healthier',
    descripcion: 'Consultá con pediatras verificados desde tu casa, sin esperar la guardia. Turnos en minutos y receta digital válida en todo el país.',
  },
  '/landing/sin-cobertura-medica': {
    titulo: 'Médico sin cobertura médica — Healthier',
    descripcion: 'Médicos verificados y precios claros antes de reservar. Consultá online sin obra social ni prepaga, con receta digital al instante.',
  },
  '/landing/medico-online': {
    titulo: 'Médico online — Healthier',
    descripcion: 'Elegí médico, mirá el precio y reservá en minutos. Consultas online con profesionales verificados y receta digital.',
  },
  // Prueba de Kontext (pacientes, anuncio «Sin obra social. Sin cuotas. Sin vueltas.»). Mientras sea prueba: sin indexar y fuera del sitemap.
  '/landing/consulta-online': {
    titulo: 'Consulta médica online — Healthier',
    descripcion: 'Sin obra social y sin cuotas: pagás solo cuando consultás. Un profesional verificado por videollamada y la receta electrónica en la app.',
    noindex: true,
  },
}

const SITIO = 'https://www.healthier.com.ar'
const escaparAtributo = (t) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function htmlDeLanding(html, ruta, { titulo, descripcion, noindex = false }) {
  const url = SITIO + ruta
  const t = escaparAtributo(titulo)
  const d = escaparAtributo(descripcion)
  const cambios = [
    [/<title>[^<]*<\/title>/, `<title>${t}</title>`],
    [/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${d}" />`],
    [/<link rel="canonical" href="[^"]*" \/>/, `<link rel="canonical" href="${url}" />`],
    [/<meta property="og:url" content="[^"]*" \/>/, `<meta property="og:url" content="${url}" />`],
    [/<meta property="og:title" content="[^"]*" \/>/, `<meta property="og:title" content="${t}" />`],
    [/<meta property="og:description" content="[^"]*" \/>/, `<meta property="og:description" content="${d}" />`],
    [/<meta name="twitter:title" content="[^"]*" \/>/, `<meta name="twitter:title" content="${t}" />`],
    [/<meta name="twitter:description" content="[^"]*" \/>/, `<meta name="twitter:description" content="${d}" />`],
  ]
  for (const [patron, reemplazo] of cambios) {
    if (!patron.test(html)) throw new Error(`heads-por-landing: index.html no tiene ${patron} (¿cambió el <head>?)`)
    html = html.replace(patron, () => reemplazo)
  }
  if (noindex) html = html.replace('</head>', () => '  <meta name="robots" content="noindex" />\n  </head>')
  return html
}
