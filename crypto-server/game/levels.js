/* ===== УРОВЕНЬ ЦЕНЫ =====
 * Цену тянет не к самой базовой цене, а к уровню, который время от времени
 * меняется: несколько часов цена держится около одного значения, потом уходит
 * к другому. Без этого график любой монеты — дрожь вокруг одной прямой.
 *
 * Уровень хранится в db.prices.level как отклонение от базовой цены в
 * логарифмах: { x — где он сейчас, target — куда идёт, pace — как быстро,
 * left — сколько тиков до следующей смены, past — прошлые уровни }. Если админ сменит базовую цену,
 * уровень сдвинется вместе с ней.
 *
 * Игрокам уровень не показываем: по нему видно, куда пойдёт цена.
 */
const PERIOD = [1440, 5040];   // тиков между сменами: 2–7 часов при тике 5 секунд
const PACE   = [0.003, 0.015]; // доля оставшегося пути за тик: иногда рывок, иногда плавный ход
const MIN_STEP = 0.35;         // новый уровень не ближе этой доли размаха, иначе смена незаметна
const PAST_KEPT = 2;           // сколько прошлых уровней помним
const PAST_STEP = 0.2;         // и насколько далеко от них держимся: иначе цена то и дело возвращалась бы на старое место
const MAX_SWING = 3;

const between = ([min, max]) => min + Math.random() * (max - min);

// Размах: 0.45 — уровень ходит от базовой цены / 1.45 до базовой × 1.45.
// Пока админ его не задал, он зависит от волатильности монеты
const swingOf = doc => doc.swing ?? Math.min(2, (doc.vol || 0.04) * 15);

// Текущий уровень в деньгах; без уровня — сама базовая цена
const levelOf = doc => (doc.basePrice || doc.price) * Math.exp(doc.level?.x || 0);

// Уровень на следующий тик
function nextLevel(doc) {
  const range = Math.log1p(swingOf(doc));
  if (!doc.level) { // начинаем с нынешней цены, чтобы график не дёрнулся
    const x = Math.max(-range, Math.min(range, Math.log(doc.price / (doc.basePrice || doc.price))));
    return { x, target: x, pace: between(PACE), left: Math.round(between([0, PERIOD[1]])) };
  }
  let { x, target, pace, left, past = [] } = doc.level;
  if (--left <= 0 || Math.abs(target) > range) {
    const from = Math.max(-range, Math.min(range, target));
    // Запреты вместе закрывают не больше трёх четвертей размаха, поэтому место найдётся всегда
    const near = (level, step) => Math.abs(target - level) < range * step;
    const old  = past;
    past = [from, ...past].slice(0, PAST_KEPT);
    do target = between([-range, range]); while (near(from, MIN_STEP) || old.some(level => near(level, PAST_STEP)));
    pace = between(PACE);
    left = Math.round(between(PERIOD));
  }
  return { x: x + (target - x) * pace, target, pace, left, past };
}

module.exports = { swingOf, levelOf, nextLevel, MAX_SWING };
