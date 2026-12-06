import { stat, mkdir, readFile, writeFile } from 'node:fs/promises'

const sourcePath = process.argv[2]
if (!sourcePath) throw new Error('Usage: node web/scripts/package-mobile.mjs <mobile-demo.html>')

const folder = new URL('../artwork/mobile/', import.meta.url)
const maxAssetBytes = 25 * 1024 * 1024
const styles = {
  'prism-danqing-dialogue': 'dialogue.css',
  'prism-danqing-type': 'typography.css',
}
const assets = new Map()

let html = await readFile(sourcePath, 'utf8')
if (!html.includes('<style id="prism-mobile">')) throw new Error('Use the standalone mobile demo HTML.')

for (const [id, name] of Object.entries(styles)) {
  const stylesheet = new RegExp('<style id="' + id + '">([\\s\\S]*?)</style>')
  const match = html.match(stylesheet)
  if (!match) throw new Error('Missing mobile stylesheet ' + id)
  assets.set(name, match[1])
  html = html.replace(stylesheet, '<link id="' + id + '" rel="stylesheet" href="./' + name + '">')
}

// Keep the artwork's stored preferences separate from the desktop artwork.
for (const key of [
  'prismagent.demo.v2', 'prismagent.demo.model-settings.v1', 'prismagent.appearance',
  'prismagent.chat.milestone.v1.', 'prism.steps.off', 'prism.expanded', 'prism.warned',
]) {
  html = html.replaceAll(key, 'mobile.' + key)
}

assets.set('index.html', html)
for (const [name, content] of assets) {
  if (Buffer.byteLength(content) > maxAssetBytes) throw new Error(name + ' exceeds the Pages asset limit.')
}
await mkdir(folder, { recursive: true })
for (const [name, content] of assets) {
  const target = new URL(name, folder)
  await writeFile(target, content.replace(/[ \t]+$/gm, '').replace(/^ +(?=\t)/gm, ''))
  console.log(name, (await stat(target)).size, 'bytes')
}
