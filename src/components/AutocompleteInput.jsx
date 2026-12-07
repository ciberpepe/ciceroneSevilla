import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';

// En producción la web y la API comparten origen; en desarrollo, el backend local.
const API_URL = import.meta.env.DEV ? 'http://localhost:3000' : '';

// Campo de texto con sugerencias de Nominatim (a través de nuestro backend,
// que sí puede mandar el User-Agent que exige su política de uso).
export default function AutocompleteInput({ id, label, placeholder, valor, onTexto, onSelect }) {
  const [sugerencias, setSugerencias] = useState([]);
  const [abierto, setAbierto] = useState(false);
  const [cargando, setCargando] = useState(false);
  const [enfocado, setEnfocado] = useState(false);
  // Texto que llegó de elegir una sugerencia. Sin esto, al fijar el nombre el
  // efecto lo tomaba por una búsqueda nueva y reabría el desplegable.
  const [elegido, setElegido] = useState(null);
  const contenedor = useRef(null);

  useEffect(() => {
    const texto = valor.trim();

    // 2 caracteres, no 3: con 3 el desplegable no aparecía hasta terminar la
    // palabra y parecía que el autocompletado no funcionaba.
    // Sin foco no se consulta: al restaurar una ruta guardada el campo ya trae
    // texto y el desplegable se abría tapando el resultado.
    if (!enfocado || texto.length < 2 || texto === elegido) {
      setSugerencias([]);
      setAbierto(false);
      return undefined;
    }

    const control = new AbortController();
    const temporizador = setTimeout(async () => {
      setCargando(true);
      try {
        const respuesta = await fetch(
          `${API_URL}/api/geocode?q=${encodeURIComponent(texto)}`,
          { signal: control.signal }
        );
        const datos = await respuesta.json();
        setSugerencias(Array.isArray(datos) ? datos : []);
        setAbierto(true);
      } catch (error) {
        if (error.name !== 'AbortError') setSugerencias([]);
      } finally {
        setCargando(false);
      }
    }, 400);

    return () => {
      clearTimeout(temporizador);
      control.abort();
    };
  }, [valor, enfocado, elegido]);

  // Cerrar el desplegable al pulsar fuera.
  useEffect(() => {
    const alPulsarFuera = (evento) => {
      if (contenedor.current && !contenedor.current.contains(evento.target)) {
        setAbierto(false);
      }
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

      {enfocado && abierto && (cargando || sugerencias.length > 0) && (
        <ul className="absolute z-30 mt-1 w-full bg-white border border-carbon/10 rounded-xl shadow-lg max-h-64 overflow-auto">           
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
                className="w-full px-3 py-2 text-left hover:bg-albero"
              >
                <span className="block text-sm font-medium text-carbon">
                  {sugerencia.nombre}
                </span>
                <span className="block text-xs text-carbon/70 truncate">
                  {sugerencia.display_name}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
