// 自托管部署：在本机构建发布包，经 ssh 上传到服务器，切换 current 并重启，健康检查失败自动回滚。
//
//   npm run deploy:server -- --host user@example.com --key /path/to/ssh-key \
//     --secrets-file /path/to/secrets.env            # 首次部署必须带密钥文件
//   npm run deploy:server -- --host user@example.com --key /path/to/ssh-key   # 日常发布
//   npm run deploy:server -- --host ... --dry-run                # 只打印将执行的远程命令
//   npm run deploy:server -- --host ... --rollback | --status | --backup
//
// 远程命令全部经 sudo 执行 scripts/selfhost/deploy/remote.sh，见该文件说明。脚本不打印密钥文件内容。
import { execFileSync, spawn } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const repoRoot = realpathSync.native(join(import.meta.dirname, '../..'))
export const REMOTE_SCRIPT = join(repoRoot, 'scripts/selfhost/deploy/remote.sh')
const SECRET_NAMES = ['SESSION_HMAC_KEY', 'ADMIN_TOKEN', 'DEEPSEEK_API_KEY', 'ZHIHU_ACCESS_SECRET', 'MODEL_CREDENTIAL_KEY']
const DEFAULTS = { registry: 'https://registry.npmmirror.com', appPort: 8788, publicOrigin: 'https://prism.dayjufen.top', sshPort: 22 }

export const USAGE = `usage: npm run deploy:server -- --host USER@HOST [--key FILE] [--ssh-port N]
  [--secrets-file FILE] [--dry-run] [--registry URL] [--app-port N] [--public-origin URL]
  [--upstream-mode live|fake] [--tarball FILE] [--known-hosts FILE]
  [--rollback | --status | --backup]`

export function parseOptions(argv) {
  const { values } = parseArgs({ args: argv, strict: true, options: {
    host: { type: 'string' }, key: { type: 'string' }, 'ssh-port': { type: 'string' },
    'secrets-file': { type: 'string' }, 'dry-run': { type: 'boolean' }, registry: { type: 'string' },
    'app-port': { type: 'string' }, 'public-origin': { type: 'string' }, 'upstream-mode': { type: 'string' },
    tarball: { type: 'string' }, 'known-hosts': { type: 'string' },
    rollback: { type: 'boolean' }, status: { type: 'boolean' }, backup: { type: 'boolean' },
  } })
  const host = values.host
  if (!host || !/^[a-z_][a-z0-9_-]*@[A-Za-z0-9.-]+$/.test(host)) throw new Error('--host must look like user@host')
  const port = (value, fallback, name) => {
    if (value === undefined) return fallback
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error('Invalid ' + name)
    return Number(value)
  }
  const registry = values.registry ?? DEFAULTS.registry
  if (!/^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._/-]*)?$/.test(registry)) throw new Error('Invalid --registry')
  const publicOrigin = values['public-origin'] ?? DEFAULTS.publicOrigin
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(publicOrigin)) throw new Error('Invalid --public-origin')
  const upstreamMode = values['upstream-mode'] ?? 'live'
  if (!['live', 'fake'].includes(upstreamMode)) throw new Error('Invalid --upstream-mode')
  const actions = ['rollback', 'status', 'backup'].filter(name => values[name])
  if (actions.length > 1) throw new Error('Choose one of --rollback, --status, --backup')
  if (actions.length && (values.tarball || values['secrets-file'])) throw new Error('--tarball/--secrets-file only apply to a deployment')
  return {
    host, key: values.key && expandHome(values.key), sshPort: port(values['ssh-port'], DEFAULTS.sshPort, '--ssh-port'),
    secretsFile: values['secrets-file'] && expandHome(values['secrets-file']), dryRun: values['dry-run'] === true,
    registry, appPort: port(values['app-port'], DEFAULTS.appPort, '--app-port'), publicOrigin, upstreamMode,
    tarball: values.tarball && resolve(values.tarball), knownHosts: values['known-hosts'] && expandHome(values['known-hosts']),
    action: actions[0] ?? 'deploy',
  }
}

function expandHome(path) {
  return path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : resolve(path)
}

/** 密钥文件：不在仓库里、只有本人可读；内容按 Cloudflare 发布同一套规则校验，再规范成 KEY='value' 行。 */
export async function loadSecretsFile(file) {
  const real = realpathSync.native(file)
  if (real === repoRoot || real.startsWith(repoRoot + sep)) throw new Error('Secrets file must live outside the repository')
  const stat = lstatSync(real)
  if (!stat.isFile()) throw new Error('Secrets file must be a regular file')
  if (stat.mode & 0o077) throw new Error('Secrets file must not be readable by group or others (chmod 600)')
  const { readSecrets } = await import('../deploy/preflight.mjs')
  readSecrets(real)
  const { parseEnv } = await import('node:util')
  const source = readFileSync(real, 'utf8')
  const values = source.trimStart().startsWith('{') ? JSON.parse(source) : parseEnv(source)
  const lines = SECRET_NAMES.map(name => {
    const value = String(values[name])
    if (!/^[\x21-\x7e]+$/.test(value) || value.includes("'")) throw new Error('Secret ' + name + ' has unsupported characters')
    return `${name}='${value}'`
  })
  return { path: real, content: lines.join('\n') + '\n' }
}

export function sshArgs({ host, key, sshPort, knownHosts }, controlPath) {
  return [
    '-p', String(sshPort), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15',
    '-o', 'StrictHostKeyChecking=accept-new',
    ...(knownHosts ? ['-o', 'UserKnownHostsFile=' + knownHosts] : []),
    ...(key ? ['-i', key, '-o', 'IdentitiesOnly=yes'] : []),
    ...(controlPath ? ['-o', 'ControlMaster=auto', '-o', 'ControlPath=' + controlPath, '-o', 'ControlPersist=120'] : []),
    host,
  ]
}

/**
 * 部署的远程命令序列。每一步是 { title, command, stdin }：command 在服务器上由登录用户的 shell 执行，
 * stdin 是要送进该命令标准输入的本地内容（'remote.sh'、'tarball'、'secrets'）。
 */
export function deployPlan({ name, secrets, registry, appPort, publicOrigin, upstreamMode, node = '<node>', npm = '<npm>' }) {
  if (!/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/.test(name)) throw new Error('Invalid release name')
  const dir = `~/.prismagent-deploy/${name}`
  const remote = `sudo -n bash ${dir}/remote.sh`
  const q = value => /^[A-Za-z0-9_./:@=+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
  return [
    { title: '探测服务器环境', command: 'bash -l -s -- probe', stdin: 'remote.sh' },
    { title: '上传部署脚本', command: `install -d -m 700 ~/.prismagent-deploy ${dir} && cat > ${dir}/remote.sh`, stdin: 'remote.sh' },
    { title: '上传发布包', command: `cat > ${dir}/release.tar.gz`, stdin: 'tarball' },
    { title: '建立用户和目录', command: `${remote} bootstrap --node ${q(node)} --npm ${q(npm)}` },
    ...(secrets ? [{ title: '写入密钥文件', command: `${remote} secrets`, stdin: 'secrets' }] : []),
    { title: '写入运行配置', command: `${remote} configure --port ${appPort} --public-origin ${q(publicOrigin)}` +
      (upstreamMode === 'fake' ? ' --upstream-mode fake' : '') },
    { title: '解包并安装依赖', command: `${remote} unpack ${dir}/release.tar.gz ${name} --registry ${q(registry)}` },
    { title: '安装 systemd unit', command: `${remote} install-units ${name}` },
    { title: '切换版本、重启并健康检查', command: `${remote} activate ${name}` },
    { title: '清理上传目录', command: `rm -rf ${dir}` },
  ]
}

/** 运维动作直接调用已安装的 remote.sh。 */
export function actionPlan(action) {
  const script = 'sudo -n bash /opt/prismagent/current/deploy/remote.sh'
  return [{ title: { rollback: '回滚到上一个成功发布', status: '查看状态', backup: '立即做一份快照' }[action], command: `${script} ${action}` }]
}

export function formatPlan(options, steps) {
  const ssh = ['ssh', ...sshArgs(options)].map(arg => /^[A-Za-z0-9_./:@=,+-]+$/.test(arg) ? arg : `'${arg}'`).join(' ')
  const lines = [`# ${ssh} <command>`]
  steps.forEach((step, i) => {
    const input = step.stdin === 'secrets' ? ' < (密钥文件，已规范化，不显示)' : step.stdin === 'tarball' ? ' < (发布包)' :
      step.stdin === 'remote.sh' ? ' < scripts/selfhost/deploy/remote.sh' : ''
    lines.push(`${i + 1}. ${step.title}`, `   ${step.command}${input}`)
  })
  return lines.join('\n')
}

function runSsh(options, controlPath, command, input, { capture = false } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('ssh', [...sshArgs(options, controlPath), command], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out = []
    child.stdout.on('data', chunk => { out.push(chunk); if (!capture) process.stdout.write(chunk) })
    child.stderr.on('data', chunk => process.stderr.write(chunk))
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolvePromise(Buffer.concat(out).toString()) :
      reject(Object.assign(new Error('Remote step failed with exit code ' + code), { code })))
    if (input === undefined) child.stdin.end()
    else child.stdin.end(input)
  })
}

function headCommit() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
}

function tarballName(tarball) {
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', tarball, 'manifest.json'], { encoding: 'utf8' }))
  const stamp = /^(\d{8}T\d{6}Z)-/.exec(tarball.split('/').at(-1))?.[1]
  return { commit: manifest.commit, name: stamp ? `${stamp}-${manifest.commit.slice(0, 12)}` : undefined }
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseOptions(argv)
  const secrets = options.secretsFile ? await loadSecretsFile(options.secretsFile) : undefined
  const { releaseName } = await import('./build.mjs')

  if (options.action !== 'deploy') {
    const steps = actionPlan(options.action)
    if (options.dryRun) { console.log(formatPlan(options, steps)); return }
    for (const step of steps) await runSsh(options, undefined, step.command)
    return
  }

  if (options.dryRun) {
    const commit = options.tarball ? tarballName(options.tarball).commit : headCommit()
    const name = (options.tarball && tarballName(options.tarball).name) || releaseName(commit)
    console.log(`# dry-run：不构建、不连接服务器。发布名 ${name}`)
    console.log(formatPlan(options, deployPlan({ ...options, name, secrets: Boolean(secrets) })))
    return
  }

  const { withTempDir } = await import('../deploy/paths.mjs')
  await withTempDir('/tmp', 'prism-selfhost-', async scratch => {
    let tarball = options.tarball
    let name
    if (tarball) {
      ({ name } = tarballName(tarball))
      if (!name) throw new Error('Prebuilt tarball must be named <UTC>-<commit12>.tar.gz')
    } else {
      const status = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' })
      if (status.trim()) console.log('提示：工作区有未提交的改动，发布包只包含 HEAD 的已提交内容。')
      console.log('构建发布包（干净导出 HEAD、npm ci、预检、打包）…')
      const { buildRelease } = await import('./build.mjs')
      const built = await buildRelease({ scratch, secretsFile: secrets?.path })
      tarball = built.tarball
      name = built.name
      console.log(`发布包 ${name} sha256=${built.sha256.slice(0, 16)}`)
    }
    const controlPath = join(scratch, 'ssh-%C')
    const inputs = { 'remote.sh': () => options.tarball ? execFileSync('tar', ['-xzOf', tarball, 'deploy/remote.sh'])
      : readFileSync(join(scratch, 'release/deploy/remote.sh')), tarball: () => readFileSync(tarball), secrets: () => secrets.content }
    try {
      const probe = Object.fromEntries((await runSsh(options, controlPath, 'bash -l -s -- probe', inputs['remote.sh'](), { capture: true }))
        .trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)))
      console.log(`服务器 node=${probe.node_version || '缺失'} arch=${probe.arch} glibc=${probe.glibc} sudo=${probe.sudo} 当前=${probe.current} 密钥=${probe.secrets}`)
      if (!probe.node || !probe.npm) throw new Error('Server has no node/npm on the login PATH')
      if (probe.sudo !== 'ok') throw new Error('Login user needs passwordless sudo')
      if (probe.arch !== 'x86_64') throw new Error('Only x86_64 servers are supported by this release')
      if (probe.secrets !== 'present' && !secrets) throw new Error('First deployment requires --secrets-file')
      const steps = deployPlan({ ...options, name, secrets: Boolean(secrets), node: probe.node, npm: probe.npm }).slice(1)
      for (const [i, step] of steps.entries()) {
        console.log(`[${i + 1}/${steps.length}] ${step.title}`)
        try {
          await runSsh(options, controlPath, step.command, step.stdin && inputs[step.stdin]())
        } catch (error) {
          if (step.command.includes(' activate ') && error.code === 3) throw new Error(`发布 ${name} 健康检查失败，已自动回滚到上一版`)
          throw error
        }
      }
      console.log(`部署完成：${name}`)
    } finally {
      await new Promise(done => spawn('ssh', ['-o', 'ControlPath=' + controlPath, '-O', 'exit', options.host], { stdio: 'ignore' }).once('close', done))
    }
  })
}

// 用真实路径比较：/tmp 与 /private/tmp 这类软链接下也能识别为入口。
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    const message = String(error?.message ?? error)
    console.error('部署失败：' + message)
    if (/must look like|Invalid|Choose one/.test(message)) console.error(USAGE)
    process.exitCode = 1
  })
}
