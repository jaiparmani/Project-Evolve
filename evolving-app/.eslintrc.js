// Root ESLint configuration (ESLint 8 classic config, ESM because package.json has "type": "module").
// CommonJS consumers can rename this file to .eslintrc.cjs and swap `export default` for `module.exports`.
import js from '@eslint/js';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';

export default {
  root: true,
  env: {
    node: true,
    es2022: true,
    jest: false,
  },
  ignorePatterns: ['node_modules/', 'dist/', 'coverage/', '*.min.js'],
  parser: tsParser,
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
    tsconfigRootDir: process.cwd(),
  },
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  settings: {
    node: {
      tryExtensions: ['.js', '.ts', '.json', '.node'],
    },
  },
  rules: {
    // Baseline rules from eslint:recommended stay on; project-specific tweaks below.
    ...js.configs.recommended.rules,
    'no-console': 'off',
    'no-unused-vars': 'off',
    '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    '@typescript-eslint/no-explicit-any': 'warn',
    '@typescript-eslint/explicit-module-boundary-types': 'off',
    eqeqeq: ['error', 'smart'],
    'no-var': 'error',
    'prefer-const': 'warn',
  },
  overrides: [
    {
      files: ['**/*.ts'],
      rules: {
        '@typescript-eslint/no-non-null-assertion': 'warn',
      },
    },
    {
      files: ['test/**/*.js', '**/*.test.js'],
      env: {
        node: true,
      },
      rules: {
        '@typescript-eslint/no-var-requires': 'off',
      },
    },
    {
      files: ['*.config.js', '.eslintrc.js'],
      rules: {
        '@typescript-eslint/no-require-imports': 'off',
      },
    },
  ],
};
