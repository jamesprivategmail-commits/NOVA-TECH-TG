const crypto = require('crypto');

if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
}

module.exports = {
  JWT_SECRET: process.env.JWT_SECRET
};
