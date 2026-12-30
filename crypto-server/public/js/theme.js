// Тема страницы, общая для игры и админки. Подключается в <head>: сохранённая
// тема ставится до отрисовки, иначе светлая мигала бы сначала тёмной.
// theme-color — цвет верхней полосы браузера и окна установленной игры,
// совпадает с --bg в style.css.
const pageTheme = () => document.documentElement.getAttribute('data-theme');
function setPageTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#0b0d10' : '#ffffff';
}
try { if (localStorage.getItem('theme') === 'light') setPageTheme('light'); } catch (_) {}
