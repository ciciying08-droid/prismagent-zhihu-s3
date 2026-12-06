import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { URL } from 'node:url'
import { expect, test } from 'vitest'

const root = new URL('../', import.meta.url)
const workspaces = {
  web: 'prismagent-web',
  worker: 'prismagent-worker',
  'packages/shared': '@prism/shared',
}

function readJson(path: string) {
  const url = new URL(path, root)
  expect(existsSync(url), `${path} must exist`).toBe(true)
  return JSON.parse(readFileSync(url, 'utf8'))
}

test('AT01 links all three workspaces from the root lockfile', () => {
  const rootPackage = readJson('package.json')
  const { packages } = readJson('package-lock.json')
  expect(rootPackage.engines.node).toBe('24.x')
  expect(rootPackage.workspaces).toEqual(Object.keys(workspaces))
  expect(packages[''].workspaces).toEqual(Object.keys(workspaces))
  expect(existsSync(new URL('web/package-lock.json', root))).toBe(false)

  for (const [path, name] of Object.entries(workspaces)) {
    expect(readJson(`${path}/package.json`).name).toBe(name)
    expect(packages[`node_modules/${name}`]).toMatchObject({ resolved: path, link: true })
    expect(realpathSync(new URL(`node_modules/${name}`, root))).toBe(realpathSync(new URL(path, root)))
  }
})

test('AT01 runs the shared schema dependency in Node', () => {
  execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict'
    import { compile, obj, str } from '@earendil-works/pi-schema'

    const schema = compile(obj({ value: str() }))
    assert.equal(schema.check({ value: 'sample' }), true)
    assert.equal(schema.check({ value: 123 }), false)
  `], { cwd: new URL('packages/shared/', root) })
})

test('AT01 locks the chosen dependencies', () => {
  const { packages } = readJson('package-lock.json')
  const versions = {
    worker: {
      '@cloudflare/vitest-plugin': '1.10.3',
      '@cloudflare/workers-types': '5.20261125.1',
      '@earendil-works/chord': '1.6.1',
      '@earendil-works/pi-ai': '1.6.1',
      '@earendil-works/pi-durable': '1.6.1',
      '@earendil-works/pi-schema': '1.6.1',
      agents: '0.34.1',
      hono: '4.13.22',
      wrangler: '4.171.0',
    },
    'packages/shared': { '@earendil-works/pi-schema': '1.6.1' },
    web: { react: '19.3.1', 'react-dom': '19.3.1', vite: '8.3.5' },
    '.': { typescript: '7.0.2', vitest: '5.1.2' },
  }

  for (const [workspace, pins] of Object.entries(versions)) {
    const manifest = readJson(`${workspace}/package.json`)
    const declared = { ...manifest.dependencies, ...manifest.devDependencies }
    for (const [name, version] of Object.entries(pins)) {
      const path = `node_modules/${name}`
      const locked = packages[`${workspace}/${path}`] ?? packages[path]
      expect(declared[name], `${workspace}: ${name} declared version`).toBe(version)
      expect(locked?.version, `${workspace}: ${name} locked version`).toBe(version)
    }
  }

  for (const parent of ['wrangler', '@cloudflare/vitest-plugin']) {
    const path = `node_modules/${parent}/node_modules/miniflare`
    const miniflare = packages[path] ?? packages['node_modules/miniflare']
    expect(miniflare?.version, `${parent}: Miniflare`).toBe('5.20261201.0-beta')
  }
})
