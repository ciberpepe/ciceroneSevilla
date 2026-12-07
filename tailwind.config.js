/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        albero: '#F4EFE6', // fondo principal, crema
        terracota: '#C05A3E', // botones y acentos
        azulejo: '#2B5B84', // enlaces e iconos
        carbon: '#2C2826', // texto principal
      },
      fontFamily: {
        serif: ['Playfair Display', 'serif'],
        sans: ['Inter', 'sans-serif'],
      },
    },
  },
  plugins: [],
}
