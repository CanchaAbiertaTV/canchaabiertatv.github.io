// Registro del WIDGET (12-12): qué le pasó al marcador durante un directo, para poder explicar un
// corte (¿se quedó el móvil sin internet?, ¿PRISM congeló la página?, ¿se recargó?).
//
// Se guarda en el propio navegador (localStorage de la web, el de PRISM cuando va en PRISM): es la
// «caja negra» que da contexto a cada fallo. Dentro de la app Android, cada línea sale además por
// console.info('[registro] …') y la app la guarda en su propio registro. No hay página pública ni
// botón de compartir (Luismi, 12-12).
//
// AVISOS: lo grave (el acta deja de llegar, red perdida, página congelada, error JS, recarga) se
// ENVÍA SOLO a la hoja «Log-CanchaAbiertaTV» del Drive de Cancha Abierta (Apps Script, ver
// scripts/apps-script-fallos.gs) con las últimas líneas del registro como contexto. Sin red se
// guarda en cola y sale al volver. Solo si directo.mjs llama a activarAvisos (nunca en los tests
// ni en localhost).
//
// Líneas de texto legible: «13:37:51 Sondeo FALLA 20,3 s: …». Lo normal NO se apunta línea a línea
// (12 sondeos por minuto): un resumen por minuto y, aparte, cada fallo, cada sondeo lento, cada
// congelación de la página y cada cambio de red o de visibilidad.

const CLAVE = 'cancha-abierta-registro';
const MAX_LINEAS = 6000;          // ~10 h de directo con resumen por minuto; lo más viejo se va
const LENTO_MS = 8000;

let lineas = null;
let pendiente = false;
const sesion = Math.random().toString(36).slice(2, 7);

// ── Avisos a la hoja ──
const URL_AVISOS = 'https://script.google.com/macros/s/AKfycbwME16uxKmBDjYZnhvd_g4i7eo6FJf5BI7prr-vhRGkAK9rXzzthjQNRZBHLPfH0xve/exec';
const CLAVE_AVISOS = 'ZVTWL2wfkZ_SG0QX';
const COLA = 'cancha-abierta-avisos';
const AVISO_CADA_MS = 120_000;    // el mismo tipo, como mucho uno cada 2 min
const AVISOS_MAX = 40;            // por sesión: un fallo en bucle no llena la hoja
let avisos = null;                // { origen, partido } cuando están activos
let enviados = 0;
let enviando = false;
const ultimoAviso = new Map();

function leerCola() {
  try { const c = JSON.parse(localStorage.getItem(COLA) || '[]'); return Array.isArray(c) ? c : []; } catch { return []; }
}
function guardarCola(c) { try { localStorage.setItem(COLA, JSON.stringify(c.slice(-30))); } catch { /* lleno */ } }

async function enviarCola() {
  if (!avisos || enviando) return;
  enviando = true;
  try {
    while (leerCola().length) {
      // no-cors: Apps Script no da CORS; la respuesta no se lee, pero fetch solo falla sin red.
      await fetch(URL_AVISOS, { method: 'POST', mode: 'no-cors', body: JSON.stringify(leerCola()[0]) });
      const c = leerCola(); c.shift(); guardarCola(c);
    }
  } catch { /* sin red: se reintenta al volver o al minuto */ } finally { enviando = false; }
}

/** Activa el envío (solo el directo real). En localhost no, salvo ?avisos=1. */
export function activarAvisos({ partido = '' } = {}) {
  const local = /^(localhost|127\.|192\.168\.|10\.)/.test(location.hostname) && !/[?&]avisos=1/.test(location.search);
  if (local) return;
  avisos = { origen: /; wv\)/.test(navigator.userAgent) ? 'widget en APK' : 'widget (PRISM/web)', partido: String(partido) };
  addEventListener('online', () => setTimeout(enviarCola, 3000));
  setInterval(enviarCola, 60_000);
  enviarCola();
}

/** Apunta y, si los avisos están activos, envía a la hoja (con límite por tipo y por sesión). */
export function avisar(tipo, mensaje, nivel = 'W') {
  apuntar(`AVISO ${tipo}: ${mensaje}`, { ya: true });
  if (!avisos) return;
  const ahora = Date.now();
  if (ahora - (ultimoAviso.get(tipo) ?? 0) < AVISO_CADA_MS || enviados >= AVISOS_MAX) return;
  ultimoAviso.set(tipo, ahora);
  enviados += 1;
  guardarCola([...leerCola(), {
    clave: CLAVE_AVISOS, ...avisos, nivel, tipo, mensaje: String(mensaje).slice(0, 2000),
    hora: `${new Date().toISOString().slice(0, 10)} ${hora()}`,
    version: 'web', aparato: navigator.userAgent.slice(0, 80),
    contexto: cargar().slice(-40).join('\n'),
  }]);
  enviarCola();
}

function cargar() {
  if (lineas) return lineas;
  try { lineas = JSON.parse(localStorage.getItem(CLAVE) || '[]'); } catch { lineas = []; }
  if (!Array.isArray(lineas)) lineas = [];
  return lineas;
}

function guardar() {
  pendiente = false;
  try {
    if (lineas.length > MAX_LINEAS) lineas.splice(0, lineas.length - MAX_LINEAS);
    localStorage.setItem(CLAVE, JSON.stringify(lineas));
  } catch { /* lleno o sin permiso: se sigue sin guardar */ }
}

const hora = (d = new Date()) => d.toLocaleTimeString('es-ES', { hour12: false, timeZone: 'Europe/Madrid' });
const seg = (ms) => `${(ms / 1000).toFixed(1).replace('.', ',')} s`;

/** Apunta una línea. Las importantes se guardan ya; el resto, en tanda cada pocos segundos. */
export function apuntar(texto, { ya = false } = {}) {
  cargar();
  const linea = `${new Date().toISOString().slice(0, 10)} ${hora()} [${sesion}] ${texto}`;
  lineas.push(linea);
  try { console.info(`[registro] ${texto}`); } catch { /* sin consola */ }
  if (ya) guardar();
  else if (!pendiente) { pendiente = true; setTimeout(guardar, 5000); }
}

export function leer() { return cargar().slice(); }
export function borrar() { lineas = []; guardar(); }

// ── Sondeos: resumen por minuto + cada fallo o sondeo lento ──
const minuto = { n: 0, fallos: 0, suma: 0, peor: 0 };
let fallosSeguidos = 0;
let fallandoDesde = 0;
const FALLOS_AVISO = 3;           // ~15 s sin datos del acta: ya no es un tropiezo

export function sondeo(ms, error = null, extra = '') {
  minuto.n += 1;
  minuto.suma += ms;
  minuto.peor = Math.max(minuto.peor, ms);
  if (error) {
    minuto.fallos += 1;
    fallosSeguidos += 1;
    if (fallosSeguidos === 1) fallandoDesde = Date.now();
    apuntar(`Sondeo FALLA tras ${seg(ms)} (${fallosSeguidos} seguidos): ${String(error?.message ?? error).slice(0, 160)} · ${navigator.onLine ? 'el navegador dice que hay red' : 'el navegador dice SIN RED'}`, { ya: true });
    if (fallosSeguidos === FALLOS_AVISO) avisar('Sin datos del acta', `${FALLOS_AVISO} sondeos seguidos fallan: ${String(error?.message ?? error).slice(0, 160)} · ${navigator.onLine ? 'hay red' : 'SIN RED'}`);
    return;
  }
  if (fallosSeguidos >= FALLOS_AVISO) avisar('El acta vuelve', `tras ${fallosSeguidos} fallos y ${seg(Date.now() - fallandoDesde)} sin datos`);
  if (fallosSeguidos) apuntar(`Sondeo vuelve a ir tras ${fallosSeguidos} fallos`, { ya: true });
  fallosSeguidos = 0;
  if (ms > LENTO_MS) apuntar(`Sondeo LENTO: ${seg(ms)}${extra ? ` · ${extra}` : ''}`);
}

/** Cada minuto, una línea: cuántos sondeos, fallos, tiempos y cómo va el partido. */
export function resumenMinuto(estado = '') {
  if (!minuto.n && !estado) return;
  const medio = minuto.n ? minuto.suma / minuto.n : 0;
  apuntar(`Minuto: ${minuto.n} sondeos · ${minuto.fallos} fallos · medio ${seg(medio)} · peor ${seg(minuto.peor)}${estado ? ` · ${estado}` : ''}`);
  Object.assign(minuto, { n: 0, fallos: 0, suma: 0, peor: 0 });
}

// ── Lo que le pasa a la página: red, visibilidad, congelaciones, errores, recargas ──
export function vigilarPagina(descripcion) {
  const nav = performance.getEntriesByType?.('navigation')?.[0]?.type ?? '';
  apuntar(`Widget abierto${nav === 'reload' ? ' (RECARGADO)' : ''} · ${descripcion} · ${innerWidth}×${innerHeight} · ${navigator.userAgent.slice(0, 140)}`, { ya: true });
  if (nav === 'reload') avisar('Widget recargado', `${descripcion}: la página se ha vuelto a cargar`);
  addEventListener('online', () => apuntar('Red: VUELVE (el navegador dice que hay red)', { ya: true }));
  addEventListener('offline', () => avisar('Red perdida', 'el navegador dice que no hay red'));
  document.addEventListener('visibilitychange', () => apuntar(`Página ${document.visibilityState === 'hidden' ? 'OCULTA (PRISM/el sistema la ha dejado en segundo plano)' : 'visible otra vez'}`, { ya: true }));
  addEventListener('pagehide', () => apuntar('Página cerrada o descargada', { ya: true }));
  addEventListener('error', (e) => avisar('Error JS', `${e.message} (${String(e.filename).split('/').pop()}:${e.lineno})`, 'E'));
  addEventListener('unhandledrejection', (e) => avisar('Error JS', `promesa sin atender: ${String(e.reason?.message ?? e.reason).slice(0, 160)}`, 'E'));
  const con = navigator.connection;
  if (con) {
    const red = () => `${con.type ?? ''} ${con.effectiveType ?? ''} · baja ~${con.downlink ?? '?'} Mb/s · rtt ${con.rtt ?? '?'} ms`.trim();
    apuntar(`Red: ${red()}`);
    con.addEventListener?.('change', () => apuntar(`Red cambia: ${red()}`, { ya: true }));
  }
  // Congelaciones: un reloj cada segundo; si tarda mucho más, la página estuvo parada (PRISM o el
  // sistema la durmieron, o el móvil iba ahogado).
  let antes = Date.now();
  setInterval(() => {
    const ahora = Date.now();
    const parada = ahora - antes - 1000;
    if (parada > 10_000) avisar('Página congelada', `${seg(parada)} sin moverse (${document.visibilityState === 'visible' ? 'visible' : 'oculta'})`);
    else if (parada > 3000) apuntar(`Página CONGELADA ${seg(parada)}`, { ya: true });
    antes = ahora;
  }, 1000);
}
