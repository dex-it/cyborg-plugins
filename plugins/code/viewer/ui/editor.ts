import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';

// Вид `editor` (окно `cyborg.editor`) - тот же модуль, что и `main`: Monaco весит мегабайты, и вторая копия в поставке ни к чему. Каждому виду манифеста нужен свой файл,
// поэтому здесь только загрузка `main.js` по адресу рядом (не по литералу: сборка не должна вшить Monaco во второй раз) и вызов его `mount`; в `main` вид выбирается по `ctx.view`.
export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  let inner: Disposable | undefined;
  let gone = false;
  const address = new URL('./main.js', import.meta.url).href;
  import(address).then(
    (module: UiModule<HTMLElement>) => {
      if (!gone) inner = module.mount(root, ctx);
    },
    (error: unknown) => {
      root.textContent = `Редактор не загружен: ${error instanceof Error ? error.message : String(error)}`;
    },
  );
  return {
    dispose() {
      gone = true;
      inner?.dispose();
    },
  };
}

mount satisfies UiModule<HTMLElement>['mount'];
