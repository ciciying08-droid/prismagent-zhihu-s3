import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'

export function isolatedEnv(_, state) {
  return { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: state, XDG_CONFIG_HOME: state,
    CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_WRITE_LOGS: 'false',
    npm_config_userconfig: join(state, 'user.npmrc'), npm_config_globalconfig: '/dev/null', npm_config_cache: join(state, 'npm') }
}

// Child diagnostics may echo invalid configuration, names or credentials. Only callers consume stdout.
export function runChild(command, args, { cwd, env, signal, label = 'Deployment step' }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, signal, stdio: ['ignore', 'pipe', 'ignore'] })
    const chunks = []
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.once('error', () => reject(new Error(label + ' failed')))
    child.once('close', code => code === 0 ? resolve(Buffer.concat(chunks).toString()) : reject(new Error(label + ' failed')))
  })
}
