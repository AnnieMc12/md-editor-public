import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  // Hosted at https://<tailnet-host>/editor/ alongside Nextcloud (same origin).
  base: '/editor/',
  plugins: [
    VitePWA({
      // 'prompt': the new service worker waits until the next cold launch
      // instead of force-reloading the page mid-writing-session (autoUpdate
      // reloads whenever the browser's daily SW check finds a new deploy).
      registerType: 'prompt',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'Markdown Editor',
        short_name: 'Editor',
        description: 'Single-file markdown editor with visible syntax',
        display: 'standalone',
        background_color: '#1a1a1a',
        theme_color: '#1a1a1a',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
        ]
      }
    })
  ],
  server: {
    // Dev-time convenience: proxy WebDAV to the local Nextcloud container so
    // the same-origin default works without a reverse proxy.
    proxy: {
      '/remote.php': {
        target: 'http://localhost:8080',
        changeOrigin: true
      }
    }
  }
})
