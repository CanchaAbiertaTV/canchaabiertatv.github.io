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

// Los dos hosts de la FAB: el de la app (alta del dispositivo, imágenes, asistente de favoritos) y el
// de la web (API /v2 y descarga de actas).
export const HOST_APP = 'https://appaficionfab.gesdeportiva.es';
export const HOST_WEB = 'https://appaficion.andaluzabaloncesto.org';
export const HOST_DISPOSITIVO = `${HOST_APP}/dispositivo.ashx`;
export const HOST_V2 = `${HOST_WEB}/v2`;
export const HOST_IMAGENES = `${HOST_APP}/imagenes.ashx`;

export const VERSION_APP = '50014';
const RENOVAR_MIN_MS = 30_000;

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

/**
 * `resultado:"error"` o sin respuesta: puede ser key rancia o un error de datos.
 * @param {any} payload
 */
export function rechazado(payload) {
  return !payload || String(payload.resultado ?? '').trim().toLowerCase() === 'error';
}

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
  const stats = { llamadas: 0, reintentos: 0, rechazos: 0, renovaciones: 0, reintentosRed: 0, registros: 0 };
  const limitarImagenes = limitador(Math.max(1, concurrenciaImagenes));
  let cargada = !almacen;
  /** @type {Promise<void>} */
  let guardando = Promise.resolve();

  /** Lee la sesión guardada una vez, antes de la primera llamada (si no vino una identidad explícita). */
  async function cargar() {
    if (cargada || !almacen) return;
    cargada = true;
    const s = await almacen.leer().catch(() => null);
    if (s && !sesion.id_dispositivo) Object.assign(sesion, s);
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
        if (intento >= esperasMs.length) throw error;
        stats.reintentosRed += 1;
        log(`red: ${/** @type {Error} */ (error).message}; reintento en ${esperasMs[intento] / 1000} s`);
        await esperar(esperasMs[intento]);
      }
    }
  }

  /** @param {string} url @param {Record<string, unknown>} params @returns {Promise<any>} */
  function post(url, params) {
    const remota = new URL(url);
    /** @type {Record<string, string>} */
    const cuerpo = Object.fromEntries(remota.searchParams.entries());
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== null) cuerpo[k] = String(v);
    // Reintento ante fallos de RED o 5xx; nunca ante `resultado:error`, que es otra cosa.
    return conReintentos(async () => {
      const { res, bytes } = await descargaPaciente(fetchImpl, remota, { method: 'POST', headers: deCabeceras(), body: new URLSearchParams(cuerpo).toString() }, t);
      let payload = null;
      try {
        payload = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        payload = null;
      }
      if ((!res.ok && !payload) || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      stats.llamadas += 1;
      if (payload && typeof payload.key === 'string' && payload.key.trim() && payload.key.trim() !== sesion.key) {
        sesion.key = payload.key.trim();
        if (sesion.id_dispositivo) guardar();
      }
      return payload;
    });
  }

  async function registrar() {
    const uid = uidNuevo();
    sesion.key = '';
    const payload = await post(`${HOST_DISPOSITIVO}?accion=registrar`, { uid, plataforma: 'android', tipo_dispositivo: 'mobile', token_push: '', version: VERSION_APP });
    const id = String(payload?.idDispositivo ?? payload?.id_dispositivo ?? '').trim();
    if (!id || !sesion.key) throw new Error(`La FAB no ha dado de alta el dispositivo (${payload?.error || 'sin respuesta'})`);
    sesion.uid = uid;
    sesion.id_dispositivo = id;
    ultimaRenovacion = reloj();
    stats.registros += 1;
    alRegistrar({ uid, id_dispositivo: id });
    guardar();
    log('identidad nueva registrada en la FAB');
  }

  async function acceso() {
    // `acceso` devuelve id_dispositivo VACÍO: nunca sobrescribir el guardado con él.
    const payload = await post(`${HOST_DISPOSITIVO}?accion=acceso`, {
      uid: sesion.uid,
      plataforma: 'android',
      tipo_dispositivo: 'mobile',
      token_push: '',
      version: VERSION_APP,
      id_dispositivo: sesion.id_dispositivo,
      key: sesion.key,
    });
    ultimaRenovacion = reloj();
    stats.renovaciones += 1;
    return !rechazado(payload) && Boolean(sesion.key);
  }

  /**
   * Abre sesión: con identidad guardada, `acceso`; si la FAB la rechaza (o no hay), alta nueva. UNA aunque
   * la pidan varias llamadas a la vez (dos altas serían dos dispositivos).
   * @returns {Promise<void>}
   */
  function iniciar() {
    arrancando ??= (async () => {
      await cargar();
      if (sesion.id_dispositivo && (await acceso())) return;
      if (sesion.id_dispositivo) log('la FAB rechaza la identidad guardada; se registra una nueva');
      await registrar();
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
      const ok = await acceso().catch(() => false);
      if (!ok && sesion.id_dispositivo) {
        log('el acceso fue rechazado; se registra un dispositivo nuevo');
        await registrar();
        return /** @type {const} */ ('registro');
      }
      return ok ? /** @type {const} */ ('acceso') : false;
    })().finally(() => {
      renovando = null;
    });
    return renovando;
  }

  const sesiones = () => stats.renovaciones + stats.registros;

  /** @param {string} url @param {Record<string, unknown>} params */
  async function llamarAhora(url, params) {
    await cargar();
    if (!sesion.key) await iniciar();
    const intento = async () => {
      const keyUsada = sesion.key;
      const payload = await post(url, { ...params, id_dispositivo: sesion.id_dispositivo, key: keyUsada });
      return { payload, keyUsada };
    };
    const antes = sesiones();
    const primero = await intento();
    if (!rechazado(primero.payload)) return primero.payload;
    stats.rechazos += 1;
    if (renovando) await renovando.catch(() => false);
    // Otra llamada renovó la sesión mientras esta iba con la key de antes: se repite con la nueva.
    if (sesiones() !== antes) {
      if (!sesion.key || sesion.key === primero.keyUsada) return primero.payload;
      stats.reintentos += 1;
      return (await intento()).payload;
    }
    if (reloj() - ultimaRenovacion < RENOVAR_MIN_MS) return primero.payload;
    const r = await renovar();
    if (r === 'registro') {
      stats.reintentos += 1;
      return (await intento()).payload;
    }
    if (!sesion.key || sesion.key === primero.keyUsada) return primero.payload;
    stats.reintentos += 1;
    return (await intento()).payload;
  }

  /**
   * Llamada autenticada: en serie (o de `concurrencia` en `concurrencia`), por orden de llegada y con pausa.
   * Devuelve el payload (o null).
   * @param {string} url @param {Record<string, unknown>} [params] @returns {Promise<any>}
   */
  function llamar(url, params = {}) {
    return limitarLlamadas(async () => {
      const payload = await llamarAhora(url, params);
      await esperar(pausaMs);
      return payload;
    });
  }

  /**
   * Descarga binaria (imágenes): GET sin sesión, con reintentos, tiempos y concurrencia limitada.
   * @param {string | URL} url
   */
  function descargar(url) {
    return limitarImagenes(() =>
      conReintentos(async () => {
        const { res, bytes } = await descargaPaciente(fetchImpl, url, { headers: deCabeceras() }, t);
        if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
        return { ok: res.ok, tipo: res.headers.get('content-type') ?? '', datos: bytes };
      }),
    );
  }

  return {
    iniciar,
    llamar,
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
  };
}
