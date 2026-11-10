// @ts-check
// Cliente de la API del acta digital, sobre nucleo-fab (N15: una sola puerta a la FAB).
//
// El transporte y el catálogo de direcciones NO viven aquí: `kit vendor` copia de nucleo-fab, por
// tag (package.json), SOLO `src/transporte` y `src/endpoints` a `public/js/nucleo-fab/`, que es lo
// único del núcleo que se publica. Es lo mismo que ya se veía antes en la web: estas llamadas salen
// del navegador de cada móvil. La copia no se edita a mano (`kit check` lo detecta): un cambio va a
// nucleo-fab, se etiqueta y aquí se sube el tag y se repite `npm run vendor` (18-12-2026).
//
// Lo que aprendimos aquí y ahora hace el núcleo (ver su cabecera): key rotativa con cada respuesta,
// el rechazo que llega como `resultado:"error"` y solo se reintenta si la key cambió, alta nueva si
// el dispositivo caduca (cambia `generacion`) y la descarga paciente del play by play (29-11: un
// tiempo máximo a la petición entera lo cortaba a medias en PRISM). En el navegador va con
// `cabeceras: 'navegador'`: solo Content-Type, petición simple, sin el preflight al que la FAB da 405.
import { crearTransporte, HOST_IMAGENES } from './nucleo-fab/src/transporte/index.mjs';
import { urlBase, urlDe } from './nucleo-fab/src/endpoints/index.mjs';

export const ENDPOINTS = {
  playByPlay: urlDe('playByPlay'),
  boxscore: urlDe('estadisticasPartido'),
  buscarClub: urlDe('buscarClub'),
  buscarJugador: urlDe('buscarJugador'),
  club: urlBase('club'),
  fasesGrupos: urlDe('fasesGrupos'),
  calendario: urlDe('horariosJornadas'),
  jugadores: urlDe('jugadoresEquipo'),
};

// Escudos y fotos: GET simple con el token que da la PROPIA sesión (ImgEquipoLocal, Foto…).
// Contesta con Access-Control-Allow-Origin: *. Una jugadora sin foto devuelve un avatar SVG.
export function imageUrl(tipo, token) {
  const t = String(token ?? '').trim();
  return t ? `${HOST_IMAGENES}?tipo=${tipo}&id=${encodeURIComponent(t)}` : null;
}

// Holgado a propósito: el play by play pesa hasta ~130 KB sin comprimir y, con la red del pabellón
// subiendo el vídeo, una descarga BUENA puede tardar más de 10 s. Esto es para lo que está muerto.
export const TIMEOUT_MS = 20_000;

// AbortSignal.timeout no existe en iOS < 16: ahí, un AbortController con su temporizador.
export function conTiempo(ms) {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

/**
 * Sesión con la API del acta. `store` (opcional) guarda la identidad entre arranques:
 *   { load(): Promise<{idDispositivo, key, uid?}|null>, save({idDispositivo, key, uid}): Promise<void> }
 * Es el formato que ya hay en el localStorage de cada móvil: se sigue leyendo tal cual.
 * `tiempos` y `fetch` solo para los tests.
 * @param {{ store?: any, tiempos?: any, fetch?: typeof globalThis.fetch }} [opciones]
 */
export function createActaClient({ store = null, tiempos, fetch } = {}) {
  const almacen = store && {
    async leer() {
      const s = await store.load().catch(() => null);
      return s?.idDispositivo ? { uid: String(s.uid ?? ''), id_dispositivo: String(s.idDispositivo), key: String(s.key ?? '') } : null;
    },
    async guardar(s) {
      await store.save({ idDispositivo: s.id_dispositivo, key: s.key, uid: s.uid });
    },
  };
  const transporte = crearTransporte({
    almacen: almacen || undefined,
    cabeceras: 'navegador',
    // El marcador pide el play by play y la estadística cada pocos segundos: sin pausa entre
    // llamadas (la cola en serie del núcleo sigue evitando que dos se pisen la key).
    pausaMs: 0,
    // Sin reintentos dentro: el bucle de sondeo del marcador ya reintenta y enseña
    // «RECONECTANDO»; los del núcleo (1 + 3 + 8 s) solo alargarían el dato viejo en pantalla.
    esperasMs: [],
    ...(tiempos ? { tiempos } : {}),
    ...(fetch ? { fetch } : {}),
  });

  return {
    call: (url, params = {}) => transporte.llamar(url, params),
    generacion: () => transporte.generacion,
    /** Solo para diagnóstico: longitudes, nunca los valores. */
    describe: () => ({ dispositivo: transporte.identidad.id_dispositivo.length }),
  };
}
