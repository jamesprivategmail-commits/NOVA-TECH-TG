import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'android/**/*', 'public/js/socket.io.esm.min.js']
  },
  firebaseRulesPlugin.configs['flat/recommended']
];
