/* ===== ВСЕ ЗАПРОСЫ /api =====
 * Каждый файл отвечает за свой раздел игры; сами правила — в game/.
 * Вход и регистрация (/auth) — в auth.js, их подключает server.js.
 */
const express = require('express');
const router  = express.Router();

for (const section of [
  'market', 'trade', 'bank', 'companies', 'tokens', 'dex', 'profile', 'notifications',
  'admin/players', 'admin/bots', 'admin/coins', 'admin/companies', 'admin/unions', 'admin/dex', 'admin/control',
]) router.use(require(`./${section}`));

module.exports = router;
