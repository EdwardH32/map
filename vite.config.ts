import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  // `host: true` exposes the dev server on your LAN so you can open it on your phone.
  server: { host: true },
  preview: { host: true },
})
