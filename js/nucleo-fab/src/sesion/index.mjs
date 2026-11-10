// @ts-check
// ALMACÉN DE SESIÓN: dónde guarda cada entorno su identidad ante la FAB. Una por instalación o
// proceso, nunca compartida: dos procesos con la misma key se la invalidan el uno al otro (CG).
// Decidido (17-12-26): se guarda {uid, id_dispositivo, key} y se reutiliza al arrancar (como DF y
// SV); si la key guardada está rancia, el transporte la renueva. Lo que no se puede leer es null.
// Puro: los entornos se inyectan (localStorage, Preferences de Capacitor). El de fichero, en
// `adaptadores/sesion-fichero.mjs` (usa `node:`).

/**
 * @typedef {{ uid: string, id_dispositivo: string, key: string }} SesionGuardada
 * @typedef {{ leer: () => Promise<SesionGuardada | null>, guardar: (s: SesionGuardada) => Promise<void> }} AlmacenSesion
 */

/**
 * Valida lo leído: sin id_dispositivo no es una sesión.
 * @param {string | null | undefined} texto
 * @returns {SesionGuardada | null}
 */
export function sesionDeTexto(texto) {
  if (!texto) return null;
  try {
    const s = JSON.parse(texto);
    if (!s || typeof s !== 'object' || !String(s.id_dispositivo ?? '').trim()) return null;
    return { uid: String(s.uid ?? ''), id_dispositivo: String(s.id_dispositivo), key: String(s.key ?? '') };
  } catch {
    return null;
  }
}

/** @param {SesionGuardada} s */
export const textoDeSesion = (s) => JSON.stringify({ uid: s.uid, id_dispositivo: s.id_dispositivo, key: s.key });

/**
 * En memoria (tests, o un proceso que no debe dejar rastro).
 * @returns {AlmacenSesion}
 */
export function sesionEnMemoria() {
  /** @type {string | null} */
  let guardado = null;
  return {
    leer: async () => sesionDeTexto(guardado),
    guardar: async (s) => {
      guardado = textoDeSesion(s);
    },
  };
}

/**
 * Navegador: `localStorage` o cualquier almacén con getItem/setItem.
 * @param {{ getItem: (k: string) => string | null, setItem: (k: string, v: string) => void }} web
 * @param {string} [clave]
 * @returns {AlmacenSesion}
 */
export function sesionEnAlmacenWeb(web, clave = 'nucleo-fab-sesion') {
  return {
    leer: async () => sesionDeTexto(web.getItem(clave)),
    guardar: async (s) => web.setItem(clave, textoDeSesion(s)),
  };
}

/**
 * APK: el plugin Preferences de Capacitor (se inyecta; esta librería no depende de él).
 * @param {{ get: (o: { key: string }) => Promise<{ value: string | null }>, set: (o: { key: string, value: string }) => Promise<void> }} preferencias
 * @param {string} [clave]
 * @returns {AlmacenSesion}
 */
export function sesionEnPreferencias(preferencias, clave = 'nucleo-fab-sesion') {
  return {
    leer: async () => sesionDeTexto((await preferencias.get({ key: clave })).value),
    guardar: async (s) => preferencias.set({ key: clave, value: textoDeSesion(s) }),
  };
}
