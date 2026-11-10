// @ts-check
// TRANSPORTE de la API de Afición FAB: sesión, key rotativa, reintentos, tiempos y cola (en serie o de N en N).
// Isomórfico (Node, navegador, WebView): `fetch`, `crypto.getRandomValues`, `AbortController`,
// `TextDecoder`; nada de `node:` ni de Buffer.
//
// Semilla: club-gestion src/fab/transporte.mjs; descarga paciente de marcador-directo
// public/js/acta.mjs. Lo que cada punto costó en un fallo real (inventario 1.1 y 2.1-2.5):
// 1. Cabeceras: en Node, las de la app (con las de un navegador, Cloudflare delante de /v2 da 403);
//    en el navegador, SOLO Content-Type: así es una petición simple, sin el preflight OPTIONS al
//    que la FAB contesta 405 (`cabeceras: 'navegador'`).
// 2. `accion` también en el BODY: la FAB ya no la lee de la query («Faltan parámetros»).
// 3. La `key` ROTA con CADA respuesta: se guarda la última y se manda en la siguiente.
// 4. Un rechazo de key llega como `resultado:"error"`, igual que un «no hay datos». Solo se
//    reintenta si, tras renovar, la key es DISTINTA de la que usó la llamada; recién renovada
//    (30 s), un rechazo es del DATO (la clasificación en pretemporada da error de verdad).
// 5. Las llamadas autenticadas van en SERIE y con pausa: la FAB tumba ráfagas y dos llamadas a la
//    vez se pisan la key. Con la cola, la ráfaga de DatosFAB del 16-12 (seis llamadas con la key
//    rancia; solo la primera renovaba y las demás se quedaban con el rechazo) no puede pasar.
// 6. Si la FAB ya no reconoce el dispositivo, se da de alta otro (CG y MD; PA lanzaba error) y
//    cambia `generacion`: los tokens Id* de la identidad anterior mueren con ella.
// 7. Tiempos: `cabecera` hasta que contesta, `silencio` sin recibir ni un byte y `tope` para la
//    descarga entera. Un tiempo máximo a la petición ENTERA cortaba el PBP (~122 KB sin comprimir)
//    a medias en el pabellón y nunca llegaba (MD 29-11-26).
// 8. Concurrencia OPCIONAL (`concurrencia`, por defecto 1 = en serie). La FAB acepta alguna rotación
//    anterior de la key, así que unas pocas llamadas a la vez funcionan (Scout baja una competición, 136
//    llamadas, de 4 en 4 en 9 s), SIEMPRE que el alta y la renovación sean UNA y compartida:
//    un rechazo con la key que otra llamada ya renovó se repite con la nueva, sin otro `acceso`.
// 9. El ESTADO HTTP de la última respuesta sale con `llamarDetalle` (la captura de DatosFAB decide el
//    backoff con el 429), y los errores de HTTP lo llevan en `error.estado`.

// 10. La FAB nos RECHAZA (401, 403, 429 —su límite de peticiones, que llega en JSON y sin `resultado`—, o pide verificar que somos su app): se para. Ni se reintenta, ni se da de alta otro
//    dispositivo, ni se prueba el servidor anterior; el error sale con `estado` (y `verificacion`) para que quien llama espere.

// Servidor de la FAB. Hasta el 29-12-26 eran dos: la API /v2 y las actas iban por HOST_WEB_ANTERIOR, que desde ese día
// contesta 403; la app oficial (5.0.45) lo pide ya todo, con las mismas rutas, a HOST_APP.
// VOLVER ATRÁS, a mano y nunca solo: `HOST_WEB = HOST_WEB_ANTERIOR` y versión nueva, o el tag v0.18.0 en el producto.
export const HOST_APP = 'https://appaficionfab.gesdeportiva.es';
export const HOST_WEB_ANTERIOR = 'https://appaficion.andaluzabaloncesto.org';
export const HOST_WEB = HOST_APP;
export const HOST_DISPOSITIVO = `${HOST_APP}/dispositivo.ashx`;
export const HOST_V2 = `${HOST_WEB}/v2`;
export const HOST_IMAGENES = `${HOST_APP}/imagenes.ashx`;

export const VERSION_APP = '50014';
const RENOVAR_MIN_MS = 30_000;
/** Freno tras un rechazo (401, 403, 429, verificación): nadie pide nada hasta que pase, o lo que diga `Retry-After` (como mucho, una hora). */
const FRENO_RECHAZO_MS = 60_000;
const FRENO_RECHAZO_MAX_MS = 3_600_000;
/** Freno tras un `acceso` que LANZÓ (corte de red o cuelgue): corto, para recuperarse en cuanto vuelve la red. */
const RENOVAR_MIN_CORTE_MS = 5_000;

/** Cabeceras de la app Android oficial (para Node). */
export function cabecerasApp() {
  return {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'es-ES,es;q=0.9,en-US;q=0.8,en;q=0.7',
    'Content-Type': 'application/x-www-form-urlencoded',
    Origin: 'https://localhost',
    Referer: 'https://localhost/',
    'X-Requested-With': 'com.indalweb.aficionFAB',
    'User-Agent':
      'Mozilla/5.0 (Linux; Android 14; sdk_gphone64_x86_64 Build/UE1A.230829.036.A4; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/113.0.5672.136 Mobile Safari/537.36',
  };
}

/** En el navegador: petición simple (sin preflight). */
export const cabecerasNavegador = () => ({ 'Content-Type': 'application/x-www-form-urlencoded' });

/** @param {Uint8Array} datos @returns {any} el JSON del cuerpo, o null si no lo es. */
function jsonDe(datos) {
  try {
    return JSON.parse(new TextDecoder().decode(datos));
  } catch {
    return null;
  }
}

/**
 * `resultado:"error"` o sin respuesta: puede ser key rancia o un error de datos.
 * @param {any} payload
 */
export function rechazado(payload) {
  return !payload || String(payload.resultado ?? '').trim().toLowerCase() === 'error';
}

/**
 * ¿La FAB pide verificar que quien llama es su app (campos de la 5.0.45), o ya nos ha rechazado por eso?
 * @param {any} payload
 */
export function pideVerificacion(payload) {
  return [payload?.integridad_requerida, payload?.integridad_rechazada].some(diceQueSi);
}

/** Un valor vacío, falso o que empieza por «no» («NO_REQUERIDO») es que no; de un objeto o una lista, lo que lleve dentro. @param {any} v @returns {boolean} */
function diceQueSi(v) {
  if (v && typeof v === 'object') return Object.values(v).some(diceQueSi);
  return !/^(|0|false|n|none|null|undefined|no([ _-].*)?)$/i.test(String(v ?? '').trim());
}

/** @param {any} payload */
function pararSiPideVerificacion(payload) {
  if (pideVerificacion(payload)) throw Object.assign(new Error('La FAB pide verificar que somos su app: no se sigue'), { estado: 403, verificacion: true });
}

/** Un rechazo de la FAB a quien llama: insistir no lo arregla. @param {any} error */
const esRechazoDeAcceso = (error) => error?.verificacion === true || esEstadoDeRechazo(error?.estado);

/** @param {unknown} estado */
const esEstadoDeRechazo = (estado) => estado === 401 || estado === 403 || estado === 429;

/** Solo un JSON legible con `resultado:error`. */
const rechazadoEnJson = (/** @type {any} */ p) => p !== null && rechazado(p);

const esperarMs = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

function uidNuevo() {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Semáforo mínimo: como mucho `max` tareas a la vez.
 * @param {number} max
 */
function limitador(max) {
  let activas = 0;
  /** @type {(() => void)[]} */
  const espera = [];
  const siguiente = () => {
    if (activas >= max || !espera.length) return;
    activas += 1;
    /** @type {() => void} */ (espera.shift())();
  };
  /** @template T @param {() => Promise<T>} tarea @returns {Promise<T>} */
  return async (tarea) => {
    await new Promise((resolve) => {
      espera.push(() => resolve(undefined));
      siguiente();
    });
    try {
      return await tarea();
    } finally {
      activas -= 1;
      siguiente();
    }
  };
}

/**
 * @typedef {{ cabecera?: number, silencio?: number, tope?: number }} Tiempos
 */

/**
 * Descarga sin cortar lo que está bajando: `cabecera` hasta la respuesta, `silencio` entre trozos y `tope` total.
 * @param {typeof fetch} fetchImpl @param {string | URL} url @param {RequestInit} init @param {Required<Tiempos>} t
 * @returns {Promise<{ res: Response, bytes: Uint8Array }>}
 */
async function descargaPaciente(fetchImpl, url, init, t) {
  const c = new AbortController();
  let espera = setTimeout(() => c.abort(new Error(`sin respuesta en ${t.cabecera} ms`)), t.cabecera);
  const rearmar = () => {
    clearTimeout(espera);
    espera = setTimeout(() => c.abort(new Error(`${t.silencio} ms sin recibir nada`)), t.silencio);
  };
  const total = setTimeout(() => c.abort(new Error(`descarga de más de ${t.tope} ms`)), t.tope);
  try {
    const res = await fetchImpl(url, { ...init, signal: c.signal });
    rearmar();
    /** @type {Uint8Array[]} */
    const trozos = [];
    if (typeof res.body?.getReader === 'function') {
      const lector = res.body.getReader();
      const cortado = new Promise((_, rechazar) => c.signal.addEventListener('abort', () => rechazar(c.signal.reason)));
      for (;;) {
        const { done, value } = await Promise.race([lector.read(), cortado]);
        if (done) break;
        rearmar();
        trozos.push(value);
      }
    } else {
      trozos.push(new Uint8Array(await res.arrayBuffer()));
    }
    const bytes = new Uint8Array(trozos.reduce((n, x) => n + x.length, 0));
    let i = 0;
    for (const x of trozos) {
      bytes.set(x, i);
      i += x.length;
    }
    return { res, bytes };
  } finally {
    clearTimeout(espera);
    clearTimeout(total);
  }
}

/**
 * @param {object} [o]
 * @param {{ uid?: string, id_dispositivo?: string }} [o.identidad] identidad guardada (vacía = alta nueva)
 * @param {(id: { uid: string, id_dispositivo: string }) => void} [o.alRegistrar] persiste una identidad nueva
 * @param {string} [o.keyInicial] última key conocida (al retomar una sesión guardada)
 * @param {import('../sesion/index.mjs').AlmacenSesion} [o.almacen] dónde se guarda la sesión; se lee al arrancar
 * @param {'app' | 'navegador'} [o.cabeceras]
 * @param {number} [o.pausaMs] pausa tras cada llamada autenticada
 * @param {Tiempos} [o.tiempos]
 * @param {number[]} [o.esperasMs] esperas entre reintentos de red (longitud = nº de reintentos)
 * @param {number} [o.concurrenciaImagenes]
 * @param {number} [o.concurrencia] llamadas autenticadas a la vez (1 = en serie, lo seguro para procesos por lotes)
 * @param {boolean} [o.lanzarEnHttp] true (por defecto): un 5xx, o un no-2xx sin JSON, se reintenta y acaba lanzando. false: se
 *   devuelve tal cual (`{payload: null, estado}`) y NO cuenta como rechazo de la key; para quien decide con el estado (DatosFAB)
 * @param {(msg: string) => void} [o.log]
 * @param {typeof fetch} [o.fetch]
 * @param {() => number} [o.reloj]
 * @param {(ms: number) => Promise<void>} [o.esperar]
 */
export function crearTransporte({
  identidad = {},
  alRegistrar = () => {},
  keyInicial = '',
  almacen,
  cabeceras = 'app',
  pausaMs = 300,
  tiempos = {},
  esperasMs = [1_000, 3_000, 8_000],
  concurrenciaImagenes = 3,
  concurrencia = 1,
  lanzarEnHttp = true,
  log = () => {},
  fetch: fetchImpl = globalThis.fetch,
  reloj = Date.now,
  esperar = esperarMs,
} = {}) {
  const t = { cabecera: 20_000, silencio: 20_000, tope: 180_000, ...tiempos };
  const sesion = { uid: String(identidad.uid ?? ''), id_dispositivo: String(identidad.id_dispositivo ?? ''), key: String(keyInicial) };
  const deCabeceras = cabeceras === 'navegador' ? cabecerasNavegador : cabecerasApp;
  const limitarLlamadas = limitador(Math.max(1, Math.floor(concurrencia) || 1));
  /** @type {Promise<void> | null} */
  let arrancando = null;
  /** @type {Promise<'acceso' | 'registro' | false> | null} */
  let renovando = null;
  let ultimaRenovacion = Number.NEGATIVE_INFINITY;
  /** El último `acceso` falló por algo pasajero (red, 5xx, 429...): un rechazo posterior no es un error de datos. */
  let accesoFallo = false;
  /** El último `acceso` LANZÓ (red o cuelgue), no contestó con un estado: el freno es el corto. */
  let accesoLanzo = false;
  /** El rechazo (401, 403, verificación) con que cayó el último `acceso`: lo llevan los errores que salen por él. @type {{ estado?: number, verificacion?: boolean }} */
  let motivoAcceso = {};
  const frenoMs = () => (accesoLanzo ? RENOVAR_MIN_CORTE_MS : RENOVAR_MIN_MS);
  const stats = { llamadas: 0, reintentos: 0, rechazos: 0, renovaciones: 0, reintentosRed: 0, registros: 0 };
  const limitarImagenes = limitador(Math.max(1, concurrenciaImagenes));
  /** @type {Promise<void> | null} */
  let cargando = almacen ? null : Promise.resolve();
  /** El último alta tras un rechazo cayó: la key guardada es rancia y, dentro del freno, no se manda ningún dato con ella. */
  let altaCaida = false;
  /** @type {Promise<void>} */
  let guardando = Promise.resolve();

  /** Lee la sesión guardada una vez, antes de la primera llamada (si no vino una identidad explícita). */
  function cargar() {
    // La promesa se comparte: las llamadas en paralelo esperan a la lectura y no ven una identidad vacía.
    cargando ??= (async () => {
      const s = await almacen?.leer().catch(() => null);
      if (s && !sesion.id_dispositivo) Object.assign(sesion, s);
    })();
    return cargando;
  }

  /** Guarda en orden (la última escritura gana) y sin tumbar la llamada si el almacén falla. */
  function guardar() {
    if (!almacen) return;
    const copia = { ...sesion };
    guardando = guardando
      .then(() => almacen.guardar(copia))
      .catch((e) => log(`no se pudo guardar la sesión: ${/** @type {Error} */ (e).message}`));
  }

  /** @template T @param {() => Promise<T>} hacer @returns {Promise<T>} */
  async function conReintentos(hacer) {
    for (let intento = 0; ; intento += 1) {
      try {
        return await hacer();
      } catch (error) {
        if (esRechazoDeAcceso(error) || intento >= esperasMs.length) throw error;
        stats.reintentosRed += 1;
        log(`red: ${/** @type {Error} */ (error).message}; reintento en ${esperasMs[intento] / 1000} s`);
        await esperar(esperasMs[intento]);
      }
    }
  }

  /** Hasta cuándo no se pide nada, y por qué. @type {{ hasta: number, estado: number, verificacion: boolean }} */
  let freno = { hasta: Number.NEGATIVE_INFINITY, estado: 0, verificacion: false };

  /** @param {number} estado @param {Response} [res] @param {boolean} [verificacion] */
  function frenar(estado, res, verificacion = false) {
    const pedido = Number(res?.headers.get('retry-after')) * 1_000 || 0;
    freno = { hasta: reloj() + Math.min(FRENO_RECHAZO_MAX_MS, Math.max(FRENO_RECHAZO_MS, pedido)), estado, verificacion };
    log(`la FAB nos rechaza (${verificacion ? 'pide verificar la app' : `HTTP ${estado}`}): no se pide nada en ${Math.round((freno.hasta - reloj()) / 1000)} s`);
  }
  const frenado = () => reloj() < freno.hasta;
  const errorDeFreno = () => Object.assign(new Error(`La FAB nos ha rechazado hace un momento (HTTP ${freno.estado}): no se pide`), { estado: freno.estado, ...(freno.verificacion && { verificacion: true }) });

  /** Guarda la key que trae cada respuesta. @param {any} payload */
  function anotarKey(payload) {
    const key = typeof payload?.key === 'string' ? payload.key.trim() : '';
    if (!key || key === sesion.key) return;
    sesion.key = key;
    altaCaida = false;
    if (sesion.id_dispositivo) guardar();
  }

  /**
   * Un 401, un 403 o un 429 lanza, traiga JSON o no; con `lanzarEnHttp: false` se devuelve, salvo en el acceso y el alta (`deSesion`).
   * @param {string} url @param {Record<string, unknown>} params @param {{ deSesion?: boolean }} [o]
   * @returns {Promise<{ payload: any, estado: number }>}
   */
  function post(url, params, { deSesion = false } = {}) {
    const remota = new URL(url);
    /** @type {Record<string, string>} */
    const cuerpo = Object.fromEntries(remota.searchParams.entries());
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== null) cuerpo[k] = String(v);
    // Reintento ante fallos de RED o 5xx; nunca ante `resultado:error`, que es otra cosa.
    return conReintentos(async () => {
      if (frenado()) {
        if (lanzarEnHttp || deSesion || freno.verificacion) throw errorDeFreno();
        return { payload: null, estado: freno.estado };
      }
      const { res, bytes } = await descargaPaciente(fetchImpl, remota, { method: 'POST', headers: deCabeceras(), body: new URLSearchParams(cuerpo).toString() }, t);
      let payload = null;
      try {
        payload = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        payload = null;
      }
      if (pideVerificacion(payload)) {
        anotarKey(payload);
        frenar(403, res, true);
      } else if (esEstadoDeRechazo(res.status)) frenar(res.status, res);
      pararSiPideVerificacion(payload);
      const lanza = esEstadoDeRechazo(res.status) ? lanzarEnHttp || deSesion : lanzarEnHttp && ((!res.ok && !payload) || res.status >= 500);
      if (lanza) throw Object.assign(new Error(`HTTP ${res.status}`), { estado: res.status });
      stats.llamadas += 1;
      anotarKey(payload);
      return { payload, estado: res.status };
    });
  }

  async function registrar() {
    const uid = uidNuevo();
    // La key vieja se conserva hasta tener la nueva: si el alta cae, la sesión sigue como estaba.
    const { payload } = await post(`${HOST_DISPOSITIVO}?accion=registrar`, { uid, plataforma: 'android', tipo_dispositivo: 'mobile', token_push: '', version: VERSION_APP }, { deSesion: true });
    const id = String(payload?.idDispositivo ?? payload?.id_dispositivo ?? '').trim();
    if (!id || !String(payload?.key ?? '').trim()) throw Object.assign(new Error(`La FAB no ha dado de alta el dispositivo (${payload?.error || 'sin respuesta'})`), { negada: true });
    sesion.uid = uid;
    sesion.id_dispositivo = id;
    ultimaRenovacion = reloj();
    altaCaida = false;
    accesoFallo = false;
    motivoAcceso = {};
    stats.registros += 1;
    alRegistrar({ uid, id_dispositivo: id });
    guardar();
    log('identidad nueva registrada en la FAB');
  }

  /**
   * `acceso` con la identidad guardada. Tres desenlaces, y solo uno autoriza un alta nueva:
   *  - 'ok': la FAB da una key;
   *  - 'rechazado': contesta 2xx con `resultado:error` (ya no reconoce el dispositivo);
   *  - 'fallo': red, timeout, 5xx, 429, 4xx o sin JSON. NO es una identidad muerta: un alta nueva dejaría sin valor
   *    todos los ids cifrados guardados con la anterior («Id no valido»).
   * @returns {Promise<'ok' | 'rechazado' | 'fallo'>}
   */
  async function acceso() {
    // `acceso` devuelve id_dispositivo VACÍO: nunca sobrescribir el guardado con él.
    let respuesta;
    motivoAcceso = {};
    try {
      respuesta = await post(`${HOST_DISPOSITIVO}?accion=acceso`, {
        uid: sesion.uid,
        plataforma: 'android',
        tipo_dispositivo: 'mobile',
        token_push: '',
        version: VERSION_APP,
        id_dispositivo: sesion.id_dispositivo,
        key: sesion.key,
      }, { deSesion: true });
    } catch (error) {
      anotarMotivo(error);
      // También aquí corre el freno de 30 s: si no, cada clic repetiría un acceso que cuelga o falla.
      ultimaRenovacion = reloj();
      accesoFallo = true;
      accesoLanzo = !esRechazoDeAcceso(error); // un rechazo lleva el freno largo
      return 'fallo';
    }
    ultimaRenovacion = reloj();
    accesoLanzo = false;
    stats.renovaciones += 1;
    const { payload, estado } = respuesta;
    accesoFallo = !payload || estado < 200 || estado >= 300;
    if (accesoFallo) return 'fallo';
    if (rechazado(payload)) return 'rechazado';
    // Un 2xx con JSON pero sin key ni resultado:error: la FAB no da sesión a ese dispositivo = rechazado.
    return typeof payload.key === 'string' && payload.key.trim() ? 'ok' : 'rechazado';
  }

  /**
   * Abre sesión: con identidad guardada, `acceso`; si la FAB la rechaza (o no hay), alta nueva. UNA aunque
   * la pidan varias llamadas a la vez (dos altas serían dos dispositivos).
   * @returns {Promise<void>}
   */
  function iniciar() {
    arrancando ??= (async () => {
      await cargar();
      if (sesion.id_dispositivo) {
        // El freno vale también aquí: tras un acceso caído, o un alta caída, los clics siguientes no repiten nada.
        if (accesoFallo && reloj() - ultimaRenovacion < frenoMs()) throw falloPasajero();
        const r = await acceso();
        if (r === 'ok') return;
        if (r === 'fallo') throw Object.assign(new Error('No se pudo abrir sesión con la identidad guardada (fallo pasajero de la FAB o de la red)'), { pasajero: true, ...motivoAcceso });
        log('la FAB rechaza la identidad guardada; se registra una nueva');
        try {
          await registrar();
        } catch (error) {
          marcarAltaCaida(error);
          throw Object.assign(error, { pasajero: true });
        }
        return;
      }
      // Sin identidad, un alta rechazada también frena: si no, cada llamada pediría otra.
      if (esRechazoDeAcceso(motivoAcceso) && reloj() - ultimaRenovacion < frenoMs()) throw falloPasajero();
      try {
        await registrar();
      } catch (error) {
        if (esRechazoDeAcceso(error)) marcarAltaCaida(error);
        throw error;
      }
    })().finally(() => {
      arrancando = null;
    });
    return arrancando;
  }

  /**
   * Renueva la key (`acceso`); si la FAB ya no reconoce el dispositivo, alta nueva. UNA para todas las
   * llamadas rechazadas a la vez.
   * @returns {Promise<'acceso' | 'registro' | false>}
   */
  function renovar() {
    renovando ??= (async () => {
      const r = await acceso();
      if (r === 'rechazado' && sesion.id_dispositivo) {
        log('el acceso fue rechazado; se registra un dispositivo nuevo');
        try {
          await registrar();
        } catch (error) {
          // El alta cayó (red): los que esperaban esta renovación no deben leerlo como error de datos.
          marcarAltaCaida(error);
          throw Object.assign(error, { pasajero: true });
        }
        return /** @type {const} */ ('registro');
      }
      // Un fallo pasajero (red, 5xx, 429) NO es una identidad muerta: no se da de alta nada.
      return r === 'ok' ? /** @type {const} */ ('acceso') : false;
    })().finally(() => {
      renovando = null;
    });
    return renovando;
  }

  /** @param {any} error */
  function anotarMotivo(error) {
    if (esRechazoDeAcceso(error)) motivoAcceso = { estado: error.estado, ...(error.verificacion && { verificacion: true }) };
  }

  /** El alta cayó: todo lo que espera lo lee como fallo pasajero. @param {any} error */
  function marcarAltaCaida(error) {
    anotarMotivo(error);
    accesoFallo = true;
    altaCaida = true;
    // Freno corto solo si el alta LANZÓ (red); si la FAB contestó negándola o nos rechaza, el largo.
    accesoLanzo = !error.negada && !esRechazoDeAcceso(error);
    ultimaRenovacion = reloj();
  }

  const sesiones = () => stats.renovaciones + stats.registros;

  /** Rechazo con la sesión sin renovar por un fallo pasajero: se lanza (el llamador cae a su copia), no es un error de datos. */
  function falloPasajero() {
    return Object.assign(new Error('La FAB rechazó la key y no se pudo renovar (fallo pasajero)'), { pasajero: true, ...motivoAcceso });
  }

  /** @param {string} url @param {Record<string, unknown>} params @returns {Promise<{ payload: any, estado: number }>} */
  async function llamarAhora(url, params) {
    await cargar();
    if (!sesion.key) await iniciar();
    // Alta caída y freno vigente: la key es rancia, ni se intenta (cada clic mandaría un dato que se sabe rechazado).
    if (altaCaida && reloj() - ultimaRenovacion < frenoMs()) throw falloPasajero();
    const intento = async () => {
      const keyUsada = sesion.key;
      const { payload, estado } = await post(url, { ...params, id_dispositivo: sesion.id_dispositivo, key: keyUsada });
      return { payload, estado, keyUsada };
    };
    const antes = sesiones();
    const primero = await intento();
    // Un HTTP 5xx, o un 4xx sin JSON, devueltos sin lanzar (`lanzarEnHttp: false`) son un fallo de la FAB, no una key rancia.
    const sinJson = !primero.payload;
    if (!rechazado(primero.payload) || primero.estado >= 500 || esEstadoDeRechazo(primero.estado) || (sinJson && (primero.estado < 200 || primero.estado >= 300))) return primero;
    stats.rechazos += 1;
    if (renovando) await renovando.catch(() => false);
    if (!sesion.key) throw falloPasajero();
    // Otra llamada renovó la sesión mientras esta iba con la key de antes: se repite con la nueva.
    if (sesiones() !== antes) {
      if (!sesion.key || sesion.key === primero.keyUsada) {
        if (accesoFallo) throw falloPasajero();
        return primero;
      }
      stats.reintentos += 1;
      return intento();
    }
    if (reloj() - ultimaRenovacion < frenoMs()) {
      if (accesoFallo) throw falloPasajero();
      return primero;
    }
    const r = await renovar();
    if (r === 'registro') {
      stats.reintentos += 1;
      return intento();
    }
    if (r === false && accesoFallo) throw falloPasajero();
    if (!sesion.key || sesion.key === primero.keyUsada) return primero;
    stats.reintentos += 1;
    return intento();
  }

  /**
   * Llamada autenticada: en serie (o de `concurrencia` en `concurrencia`), por orden de llegada y con pausa.
   * Devuelve el payload y el estado HTTP de la respuesta que se da por buena.
   * @param {string} url @param {Record<string, unknown>} [params] @returns {Promise<{ payload: any, estado: number }>}
   */
  function llamarDetalle(url, params = {}) {
    return limitarLlamadas(async () => {
      const r = await llamarAhora(url, params);
      await esperar(pausaMs);
      return { payload: r.payload, estado: r.estado };
    });
  }

  /**
   * Como `llamarDetalle`, solo con el payload (o null).
   * @param {string} url @param {Record<string, unknown>} [params] @returns {Promise<any>}
   */
  async function llamar(url, params = {}) {
    return (await llamarDetalle(url, params)).payload;
  }

  /**
   * Descarga binaria (imágenes, actas): GET con reintentos, tiempos y concurrencia limitada. Sin sesión por
   * defecto; con `conSesion` (el acta) se abre sesión si falta y se añaden `id_dispositivo` y `key` a la URL.
   * `cabeceras` sustituye a las de la app (las imágenes piden otro `Accept`).
   * @param {string | URL} url
   * @param {{ cabeceras?: Record<string, string>, conSesion?: boolean }} [o]
   * @returns {Promise<{ ok: boolean, estado: number, tipo: string, datos: Uint8Array }>}
   */
  function descargar(url, { cabeceras: propias, conSesion = false } = {}) {
    return limitarImagenes(async () => {
      let destino = url;
      let usada = '';
      let antes = 0;
      if (conSesion) {
        await cargar();
        if (!sesion.key) await iniciar();
        destino = new URL(url);
        destino.searchParams.set('id_dispositivo', sesion.id_dispositivo);
        destino.searchParams.set('key', sesion.key);
        usada = sesion.key;
        antes = sesiones();
      }
      const bajar = (/** @type {string | URL} */ u) => conReintentos(async () => {
        if (frenado()) throw errorDeFreno();
        const { res, bytes } = await descargaPaciente(fetchImpl, u, { headers: propias && Object.keys(propias).length ? propias : deCabeceras() }, t);
        if (res.status >= 500) throw Object.assign(new Error(`HTTP ${res.status}`), { estado: res.status });
        const tipo = res.headers.get('content-type') ?? '';
        if (res.status === 429) frenar(429, res);
        if (/json|text/i.test(tipo)) pararSiPideVerificacion(jsonDe(bytes));
        return { ok: res.ok, estado: res.status, tipo, datos: bytes };
      });
      const primera = await bajar(destino);
      // Con una key rancia, la FAB contesta un error (no el binario): se renueva UNA vez y se repite con la nueva.
      // Solo un JSON con resultado:error es la key rancia; un 404 o un 429 no renuevan.
      const sinBinario = /json|text/i.test(primera.tipo) && rechazadoEnJson(jsonDe(primera.datos));
      if (!conSesion || !sinBinario || esEstadoDeRechazo(primera.estado)) return primera;
      if (renovando) await renovando.catch(() => false);
      // Otra llamada renovó la sesión mientras esta bajaba con la key de antes: se repite con la nueva, sin otro acceso.
      const renovada = sesiones() !== antes && !!sesion.key && sesion.key !== usada;
      if (!renovada) {
        if (reloj() - ultimaRenovacion < frenoMs()) {
          if (accesoFallo) throw falloPasajero();
          return primera;
        }
        await renovar();
      }
      if (!sesion.key || sesion.key === usada) {
        if (accesoFallo) throw falloPasajero();
        return primera;
      }
      const nueva = new URL(destino);
      nueva.searchParams.set('id_dispositivo', sesion.id_dispositivo);
      nueva.searchParams.set('key', sesion.key);
      return bajar(nueva);
    });
  }

  return {
    iniciar,
    llamar,
    llamarDetalle,
    descargar,
    stats,
    /** Espera a que lo pendiente de guardar esté escrito (al cerrar un proceso, y en los tests). */
    guardada: () => guardando,
    /** Cambia con cada alta de dispositivo: los tokens Id* de la generación anterior ya no valen. */
    get generacion() {
      return stats.registros;
    },
    get identidad() {
      return { uid: sesion.uid, id_dispositivo: sesion.id_dispositivo };
    },
    /** Identidad y última key (para quien la refleja, p. ej. el almacén de DatosFAB; nunca se imprime). */
    get sesion() {
      return { ...sesion };
    },
  };
}
