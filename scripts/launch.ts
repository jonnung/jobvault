// ./jobvault 가 부르는 실행기. 필요한 준비를 알아서 하고 화면을 연다.
//   jobvault                  켜고 화면을 연다(이미 켜져 있으면 창만 연다)
//   jobvault --demo           가상 데이터(examples/data의 사본)로 연다
//   jobvault --no-open        브라우저를 열지 않는다
//   jobvault start            창을 열지 않고 뒤에서 켠다
//   jobvault restart          껐다가 뒤에서 다시 켠다
//   jobvault stop             끈다
//   jobvault status           켜져 있는지, 주소, 데이터 폴더, 판(--json: 프로그램이 읽는 꼴)
//   jobvault update           새 판을 받고 준비한다. 켜져 있었으면 다시 켠다
//   jobvault autostart on|off 로그인할 때 뒤에서 켜 두기(macOS)
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseArgs } from 'node:util'
import { say, die } from './cli/say.ts'
import { prepare, checkNode } from './cli/prepare.ts'
import { health, running, stop } from './cli/server.ts'
import * as autostart from './cli/autostart.ts'
import { readVersion } from '../src/server/version.ts'

const ROOT = process.cwd()
process.env.JOBVAULT_LAUNCHED = '1' // 화면의 「새 판 받기」는 이 실행기로 켠 서버에서만 된다
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { demo: { type: 'boolean' }, 'no-open': { type: 'boolean' }, port: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
})
const port = Number(values.port ?? process.env.JOBVAULT_PORT ?? 4777)
const url = `http://127.0.0.1:${port}`
const [cmd, arg] = positionals

const HELP = `쓰는 법
  jobvault                  켜고 화면을 엽니다. 이미 켜져 있으면 창만 엽니다
  jobvault --demo           가상 데이터로 둘러봅니다
  jobvault start            창을 열지 않고 뒤에서 켭니다
  jobvault restart          껐다가 뒤에서 다시 켭니다
  jobvault stop             끕니다
  jobvault status           켜져 있는지와 주소를 봅니다
  jobvault update           새 판을 받습니다. 켜져 있었으면 다시 켭니다
  jobvault autostart on     로그인할 때 뒤에서 켜 둡니다(macOS)
  jobvault autostart off    그만둡니다`

function openBrowser(target: string) {
  if (values['no-open']) return
  const c = process.platform === 'darwin' ? ['open', [target]] as const
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', target]] as const
      : ['xdg-open', [target]] as const
  spawn(c[0], [...c[1]], { stdio: 'ignore', detached: true }).unref()
}

function git(args: string[]) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
}

async function waitUp(ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await health(url)) return true
    await new Promise((r) => setTimeout(r, 300))
  }
  return false
}

// 터미널 없이 뒤에서 켠다. 로그인 자동 켜기가 등록돼 있으면 그쪽으로 켠다
async function startInBackground(): Promise<boolean> {
  // launchd는 켠 지 30초(ThrottleInterval)가 안 된 것을 다시 켤 때 그만큼 미룬다
  if (autostart.isOn()) return autostart.kick() && waitUp(45_000)
  mkdirSync(join(ROOT, '.cache'), { recursive: true })
  const log = openSync(join(ROOT, '.cache', 'server.log'), 'a')
  spawn(process.execPath, [join(ROOT, 'scripts', 'launch.ts'), '--no-open', '--port', String(port)], { cwd: ROOT, detached: true, stdio: ['ignore', log, log] }).unref()
  return waitUp(15_000)
}

async function cmdStart() {
  const state = await running(url, ROOT)
  if (state === 'jobvault') return say(`이미 켜져 있습니다: ${url}`)
  if (state === 'other') die(`${port}번 포트를 다른 프로그램이나 다른 데이터 폴더의 jobvault가 쓰고 있습니다.`)
  prepare(ROOT)
  if (!(await startInBackground())) die(`켜지 못했습니다. 기록을 봐 주세요: ${autostart.isOn() ? autostart.logPath() : join(ROOT, '.cache', 'server.log')}`)
  say(`켰습니다: ${url}`)
}

async function cmdRestart() {
  if ((await running(url, ROOT)) === 'jobvault') {
    prepare(ROOT) // 준비가 실패하면 켜져 있던 것을 끄지 않는다
    if (!(await stop(url))) die('끄지 못했습니다. 켜 둔 터미널 창에서 Ctrl+C 를 눌러 주세요.')
  }
  await cmdStart()
}

async function cmdStop() {
  const h = await health(url)
  if (!h || h.app !== 'jobvault') return say('켜져 있지 않습니다.')
  if (!(await stop(url))) die('끄지 못했습니다. 켜 둔 터미널 창에서 Ctrl+C 를 눌러 주세요.')
  say(autostart.isOn() ? '껐습니다. 다음 로그인 때나 jobvault 를 치면 다시 켜집니다.' : '껐습니다.')
}

async function cmdStatus() {
  const h = await health(url)
  if (values.json) {
    const up = h?.app === 'jobvault'
    return console.log(JSON.stringify({ running: up, url, pid: up ? h.pid ?? null : null, version: readVersion(ROOT), autostart: { supported: autostart.supported(), on: autostart.isOn() } }))
  }
  const rev = git(['log', '-1', '--format=%h %cs']).stdout.trim()
  say(h?.app === 'jobvault' ? `켜져 있습니다: ${url}` : '꺼져 있습니다.')
  if (h?.app === 'jobvault') say(`데이터: ${h.root}`)
  say(`판: ${readVersion(ROOT)}${rev ? ` (${rev})` : ''}`)
  say(`폴더: ${ROOT}`)
  say(`로그인 때 켜기: ${!autostart.supported() ? '이 OS는 아직 안 됩니다' : autostart.isOn() ? `켜짐 (기록: ${autostart.logPath()})` : '꺼짐'}`)
}

async function cmdUpdate() {
  checkNode()
  const before = git(['rev-parse', 'HEAD']).stdout.trim()
  const fromVersion = readVersion(ROOT)
  say('새 판을 받습니다…')
  const pull = spawnSync('git', ['pull', '--ff-only'], { cwd: ROOT, stdio: 'inherit' })
  if (pull.status !== 0) die('받지 못했습니다. 이 폴더에서 고친 파일이 새 판과 겹칠 수 있습니다. git status 로 확인해 주세요. 스킬을 고쳐 쓰려면 .agents/skills.local/ 에 두면 겹치지 않습니다.')
  const after = git(['rev-parse', 'HEAD']).stdout.trim()
  if (before === after) return say('이미 최신입니다.')
  const toVersion = readVersion(ROOT)
  say(fromVersion === toVersion ? `받았습니다: ${toVersion}` : `받았습니다: ${fromVersion} → ${toVersion}`)
  const wasUp = (await running(url, ROOT)) === 'jobvault'
  if (wasUp) {
    say('새 판으로 바꾸려고 잠시 끕니다…')
    if (!(await stop(url))) die('끄지 못했습니다. 켜 둔 창을 끄고 jobvault 를 다시 쳐 주세요.')
  }
  prepare(ROOT)
  if (!wasUp) return say('준비했습니다. jobvault 로 켜세요.')
  if (await startInBackground()) say(`다시 켰습니다: ${url}  (열려 있던 창은 스스로 새로고침합니다)`)
  else die('다시 켜지 못했습니다. jobvault 로 켜 주세요.')
}

async function cmdAutostart() {
  if (!autostart.supported()) die('로그인 때 켜기는 아직 macOS에서만 됩니다.')
  if (arg === 'off') {
    autostart.turnOff()
    return say('로그인 때 켜기를 그만뒀습니다. 지금 켜져 있던 것도 껐습니다.')
  }
  if (arg !== 'on') die('jobvault autostart on 또는 jobvault autostart off 로 써 주세요.')
  prepare(ROOT)
  // 터미널에서 켜 둔 것이 있으면 끄고 뒤에서 다시 켠다(같은 포트를 두 번 쓸 수 없다)
  if ((await running(url, ROOT)) === 'jobvault') await stop(url)
  autostart.turnOn(ROOT, port)
  if (!(await waitUp(15_000))) die(`등록은 했는데 켜지지 않았습니다. 기록을 봐 주세요: ${autostart.logPath()}`)
  say(`로그인할 때마다 뒤에서 켜 둡니다: ${url}`)
  say('브라우저 즐겨찾기에 이 주소를 넣어 두면 터미널 없이 들어올 수 있습니다.')
  say('claude, codex, ego-browser 를 새로 깔았거나 옮겼으면 jobvault autostart on 을 다시 쳐 주세요.')
}

async function cmdOpen() {
  prepare(ROOT)
  if (values.demo) {
    const dir = join(mkdtempSync(join(tmpdir(), 'jobvault-demo-')), 'data')
    cpSync(join(ROOT, 'examples', 'data'), dir, { recursive: true })
    process.env.JOBVAULT_DATA = dir
    say(`가상 데이터로 엽니다. 바꾼 내용은 ${dir} 에만 남습니다.`)
  }

  const state = await running(url, ROOT)
  if (state === 'jobvault') {
    say(`이미 켜져 있습니다: ${url}`)
    if (((await health(url))?.clients ?? 0) > 0) say('열려 있는 창이 있어서 새 창은 열지 않습니다.')
    else openBrowser(url)
    return
  }
  if (state === 'other') die(`${port}번 포트를 다른 프로그램이 쓰고 있습니다. jobvault --port 4787 처럼 다른 번호로 열어 주세요.`)

  // 로그인 때 켜기를 등록해 뒀다면(jobvault stop 으로 꺼 둔 상태) 그쪽으로 켠다
  if (!values.demo && !values['no-open'] && autostart.isOn()) {
    if (autostart.kick() && await waitUp(15_000)) {
      say(`켰습니다: ${url}`)
      openBrowser(url)
      return
    }
  }

  process.env.JOBVAULT_PORT = String(port)
  const { startServer } = await import('../src/server/main.ts')
  const { connectedClients } = await import('../src/server/app.ts')
  startServer({ port, quiet: true })
  say(`열었습니다: ${url}`)
  if (!values['no-open']) {
    say('끄려면 이 창에서 Ctrl+C 를 누르세요. 터미널 없이 켜 두려면 jobvault autostart on.')
    // 전에 열어 둔 창이 있으면 몇 초 안에 다시 붙어서 스스로 새로고침한다. 붙는 창이 없을 때만 새 창을 연다
    const until = Date.now() + 4000
    while (connectedClients() === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 200))
    if (connectedClients() > 0) say('열려 있던 창을 새로고침했습니다.')
    else openBrowser(url)
  }
}

if (values.help || cmd === 'help') console.log(HELP)
else if (!cmd || cmd === 'open') await cmdOpen()
else if (cmd === 'start') await cmdStart()
else if (cmd === 'restart') await cmdRestart()
else if (cmd === 'stop') await cmdStop()
else if (cmd === 'status') await cmdStatus()
else if (cmd === 'update') await cmdUpdate()
else if (cmd === 'autostart') await cmdAutostart()
else die(`모르는 명령입니다: ${cmd}\n\n${HELP}`)
