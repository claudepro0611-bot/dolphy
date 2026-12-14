import type { MetadataRoute } from 'next'

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Dolphy',
    short_name: 'Dolphy',
    start_url: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#0A4D94',
    icons: [
      { src: '/icon.png', sizes: '512x512', type: 'image/png' },
      { src: '/apple-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  }
}
