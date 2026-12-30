import { defineConfig } from 'vitest/config'

// 테스트는 저장소 뿌리에서 돈다(화면 빌드 설정의 root와 따로)
// 시험이 쓰는 임시 폴더는 실행마다 하나로 모으고 끝나면 지운다(test/helpers/tmpRun.ts)
export default defineConfig({
  test: {
    root: '.',
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/helpers/globalSetup.ts'],
    setupFiles: ['test/helpers/setupTmp.ts'],
  },
})
