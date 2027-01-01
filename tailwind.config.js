/** @type {import('tailwindcss').Config} */
export default {
  darkMode: 'class',
  content: [
    "./src/**/*.{ts,tsx,html,js}",
    "./public/**/*.{html,js}",
    "!./public/shared/app.css",
    "!./public/styles/**"
  ],
  theme: {
    extend: {},
  },
  plugins: [],
}
