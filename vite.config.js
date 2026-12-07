import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Sondeo en vez de eventos del sistema de archivos: en Windows los guardados
    // por reemplazo (rename) se escapaban al watcher y Vite servía módulos viejos
    // — la causa de varias "pantallas en blanco" imposibles de reproducir.
    watch: { usePolling: true, interval: 300 },
  },
})
