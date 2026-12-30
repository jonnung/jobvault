// vitest 실행 전체에 한 번 돈다. 임시 폴더를 만들고, 모든 시험 파일이 끝난 뒤(실패해도) 지운다
import type { TestProject } from 'vitest/node'
import { createRunDir, runEnv } from './tmpRun.ts'

export default function setup(project: TestProject) {
  const run = createRunDir()
  const env = runEnv(run.dir, process.env)
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
  // 이후에 뜨는 작업 프로세스가 물려받게 하고, 작업 프로세스 안에서는 setupFiles가 한 번 더 맞춘다
  Object.assign(process.env, env)
  project.provide('jvTestTmp', run.dir)
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    run.remove()
  }
}
