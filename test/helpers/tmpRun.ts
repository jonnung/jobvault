// 시험 실행 하나가 쓰는 임시 폴더와 git 설정.
// globalSetup이 실행마다 임시 폴더 하나를 만들고, 시험과 시험이 띄운 자식 프로세스가 os.tmpdir()로 그 안을 쓰게 한다.
// 모든 시험 파일이 끝나면 globalSetup이 만든 그 폴더 하나만 지운다(시험이 실패해도 지운다).
// git은 전역 설정과 무관하게 fsmonitor를 쓰지 않는다(시험마다 만든 저장소에 데몬이 남지 않게).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const RUN_PREFIX = 'jv-test-'

declare module 'vitest' {
  export interface ProvidedContext {
    jvTestTmp: string
  }
}

// os.tmpdir()는 부를 때마다 TMPDIR(Windows는 TEMP/TMP)를 읽는다. GIT_CONFIG_*는 명령줄 -c와 같은 우선순위로 전역 설정을 덮는다
export function runEnv(dir: string, base: NodeJS.ProcessEnv): Record<string, string> {
  const n = Number(base.GIT_CONFIG_COUNT ?? 0)
  const i = Number.isInteger(n) && n > 0 ? n : 0
  return {
    TMPDIR: dir, TMP: dir, TEMP: dir,
    GIT_CONFIG_COUNT: String(i + 1),
    [`GIT_CONFIG_KEY_${i}`]: 'core.fsmonitor',
    [`GIT_CONFIG_VALUE_${i}`]: 'false',
  }
}

export function createRunDir(): { dir: string; remove: () => void } {
  const parent = tmpdir()
  const dir = mkdtempSync(join(parent, RUN_PREFIX))
  return {
    dir,
    remove() {
      // 만든 경로 그대로인지 한 번 더 본다. 다른 폴더는 지우지 않는다
      if (dirname(dir) !== parent || !basename(dir).startsWith(RUN_PREFIX) || basename(dir).length <= RUN_PREFIX.length) {
        throw new Error(`시험 임시 폴더가 아닌 경로는 지우지 않는다: ${dir}`)
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}
