// Re-export embedded SQLite data module as the default database interface
const store = require('./firebase');

module.exports = {
  ...store,
  query: async () => ({ rows: [] })
};
