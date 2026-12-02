/**
 * Read the caller userId from the `x-dev-user-id` header, defaulting to `dev_user_001`.
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
function getUserId(req) {
  return String(req.headers['x-dev-user-id'] || 'dev_user_001').slice(0, 64);
}

module.exports = { getUserId };
