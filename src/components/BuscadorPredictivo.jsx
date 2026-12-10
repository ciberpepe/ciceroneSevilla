import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Landmark, Loader2, MapPin } from 'lucide-react';
import { buscarHitos, distanciaMetros, estaEnCatalogo, normalizar } from '../lib/busquedaHibrida';

// En producción la web y la API comparten origen; en desarrollo, el backend local.
const API_URL = import.meta.env.DEV ? 'http://localhost:3000' : '';
const DEBOUNCE_MS = 130;
const MINIMO_LOCAL = 6;

// Igual que en el autocompletado de la ruta: con "calle si" no se debe buscar
// en el catálogo solo por "si" (devolvería Sierpes, El Salvador…). Si no queda
// una palabra útil de 3+ letras, se salta directo a la geocodificación.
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

// Buscador híbrido: catálogo local (Fuse.js) y, si hay pocos hitos,
// geocodificación acotada a Sevilla por el backend.
// La lista va en un portal con posición fija porque el hero tiene
// overflow-hidden y la recortaba.
export default function BuscadorPredictivo({ valor, onTexto, onElegir, onSubmit }) {
  const [hitos, setHitos] = useState([]);
  const [remotos, setRemotos] = useState([]);
  const [abierto, setAbierto] = useState(false);
  const [buscando, setBuscando] = useState(false);
  const [resaltado, setResaltado] = useState(-1);
  const [caja, setCaja] = useState(null);
  const contenedor = useRef(null);
  const panel = useRef(null);
  const entrada = useRef(null);
  const peticion = useRef(null);

  // Nivel 1 + decisión de bajar al nivel 2.
  useEffect(() => {
    if (!abierto) return undefined;

    const consulta = valor.trim();
    if (consulta.length < 2) {
      setHitos([]);
      setRemotos([]);
      setBuscando(false);
      return undefined;
    }

    const temporizador = setTimeout(async () => {
      const locales = consultaLocalUtil(consulta) ? buscarHitos(consulta) : [];
      setHitos(locales);
      setResaltado(-1);

      if (locales.length >= MINIMO_LOCAL || consulta.length < 3) {
        peticion.current?.abort();
        setRemotos([]);
        setBuscando(false);
        return;
      }

      // Nivel 2: pocas coincidencias locales -> geocodificación en Sevilla.
      peticion.current?.abort();
      const control = new AbortController();
      peticion.current = control;
      setBuscando(true);

      try {
        const respuesta = await fetch(
          `${API_URL}/api/geocode?q=${encodeURIComponent(consulta)}`,
          { signal: control.signal }
        );
        const datos = await respuesta.json();
        // Deduplicación: fuera lo que ya es un hito (por nombre o alias) y lo
        // que cae a menos de 100 m de un hito local ya visible.
        setRemotos(
          (Array.isArray(datos) ? datos : [])
            .filter((lugar) => !estaEnCatalogo(lugar.nombre))
            .filter(
              (lugar) =>
                !locales.some(
                  (hito) =>
                    distanciaMetros([lugar.lat, lugar.lon], hito.coordenadas) < 100
                )
            )
            .slice(0, 15)
        );
      } catch (error) {
        if (error.name !== 'AbortError') setRemotos([]);
      } finally {
        if (!control.signal.aborted) setBuscando(false);
      }
    }, DEBOUNCE_MS);

    return () => clearTimeout(temporizador);
  }, [valor, abierto]);

  // Cerrar al pulsar fuera (input o panel, que ya no es hijo del contenedor).
  useEffect(() => {
    const alPulsarFuera = (evento) => {
      const dentro =
        contenedor.current?.contains(evento.target) || panel.current?.contains(evento.target);
      if (!dentro) setAbierto(false);
    };
    document.addEventListener('mousedown', alPulsarFuera);
    return () => document.removeEventListener('mousedown', alPulsarFuera);
  }, []);

  const total = hitos.length + remotos.length;
  const mostrarLista = abierto && valor.trim().length >= 2 && (total > 0 || buscando);

  // Posición del panel: bajo el input y sin salirse de la pantalla.
  const colocar = () => {
    const rect = entrada.current?.getBoundingClientRect();
    if (!rect) return;
    const ancho = Math.min(Math.max(rect.width, 300), window.innerWidth - 24);
    const izquierda = Math.min(Math.max(12, rect.left), window.innerWidth - ancho - 12);
    setCaja({ left: izquierda, top: rect.bottom + 8, width: ancho });
  };

  useEffect(() => {
    if (!mostrarLista) return undefined;
    colocar();
    const alRedimensionar = () => colocar();
    window.addEventListener('resize', alRedimensionar);
    window.addEventListener('scroll', alRedimensionar, true);
    return () => {
      window.removeEventListener('resize', alRedimensionar);
      window.removeEventListener('scroll', alRedimensionar, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mostrarLista, valor]);

  const lista = [
    ...hitos.map((hito) => ({ tipo: 'hito', hito })),
    ...remotos.map((lugar) => ({ tipo: 'lugar', lugar })),
  ];

  const elegir = (indice) => {
    const item = lista[indice];
    if (!item) return;
    const texto = item.tipo === 'hito' ? item.hito.nombre_oficial : item.lugar.nombre;
    setAbierto(false);
    onElegir(texto, item.tipo === 'hito' ? item.hito : item.lugar);
  };

  const alTeclear = (evento) => {
    if (!abierto || total === 0) {
      if (evento.key === 'Enter') onSubmit();
      return;
    }

    if (evento.key === 'ArrowDown') {
      evento.preventDefault();
      setResaltado((indice) => (indice + 1) % total);
    } else if (evento.key === 'ArrowUp') {
      evento.preventDefault();
      setResaltado((indice) => (indice - 1 + total) % total);
    } else if (evento.key === 'Enter') {
      evento.preventDefault();
      if (resaltado >= 0) elegir(resaltado);
      else {
        setAbierto(false);
        onSubmit();
      }
    } else if (evento.key === 'Escape') {
      setAbierto(false);
    }
  };

  let indiceGlobal = -1;

  return (
    <div className="relative min-w-0 flex-1" ref={contenedor}>
      <input
        ref={entrada}
        type="text"
        value={valor}
        onChange={(evento) => {
          onTexto(evento.target.value);
          setAbierto(true);
        }}
        onFocus={() => setAbierto(true)}
        onKeyDown={alTeclear}
        placeholder="Calle o monumento…"
        aria-label="Buscar en el catálogo de Sevilla"
        aria-expanded={mostrarLista}
        aria-controls="sugerencias-buscador"
        role="combobox"
        autoComplete="off"
        className="w-full rounded-full border border-transparent bg-white px-4 py-2.5 text-sm text-carbon shadow-sm placeholder:text-carbon/45 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-terracota"
      />

      {mostrarLista &&
        caja &&
        createPortal(
          <div
            ref={panel}
            id="sugerencias-buscador"
            role="listbox"
            style={{ position: 'fixed', left: caja.left, top: caja.top, width: caja.width }}
            className="z-[80] max-h-[28rem] overflow-auto rounded-2xl border border-carbon/10 bg-white p-1.5 shadow-2xl"
          >
            {hitos.length > 0 && (
              <p className="px-3 pb-1 pt-1.5 text-[9px] font-semibold uppercase tracking-[0.16em] text-carbon/45">
                Hitos de Sevilla
              </p>
            )}

            {hitos.map((hito) => {
              indiceGlobal += 1;
              const indice = indiceGlobal;
              return (
                <button
                  key={hito.id}
                  type="button"
                  role="option"
                  aria-selected={resaltado === indice}
                  onMouseDown={(evento) => evento.preventDefault()}
                  onMouseEnter={() => setResaltado(indice)}
                  onClick={() => elegir(indice)}
                  className={`flex w-full items-start gap-2.5 rounded-xl px-3 py-2 text-left transition ${
                    resaltado === indice ? 'bg-albero' : 'hover:bg-albero'
                  }`}
                >
                  <Landmark
                    size={14}
                    className="mt-0.5 shrink-0 text-terracota"
                    aria-hidden="true"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium leading-snug text-carbon">
                      {hito.nombre_oficial}
                    </span>
                    <span className="block truncate text-[11px] text-carbon/60">
                      {hito.categoria} · {hito.barrio}
                    </span>
                  </span>
                </button>
              );
            })}

            {remotos.length > 0 && (
              <p className="mt-1 border-t border-carbon/10 px-3 pb-1 pt-2 text-[9px] font-semibold uppercase tracking-[0.16em] text-carbon/45">
                Otras ubicaciones en Sevilla
              </p>
            )}

            {remotos.map((lugar) => {
              indiceGlobal += 1;
              const indice = indiceGlobal;
              return (
                <button
                  key={`${lugar.nombre}-${lugar.lat}`}
                  type="button"
                  role="option"
                  aria-selected={resaltado === indice}
                  onMouseDown={(evento) => evento.preventDefault()}
                  onMouseEnter={() => setResaltado(indice)}
                  onClick={() => elegir(indice)}
                  className={`flex w-full items-start gap-2.5 rounded-xl px-3 py-2 text-left transition ${
                    resaltado === indice ? 'bg-albero' : 'hover:bg-albero'
                  }`}
                >
                  <MapPin size={14} className="mt-0.5 shrink-0 text-azulejo" aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="flex items-center justify-between gap-2">
                      <span className="block min-w-0 truncate text-sm font-medium text-carbon">
                        {lugar.nombre}
                      </span>
                      {lugar.tipo && (
                        <span className="shrink-0 rounded-full bg-albero px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] text-carbon/60">
                          {lugar.tipo}
                        </span>
                      )}
                    </span>
                    <span className="block truncate text-[11px] text-carbon/60">
                      {lugar.display_name}
                    </span>
                  </span>
                </button>
              );
            })}

            {buscando && (
              <p className="flex items-center gap-2 px-3 py-2 text-[11px] text-carbon/55">
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                Buscando en Sevilla…
              </p>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
