import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Search } from 'lucide-react';
import { buscarHitos, normalizar } from '../lib/busquedaHibrida';

// En producción la web y la API comparten origen; en desarrollo, el backend local.
const API_URL = import.meta.env.DEV ? 'http://localhost:3000' : '';

// Sugerencias instantáneas del catálogo local, sin red. Así el desplegable se
// abre en cuanto hay 2 letras, aunque Photon tarde varios segundos.
function sugerenciasLocales(texto) {
  return buscarHitos(texto, 5)
    .filter((hito) => Array.isArray(hito.coordenadas) && hito.coordenadas.length === 2)
    .map((hito) => ({
      nombre: (hito.alias && hito.alias[0]) || hito.nombre_oficial,
      tipo: hito.categoria || undefined,
      display_name: [hito.nombre_oficial, hito.barrio, 'Sevilla']
        .filter(Boolean)
        .join(', '),
      lat: hito.coordenadas[0],
      lon: hito.coordenadas[1],
    }));
}

// "calle si" no debe devolver Sierpes, El Salvador o la Macarena solo porque
// contienen "si": el catálogo local solo se usa cuando queda una palabra útil
// de 3+ letras. Para calles está el índice local del backend.
const PALABRAS_NO_UTILES = new Set([
  'calle', 'plaza', 'avenida', 'paseo', 'barrio', 'parque',
  'de', 'del', 'la', 'el', 'los', 'las',
]);

function consultaLocalUtil(texto) {
  return normalizar(texto)
    .split(' ')
    .filter(Boolean)
    .some((palabra) => !PALABRAS_NO_UTILES.has(palabra) && palabra.length >= 3);
}

// Caché de resultados de geocodificación en el navegador. Photon puede tardar
// varios segundos; repetir la misma calle (o escribirla en el otro extremo)
// debe ser instantáneo.
const CACHE_GEOCODE = 'cronista:geocode:v2:';
const CACHE_GEOCODE_MS = 24 * 60 * 60 * 1000;

function leerCacheLocal(texto) {
  try {
    const crudo = localStorage.getItem(CACHE_GEOCODE + normalizar(texto));
    if (!crudo) return [];
    const guardado = JSON.parse(crudo);
    if (!Array.isArray(guardado.lista) || Date.now() - guardado.t > CACHE_GEOCODE_MS) {
      return [];
    }
    return guardado.lista;
  } catch {
    return [];
  }
}

function guardarCacheLocal(texto, lista) {
  try {
    localStorage.setItem(
      CACHE_GEOCODE + normalizar(texto),
      JSON.stringify({ t: Date.now(), lista: lista.slice(0, 20) })
    );
  } catch {
    // Sin almacenamiento (modo privado) se sigue funcionando.
  }
}

// Campo de texto con sugerencias de Photon/Nominatim (a través de nuestro backend,
// que sí puede mandar el User-Agent que exige su política de uso).
// El desplegable va en un portal con posición fija: dentro del modal de ruta,
// un `absolute` quedaba recortado por el overflow y solo se veían 2 opciones.
export default function AutocompleteInput({ id, label, placeholder, valor, onTexto, onSelect }) {
  const [sugerencias, setSugerencias] = useState([]);
  const [abierto, setAbierto] = useState(false);
  const [cargando, setCargando] = useState(false);
  const [enfocado, setEnfocado] = useState(false);
  const [caja, setCaja] = useState(null);
  // Texto que llegó de elegir una sugerencia. Sin esto, al fijar el nombre el
  // efecto lo tomaba por una búsqueda nueva y reabría el desplegable.
  const [elegido, setElegido] = useState(null);
  const contenedor = useRef(null);
  const panel = useRef(null);
  const entrada = useRef(null);

  useEffect(() => {
    const texto = valor.trim();

    // 2 caracteres, no 3: con 3 el desplegable no aparecía hasta terminar la
    // palabra y parecía que el autocompletado no funcionaba.
    // Sin foco no se consulta: al restaurar una ruta guardada el campo ya trae
    // texto y el desplegable se abría tapando el resultado.
    if (!enfocado || texto.length < 2 || texto === elegido) {
      setSugerencias([]);
      setAbierto(false);
      setCargando(false);
      return undefined;
    }

    // Catálogo local + caché del navegador al instante: el desplegable se abre
    // ya con opciones conocidas y el aviso de que se está consultando Photon.
    const locales = consultaLocalUtil(texto) ? sugerenciasLocales(texto) : [];
    const cacheados = leerCacheLocal(texto);
    const iniciales = [];
    const vistos = new Set();

    for (const lugar of [...locales, ...cacheados]) {
      const clave = normalizar(lugar.nombre);
      if (!clave || vistos.has(clave)) continue;
      vistos.add(clave);
      iniciales.push(lugar);
    }

    setSugerencias(iniciales.slice(0, 20));
    setAbierto(true);
    // Si ya hay catálogo local o caché, no se enseña "Buscando…": las opciones
    // están disponibles y Photon se completa en segundo plano.
    setCargando(iniciales.length === 0);

    const control = new AbortController();
    const temporizador = setTimeout(async () => {
      try {
        const respuesta = await fetch(
          `${API_URL}/api/geocode?q=${encodeURIComponent(texto)}`,
          { signal: control.signal }
        );
        const datos = await respuesta.json();
        if (control.signal.aborted) return;

        const remotos = (Array.isArray(datos) ? datos : []).filter((lugar) => {
          const clave = normalizar(lugar.nombre);
          if (!clave || vistos.has(clave)) return false;
          vistos.add(clave);
          return true;
        });

        const combinados = [...iniciales, ...remotos].slice(0, 20);
        setSugerencias(combinados);
        setAbierto(true);
        guardarCacheLocal(texto, combinados);
      } catch (error) {
        // Si Photon falla, se mantienen las sugerencias locales y la caché.
        if (error.name !== 'AbortError') setSugerencias(iniciales);
      } finally {
        if (!control.signal.aborted) setCargando(false);
      }
    }, 250);

    return () => {
      clearTimeout(temporizador);
      control.abort();
    };
  }, [valor, enfocado, elegido]);

  // Calcula la posición fija del panel y la recalcula al hacer scroll o resize.
  useEffect(() => {
    if (!abierto || !(cargando || sugerencias.length > 0)) return undefined;

    const colocar = () => {
      const input = entrada.current;
      if (!input) return;

      const rect = input.getBoundingClientRect();
      const espacioAbajo = window.innerHeight - rect.bottom;
      const abrirArriba = espacioAbajo < 240 && rect.top > espacioAbajo;
      const maxHeight = Math.max(
        200,
        Math.min(480, (abrirArriba ? rect.top : espacioAbajo) - 16)
      );
      const top = abrirArriba ? Math.max(8, rect.top - maxHeight - 6) : rect.bottom + 6;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - rect.width - 8));

      setCaja({ left, top, width: rect.width, maxHeight });
    };

    colocar();
    window.addEventListener('resize', colocar);
    window.addEventListener('scroll', colocar, true);
    return () => {
      window.removeEventListener('resize', colocar);
      window.removeEventListener('scroll', colocar, true);
    };
  }, [abierto, cargando, sugerencias.length]);

  // Cerrar el desplegable al pulsar fuera (el panel ya no es hijo del contenedor).
  useEffect(() => {
    const alPulsarFuera = (evento) => {
      const dentro =
        contenedor.current?.contains(evento.target) || panel.current?.contains(evento.target);
      if (!dentro) setAbierto(false);
    };
    document.addEventListener('mousedown', alPulsarFuera);
    return () => document.removeEventListener('mousedown', alPulsarFuera);
  }, []);

  return (
    <div className="relative" ref={contenedor}>
      <label
        htmlFor={id}
        className="mb-1 block text-[9px] font-semibold uppercase tracking-[0.16em] text-carbon/60"
      >
        {label}
      </label>

      <div className="relative">
        <Search
          size={15}
          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-carbon/40"
          aria-hidden="true"
        />

        <input
          id={id}
          ref={entrada}
          type="text"
          value={valor}
          onChange={(evento) => {
            // Cualquier edición invalida la sugerencia fijada: así el texto y
            // las coordenadas no pueden quedar desincronizados.
            setElegido(null);
            onTexto(evento.target.value);
          }}
          onFocus={() => setEnfocado(true)}
          onBlur={() => setTimeout(() => setEnfocado(false), 250)}
          placeholder={placeholder}
          autoComplete="off"
          className="w-full rounded-xl border border-gray-300 bg-white py-3 pl-9 pr-3 text-sm shadow-sm focus:border-transparent focus:outline-none focus:ring-2 focus:ring-azulejo"
        />
      </div>

      {enfocado &&
        abierto &&
        caja &&
        (cargando || sugerencias.length > 0) &&
        createPortal(
          <ul
            ref={panel}
            style={{
              position: 'fixed',
              left: caja.left,
              top: caja.top,
              width: caja.width,
              maxHeight: caja.maxHeight,
              zIndex: 80,
            }}
            className="overflow-auto rounded-xl border border-carbon/10 bg-white shadow-2xl"
          >
            {cargando && (
              <li className="px-3 py-2 text-sm text-carbon/70">Buscando en Sevilla…</li>
            )}
            {sugerencias.map((sugerencia, indice) => (
              <li key={`${sugerencia.nombre}-${indice}`}>
                <button
                  type="button"
                  // Sin esto, pulsar la sugerencia quita el foco al input; el
                  // cierre por blur puede desmontar la lista antes del clic y la
                  // selección se pierde. En táctil el tap sintetiza mousedown.
                  onMouseDown={(evento) => evento.preventDefault()}
                  onClick={() => {
                    setElegido(sugerencia.nombre);
                    setSugerencias([]);
                    setAbierto(false);
                    onSelect(sugerencia);
                  }}
                  className="w-full px-3 py-1.5 text-left hover:bg-albero"
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="block min-w-0 truncate text-[13px] font-medium text-carbon">
                      {sugerencia.nombre}
                    </span>
                    {sugerencia.tipo && (
                      <span className="shrink-0 rounded-full bg-albero px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] text-carbon/60">
                        {sugerencia.tipo}
                      </span>
                    )}
                  </span>
                  <span className="block truncate text-[11px] text-carbon/60">
                    {sugerencia.display_name}
                  </span>
                </button>
              </li>
            ))}
          </ul>,
          document.body
        )}
    </div>
  );
}
