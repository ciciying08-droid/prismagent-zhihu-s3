import { userInfo } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { withTempDir, repoRoot, resolveAuditFile } from './paths.mjs'
import { isolatedEnv, runChild } from './process.mjs'
import { stageCommit } from './stage.mjs'

const entry = `import { deployment } from './scripts/deploy/publish.mjs';
  const report = await deployment(JSON.parse(process.argv[1])); console.log(JSON.stringify(report))`

try {
  const { values } = parseArgs({ options: { env: { type: 'string' }, 'dry-run': { type: 'boolean' },
    publish: { type: 'boolean' }, 'secrets-file': { type: 'string' } } })
  const environment = values.env
  const publish = values.publish === true
  if (!['preview', 'production'].includes(environment) || publish && (values['dry-run'] || environment !== 'preview')) {
    throw new Error('Invalid deployment options')
  }
  const file = values['secrets-file'] && resolveAuditFile(values['secrets-file'], repoRoot, userInfo().homedir)
  if (publish && !file) throw new Error('Missing preview audit file')
  await withTempDir('/tmp', 'prism-deploy-', async scratch => {
    const { root, commit, env } = publish ? await stageCommit(repoRoot, scratch)
      : { root: repoRoot, env: isolatedEnv(null, scratch) }
    if (publish) {
      // Only this identity lookup can access the operator's OAuth profile.
      let token = process.env.CLOUDFLARE_API_TOKEN
      if (!token) {
        const cli = join(root, 'node_modules/wrangler/bin/wrangler.js')
        const output = await runChild(process.execPath, [cli, 'auth', 'token', '--json'], {
          cwd: root, env: { ...env, HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME },
        })
        token = JSON.parse(output).token
      }
      if (!token) throw new Error('Missing Cloudflare authorization')
      env.CLOUDFLARE_API_TOKEN = token
    }
    const output = await runChild(process.execPath, ['--input-type=module', '-e', entry,
      JSON.stringify({ environment, publish, file, scratch, commit })], { cwd: root, env })
    const result = JSON.parse(output.trim().split('\n').at(-1))
    console.log(JSON.stringify(result))
  })
} catch {
  console.error('Deployment failed. Check the selected environment, locked install, configuration and artifacts.')
  process.exitCode = 1
}
