import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['web/dist/', 'work/', 'output/', 'node_modules/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.node },
    rules: {
      eqeqeq: 'error',
      'no-shadow': 'error',
      'no-use-before-define': ['error', { functions: false, variables: false }],
      'no-var': 'error',
      'object-shorthand': 'error',
      'prefer-const': 'error',
      'prefer-template': 'error',
      'no-unused-vars': ['error', { caughtErrors: 'all' }],
      'no-control-regex': 'off', // names and PDF text are cleaned of control characters on purpose
    },
  },
  { files: ['app/ui/**'], languageOptions: { globals: globals.browser } },
];
