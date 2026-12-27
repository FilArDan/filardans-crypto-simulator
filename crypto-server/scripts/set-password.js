require('dotenv').config();
const fs = require('fs');
const bcrypt = require('bcryptjs');
const { MongoClient } = require('mongodb');
(async () => {
  const username = process.argv[2];
  const password = fs.readFileSync(0, 'utf8');
  const client = await MongoClient.connect(process.env.MONGODB_URI);
  try {
    const db = client.db(process.env.MONGODB_DB_NAME || 'mothership_crypto');
    const r = await db.collection('users').updateOne(
      { username }, { $set: { passwordHash: bcrypt.hashSync(password, 10) } });
    if (!r.matchedCount) { console.error('Аккаунт не найден: ' + username); process.exitCode = 1; return; }
    await db.collection('sessions').deleteMany({}); // все входят заново
    console.log('Пароль изменён: ' + username + '. Все сеансы завершены.');
  } finally { await client.close(); }
})().catch(e => { console.error(e.message); process.exitCode = 1; });
