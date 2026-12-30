import {base, mergeConfigs, node} from '@mbrevda/tooling-configs/oxlint'

export default mergeConfigs(base, node, {
  globals: {
    HTMLElement: 'readonly',
    clearInterval: 'readonly',
    customElements: 'readonly',
    document: 'readonly',
    setInterval: 'readonly',
    window: 'readonly',
  },
  ignorePatterns: ['dist/**', 'node_modules/**'],
  overrides: [
    {files: ['src/build.ts'], rules: {'node/no-top-level-await': 'off'}},
  ],
  rules: {'eslint/no-void': 'off'},
})
