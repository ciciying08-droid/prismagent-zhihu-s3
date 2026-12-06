// Package the same Vite build so the demo can run directly from disk.
import { readFile, writeFile } from 'node:fs/promises'
const dist = new URL('../dist/', import.meta.url)
const html = await readFile(new URL('index.html', dist), 'utf8')
const js = html.match(/<script\b[^>]*\bsrc="([^"]+)"[^>]*><\/script>/)
const css = html.match(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"[^>]*>/)
if (!js || !css) throw Error('The production entry must have one JS entry and one stylesheet.')
const [code, style] = await Promise.all([
  readFile(new URL(js[1], dist), 'utf8'),
  readFile(new URL(css[1], dist), 'utf8'),
])
const offline = html
  .replace(
    js[0],
    () => '<script type="module">' + code.replace(/<\/script/gi, '<\\/script') + '</script>',
  )
  .replace(css[0], () => '<style>' + style + '</style>')
await writeFile(new URL('prismagent-demo.html', dist), offline)
