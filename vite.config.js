import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { sentryVitePlugin } from '@sentry/vite-plugin'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { LANDINGS, htmlDeLanding } from './scripts/heads-landings.mjs'

/**
 * Versión del build, embebida en el bundle.
 *
 * Existe para una pregunta concreta y repetida: "¿estoy viendo el fix o el
 * build viejo que me quedó cacheado?". Sin esto se contesta comparando a mano el
 * hash del `index-*.js` contra lo que sirve producción, que no es algo que se le
 * pueda pedir a nadie desde el teléfono.
 *
 * En Vercel el commit sale de `VERCEL_GIT_COMMIT_SHA`; en local, de git. Si las
 * dos fallan (un tarball sin `.git`), queda "dev" y el build NO se rompe: es un
 * cartelito informativo, no puede tirar abajo un deploy.
 */
function versionDelBuild() {
  const sha = process.env.VERCEL_GIT_COMMIT_SHA
    ?? (() => {
      try { return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim() }
      catch { return null }
    })()
  return {
    commit: sha ? sha.slice(0, 7) : 'dev',
    fecha: new Date().toISOString(),
  }
}

const buildInfo = versionDelBuild()

/**
 * /privacidad y /terminos son HTML estáticos (public/*.html) que en Vercel sirve
 * vercel.json. En `vite dev` / `vite preview` no hay vercel.json: sin esto el
 * fallback de la SPA devuelve index.html y el router manda al inicio.
 */
const PAGINAS_ESTATICAS = { '/privacidad': '/privacidad.html', '/terminos': '/terminos.html' }
function paginasEstaticas() {
  const middleware = (req, _res, next) => {
    const [ruta, query] = req.url.split('?')
    const destino = PAGINAS_ESTATICAS[ruta.replace(/\/$/, '')]
    if (destino) req.url = destino + (query ? `?${query}` : '')
    next()
  }
  return {
    name: 'paginas-estaticas',
    configureServer: (server) => { server.middlewares.use(middleware) },
    configurePreviewServer: (server) => { server.middlewares.use(middleware) },
  }
}

/**
 * Cada landing con pauta sale con SU <head> en el HTML que sirve Vercel.
 *
 * Por qué existe: la SPA sirve el mismo index.html en todas las rutas, con el
 * canonical y el og:url apuntando a la principal. Google leía /landing/profesionales
 * (y el resto) como copias de la home y no las indexaba ("Página alternativa con
 * etiqueta canónica adecuada" en Search Console, 2026-12-06). Al terminar el build
 * se copia dist/index.html a dist/landing/<pagina>.html cambiando título,
 * descripción, canonical y tarjetas para compartir; vercel.json reescribe cada
 * ruta a su archivo. Si cambia la forma de esos tags en index.html, el build
 * falla en vez de publicar landings que vuelven a apuntar a la home.
 * Para sumar una landing: agregarla en scripts/heads-landings.mjs, en el rewrite
 * de vercel.json y en public/sitemap.xml (`npm run test:indexacion` controla que estén las tres).
 */
function headsPorLanding() {
  let salida
  return {
    name: 'heads-por-landing',
    apply: 'build',
    configResolved: (config) => { salida = path.resolve(config.root, config.build.outDir) },
    closeBundle() {
      const base = fs.readFileSync(path.join(salida, 'index.html'), 'utf8')
      for (const [ruta, datos] of Object.entries(LANDINGS)) {
        const destino = path.join(salida, `${ruta.slice(1)}.html`)
        fs.mkdirSync(path.dirname(destino), { recursive: true })
        fs.writeFileSync(destino, htmlDeLanding(base, ruta, datos))
      }
    },
  }
}

export default defineConfig({
  define: {
    __BUILD_INFO__: JSON.stringify(buildInfo),
  },
  plugins: [
    paginasEstaticas(),
    headsPorLanding(),
    react(),
    tailwindcss(),
    // Sube source maps a Sentry para que los stack traces minificados se
    // lean como el código real. Sólo corre si hay SENTRY_AUTH_TOKEN (no
    // seteado en dev local) — sin token, el plugin no hace nada y el build
    // no se rompe. El release tiene que ser EXACTAMENTE el mismo string que
    // `Sentry.init({ release })` en runtime (src/lib/sentry.js, vía
    // BUILD_COMMIT) — si no matchean, Sentry no puede asociar el map subido
    // acá con el error que reporta el browser, y el stack trace queda
    // minificado igual.
    process.env.SENTRY_AUTH_TOKEN && sentryVitePlugin({
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      release: { name: buildInfo.commit },
      sourcemaps: { filesToDeleteAfterUpload: ['dist/**/*.js.map'] },
    }),
  ],
  build: {
    // Sólo emite .map cuando se van a subir y borrar después — si no hay
    // token no tiene sentido generarlos (y evita que queden públicos en el
    // deploy por accidente).
    sourcemap: !!process.env.SENTRY_AUTH_TOKEN,
  },
  server: {
    proxy: {
      '/api/anthropic': {
        target: 'https://api.anthropic.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/anthropic/, ''),
        headers: {
          'anthropic-version': '2023-06-01',
        },
      },
    },
  },
})
