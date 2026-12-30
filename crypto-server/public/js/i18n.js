/* ===== ЯЗЫК ИНТЕРФЕЙСА =====
 * Исходные тексты — русские: в страницах, скриптах, ответах сервера и ленте
 * событий. Для другого языка их переводит браузер прямо перед показом, поэтому
 * остальной код о языках не знает, а у каждого игрока язык свой.
 *
 * Новый текст: просто пишем его по-русски и добавляем строку в lang-en.js.
 * Без строки в словаре он останется русским — ничего не сломается.
 *
 * Язык хранится в localStorage этого браузера. Смена языка перезагружает
 * страницу: раздел записан в адресе, вход сохраняется.
 */
const LANGS = { ru: 'Русский', en: 'English' };
const LANG = (() => {
  try { const saved = localStorage.getItem('lang'); if (Object.hasOwn(LANGS, saved)) return saved; } catch (_) {}
  return 'ru';
})();
const LOCALE = { ru: 'ru', en: 'en-GB' }[LANG]; // числа и даты

const tr = (() => {
  const dict = { en: typeof LANG_EN === 'object' ? LANG_EN : {} }[LANG];
  if (!dict) return text => text;

  const RU = /[А-Яа-яЁё]/;
  const exact = new Map();
  const patterns = [];
  const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [ru, translated] of Object.entries(dict)) {
    // {} — любая подстановка (сама переводится тоже), {n} — только число или дата
    const parts = ru.split(/(\{n?\})/);
    if (parts.length === 1) { exact.set(ru, translated); continue; }
    const literals = parts.filter((_, i) => i % 2 === 0);
    patterns.push({
      re: new RegExp('^' + parts.map(p => (p === '{}' ? '(.+?)' : p === '{n}' ? '([-+\\d.,/:\\s]+?)' : escape(p))).join('') + '$', 'su'),
      probe:  literals.reduce((a, b) => (b.length > a.length ? b : a)), // быстрая проверка до регулярки
      weight: literals.join('').length,
      translated,
    });
  }
  patterns.sort((a, b) => b.weight - a.weight); // сначала самые точные

  function lookup(text) {
    if (!RU.test(text)) return text;
    // Значки, скобки и двоеточия вокруг фразы в словаре не нужны: ищем и без них
    const [, before, core, after] = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su.exec(text);
    const variants = [['', text, '']];
    if (before) variants.push([before, core + after, '']);
    if (after)  variants.push(['', before + core, after]);
    if (before && after) variants.push([before, core, after]);

    for (const [a, middle, b] of variants) if (exact.has(middle)) return a + exact.get(middle) + b;
    for (const [a, middle, b] of variants) {
      const found = matchPattern(middle);
      if (found !== null) return a + found + b;
    }
    return text;
  }

  function matchPattern(text) {
    for (const p of patterns) {
      const m = text.includes(p.probe) && p.re.exec(text);
      if (!m) continue;
      let next = 1;
      return p.translated.replace(/\{(\d*)\}/g, (_, i) => lookup(m[i ? Number(i) : next++]));
    }
    return null;
  }

  const cache = new Map();
  return text => {
    if (!text || !RU.test(text)) return text;
    let result = cache.get(text);
    if (result === undefined) {
      const [, before, core, after] = /^(\s*)(.*?)(\s*)$/s.exec(text);
      result = before + lookup(core.replace(/[ \t\r\n]+/g, ' ')) + after;
      if (cache.size > 3000) cache.clear();
      cache.set(text, result);
    }
    return result;
  };
})();

(() => {
  document.documentElement.lang = LANG;

  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.lang-select').forEach(select => {
      select.replaceChildren(...Object.entries(LANGS).map(([code, name]) => new Option(name, code, false, code === LANG)));
      select.addEventListener('change', () => {
        try { localStorage.setItem('lang', select.value); } catch (_) {}
        location.reload();
      });
    });
  });

  if (LANG === 'ru') return;

  const ATTRS = ['placeholder', 'title', 'aria-label', 'data-label', 'label'];
  const SKIP  = new Set(['SCRIPT', 'STYLE', 'TEXTAREA']);

  function translateText(node) {
    if (SKIP.has(node.parentNode?.nodeName)) return;
    const text = tr(node.data);
    if (text !== node.data) node.data = text;
  }
  function translateAttr(el, name) {
    const value = el.getAttribute(name);
    const text  = value && tr(value);
    if (text !== value) el.setAttribute(name, text);
  }
  function translateTree(root) {
    if (root.nodeType === Node.TEXT_NODE) return translateText(root);
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = root; node; node = walker.nextNode()) {
      if (node.nodeType === Node.TEXT_NODE) translateText(node);
      else for (const name of ATTRS) if (node.hasAttribute(name)) translateAttr(node, name);
    }
  }

  // Срабатывает до отрисовки, поэтому русский текст на экране не мелькает
  new MutationObserver(records => {
    for (const r of records) {
      if (r.type === 'childList') r.addedNodes.forEach(translateTree);
      else if (r.type === 'attributes') translateAttr(r.target, r.attributeName);
      else translateText(r.target);
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });

  for (const name of ['alert', 'confirm', 'prompt']) {
    const native = window[name].bind(window);
    window[name] = (message, ...rest) => native(String(message ?? '').split('\n').map(tr).join('\n'), ...rest);
  }
})();
