// @ts-check
// CATÁLOGO de llamadas a la API de la FAB: el único sitio con recursos y acciones (06). Los nombres
// de acción son los de la FAB, sin traducir (N12). Cada entrada la usa hoy alguna copia: las 21 de
// /v2 del catálogo de DatosFAB (generated/api-catalog.mjs, desde api-catalog.source.json) y las de
// búsqueda, club y horariosFecha que usan cb-el-palo, club-gestion, Cancha y Scout Vídeo.
// Los parámetros de cada una los pone quien llama; la sesión (`id_dispositivo`, `key`) la pone el
// transporte, que además copia `accion` al cuerpo.
import { HOST_APP, HOST_V2, HOST_WEB } from '../transporte/index.mjs';

/** @typedef {{ recurso: string, accion?: string, extra?: Record<string, string>, host?: 'v2' | 'app' | 'web' }} Endpoint */

const HOSTS = { v2: HOST_V2, app: HOST_APP, web: HOST_WEB };

/** @type {Readonly<Record<string, Endpoint>>} */
export const ENDPOINTS = Object.freeze({
  // Búsqueda
  buscarClub: { recurso: 'busqueda.ashx', accion: 'buscarClub' },
  buscarEquipo: { recurso: 'busqueda.ashx', accion: 'buscarEquipo' },
  buscarJugador: { recurso: 'busqueda.ashx', accion: 'buscarJugador' },
  // Club
  equiposClub: { recurso: 'club.ashx', accion: 'equipos' },
  partidosClub: { recurso: 'club.ashx', accion: 'partidosClub' },
  // Equipo
  detalleEquipo: { recurso: 'equipo.ashx', accion: 'detalleEquipo' },
  jugadoresEquipo: { recurso: 'equipo.ashx', accion: 'jugadores' },
  fasesGrupos: { recurso: 'equipo.ashx', accion: 'fasesGrupos' },
  clasificacion: { recurso: 'equipo.ashx', accion: 'clasificacion' },
  horariosJornadas: { recurso: 'equipo.ashx', accion: 'horariosJornadas' },
  horariosFecha: { recurso: 'equipo.ashx', accion: 'horariosFecha' },
  // Jugador
  detalleJugador: { recurso: 'jugador.ashx', accion: 'detalleJugador' },
  datosGlobalesJugadorEquipo: { recurso: 'jugador.ashx', accion: 'datosGlobalesJugadorEquipo' },
  datosMediasJugadorPartidos: { recurso: 'jugador.ashx', accion: 'datosMediasJugadorPartidos' },
  // Categoría
  estadisticaEquipoCC: { recurso: 'categoria.ashx', accion: 'estadisticaEquipoCC' },
  estadisticaJugadoresCC: { recurso: 'categoria.ashx', accion: 'estadisticaJugadoresCC' },
  mejoresJugadoresCategoria: { recurso: 'categoria.ashx', accion: 'mejoresJugadores' },
  // Favoritos de la cuenta de la app
  misEquipos: { recurso: 'misequipos.ashx', accion: 'listado' },
  misJugadores: { recurso: 'misjugadores.ashx', accion: 'listado' },
  misPartidosProximos: { recurso: 'mispartidos.ashx', accion: 'listadoProximos' },
  // Partido (envivo: sin acción)
  playByPlay: { recurso: 'envivo/partido.ashx' },
  estadisticasPartido: { recurso: 'envivo/estadisticas.ashx' },
  comparativa: { recurso: 'envivo/comparativa.ashx' },
  mapaDeTiro: { recurso: 'envivo/mapa-de-tiro.ashx' },
  mejoresJugadoresPartido: { recurso: 'envivo/mejores-jugadores.ashx' },
  videosPartido: { recurso: 'envivo/videos.ashx' },
  entrenadorPartido: { recurso: 'entrenador.ashx', accion: 'partido', extra: { enviar_imagenes: 'false' } },
  // Solo DatosFAB, fuera de su catálogo generado
  busqueda: { recurso: 'busqueda.ashx' }, // buscador: la acción (buscarClub…) la pone quien llama
  club: { recurso: 'club.ashx' }, // ficha de club: ídem
  estadisticaJugadores: { recurso: 'categoria.ashx', accion: 'estadisticaJugadores' },
  delegaciones: { host: 'app', recurso: 'delegaciones.ashx', accion: 'delegaciones' }, // asistente
  equiposJugadores: { host: 'app', recurso: 'equipos-jugadores.ashx' }, // cascada del asistente
  descargar: { host: 'web', recurso: 'descargar.ashx' }, // actas (tipo=estadisticaPartidoExcel|PDF)
});

/**
 * URL de una llamada del catálogo sin query: para quien pone él mismo la acción.
 * @param {string} id
 * @returns {string}
 */
export function urlBase(id) {
  const e = ENDPOINTS[id];
  if (!e) throw new Error(`endpoint desconocido: ${id}`);
  return `${HOSTS[e.host ?? 'v2']}/${e.recurso}`;
}

/**
 * URL de una llamada del catálogo.
 * @param {string} id
 * @returns {string}
 */
export function urlDe(id) {
  const e = ENDPOINTS[id];
  const base = urlBase(id);
  const q = new URLSearchParams();
  if (e.accion) q.set('accion', e.accion);
  for (const [k, v] of Object.entries(e.extra ?? {})) q.set(k, v);
  const query = q.toString();
  return `${base}${query ? `?${query}` : ''}`;
}
