// Пакеты ядра, которые нужны репозиторию: пока их нет в реестре npm, `harness:link` ставит ссылки на клон ядра,
// а `harness:pack` репетирует переход на пакеты - ставит их из tarball, собранных `npm pack`.

export const HARNESS_PACKAGES: readonly { readonly name: string; readonly dir: string }[] = [
  { name: '@cyborg-harness/contracts', dir: 'contracts' },
  { name: '@cyborg-harness/core', dir: 'core' },
  { name: '@cyborg-harness/electron', dir: 'electron' },
  { name: '@cyborg-harness/testing', dir: 'testing' },
  { name: 'cyborg-plugin', dir: 'tools/cyborg-plugin' },
];

export interface PackageMeta {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly license?: string;
  readonly publishConfig?: { readonly access?: string };
}

/** Что мешает заменить ссылки версиями из npm: решения и работа на стороне ядра. */
export function publicationNotes(manifests: readonly PackageMeta[]): string[] {
  return manifests.flatMap((m) => [
    ...(m.private ? [`${m.name}: "private": true - в реестр не выйдет, пока ядро это не изменит`] : []),
    ...(m.publishConfig?.access === 'restricted' ? [`${m.name}: access "restricted" - установке и CI нужен токен npm`] : []),
    ...(m.license === undefined || m.license === 'UNLICENSED' ? [`${m.name}: лицензия не выбрана`] : []),
  ]);
}

/** package.json репозитория, в котором пакеты ядра стоят из tarball; `overrides` - чтобы их взяли и вложенные зависимости. */
export function withTarballs(manifest: Readonly<Record<string, unknown>>, tarballs: Readonly<Record<string, string>>): Record<string, unknown> {
  const names = Object.keys(tarballs);
  return {
    ...manifest,
    devDependencies: { ...(manifest.devDependencies as Record<string, string> | undefined), ...Object.fromEntries(names.map((name) => [name, `file:${tarballs[name]!}`])) },
    overrides: { ...(manifest.overrides as Record<string, string> | undefined), ...Object.fromEntries(names.map((name) => [name, `$${name}`])) },
  };
}
