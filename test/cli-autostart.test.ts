import { describe, it, expect } from 'vitest'
import { plist, stableNode, stablePath, LABEL } from '../scripts/cli/autostart.ts'

describe('로그인 때 켜기 plist', () => {
  const xml = plist({ root: '/Users/a b/jobvault', node: '/opt/node/bin/node', port: 4777, path: '/opt/node/bin:/usr/bin', log: '/Users/a b/Library/Logs/jobvault.log' })

  it('실행기를 브라우저 없이, 정한 포트로 부른다', () => {
    expect(xml).toContain(`<string>${LABEL}</string>`)
    expect(xml).toContain('<string>/opt/node/bin/node</string>')
    expect(xml).toContain('<string>/Users/a b/jobvault/scripts/launch.ts</string>')
    expect(xml).toMatch(/<string>--no-open<\/string>\s*<string>--port<\/string>\s*<string>4777<\/string>/)
  })

  it('켤 때의 PATH를 넣는다(launchd 기본 PATH에는 에이전트가 없다)', () => {
    expect(xml).toMatch(/<key>PATH<\/key><string>\/opt\/node\/bin:\/usr\/bin<\/string>/)
  })

  it('스스로 끈 것(정상 종료)은 다시 켜지 않고, 죽은 것만 다시 켠다', () => {
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key><false\/>/)
  })

  it('XML 특수 문자를 이스케이프한다', () => {
    const x = plist({ root: '/tmp/R&D <x>', node: '/n', port: 1, path: '/p', log: '/l' })
    expect(x).toContain('/tmp/R&amp;D &lt;x&gt;')
    expect(x).not.toContain('R&D')
  })
})

describe('버전이 바뀌어도 그대로인 경로', () => {
  const yes = () => true
  const no = () => false

  it('mise와 Homebrew의 버전 폴더를 실행 자리로 바꾼다', () => {
    expect(stableNode('/h/.local/share/mise/installs/node/24.22.1/bin/node', yes)).toBe('/h/.local/share/mise/shims/node')
    expect(stableNode('/opt/homebrew/Cellar/node/26.15.0/bin/node', yes)).toBe('/opt/homebrew/bin/node')
  })

  it('실행 자리가 없거나 다른 방식으로 깐 node는 그대로 둔다', () => {
    expect(stableNode('/h/mise/installs/node/24.22.1/bin/node', no)).toBe('/h/mise/installs/node/24.22.1/bin/node')
    expect(stableNode('/usr/local/bin/node', yes)).toBe('/usr/local/bin/node')
  })

  it('PATH의 mise 설치 폴더는 shims 하나로 모으고 순서는 지킨다', () => {
    const m = '/h/.local/share/mise'
    expect(stablePath(`/a:${m}/installs/node/24.22.1/bin:${m}/installs/pnpm/10.28.2:/usr/bin:/a`, yes)).toBe(`/a:${m}/shims:/usr/bin`)
    expect(stablePath(`${m}/installs/node/24.22.1/bin:/usr/bin`, no)).toBe(`${m}/installs/node/24.22.1/bin:/usr/bin`)
  })
})
