/* Общее для рецептов ресурсов (production.js) и услуг (services.js) */
const { db } = require('../db');

const MAX_INPUTS = 10; // видов сырья в одном рецепте

function cleanTicker(value) { return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8); }

function numberFrom(value, min, max, label) {
  const n = Number(value);
  if (value === '' || value == null || !(n >= min && n <= max)) throw new Error(`Неверное значение: ${label}`);
  return n;
}

// [{ coin: 'IRON', amount: 1.5 }, …] → { IRON: 1.5 }. self — ресурс, который по рецепту делают
async function readInputs(list, self = null) {
  const inputs = {};
  const rows = Array.isArray(list) ? list : [];
  if (rows.length > MAX_INPUTS) throw new Error(`Видов сырья может быть не больше ${MAX_INPUTS}`);
  for (const { coin, amount } of rows) {
    const input = cleanTicker(coin);
    if (!input) throw new Error('Выбери сырьё в каждой строке');
    if (inputs[input]) throw new Error(`Сырьё ${input} указано дважды`);
    if (input === self) throw new Error('Ресурс не может быть сырьём для самого себя');
    if (!(await db.prices.findOne({ coin: input })) || await db.companies.findOne({ ticker: input }))
      throw new Error(`Сырья ${input} нет на рынке`);
    inputs[input] = numberFrom(amount, 0.0001, 1e6, 'сырьё на единицу');
  }
  return inputs;
}

module.exports = { cleanTicker, numberFrom, readInputs };
