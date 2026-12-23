// Monaco по требованию (в ai-cyborg - `loadMonaco` при первом файле): он весит мегабайты, и вид без открытого файла не должен тратить на него старт и память.
// Адрес считается от модуля, а не литералом импорта: сборка не должна вшить Monaco в вид.

export type Monaco = typeof import('../monaco.ts');

let loading: Promise<Monaco> | undefined;

export function loadMonaco(root: HTMLElement): Promise<Monaco> {
  loading ??= (async () => {
    const sheet = document.createElement('link');
    sheet.rel = 'stylesheet';
    sheet.href = new URL('./monaco.css', import.meta.url).href;
    // Редактор меряет строки при создании: до загрузки таблицы разметка вышла бы неверной.
    const styled = new Promise<void>((resolve, reject) => {
      sheet.onload = () => resolve();
      sheet.onerror = () => reject(new Error('стили редактора не загружены'));
    });
    root.append(sheet);
    const [module] = await Promise.all([import(new URL('./monaco.js', import.meta.url).href) as Promise<Monaco>, styled]);
    return module;
  })();
  return loading;
}
