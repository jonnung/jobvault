// 작업 프로세스마다 시험 파일보다 먼저 돈다. 이 실행의 임시 폴더와 git 설정을 환경에 둔다
import { inject } from 'vitest'
import { runEnv } from './tmpRun.ts'

const dir = inject('jvTestTmp')
if (process.env.TMPDIR !== dir) Object.assign(process.env, runEnv(dir, process.env))
