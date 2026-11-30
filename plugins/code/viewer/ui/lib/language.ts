// Язык подсветки по имени файла: как `detectLanguage` ai-cyborg (`src/renderer/viewer.ts`): сначала точное имя (`Dockerfile`), затем расширение; не нашли - обычный текст.

export interface LanguageInfo {
  readonly id: string;
  readonly filenames?: readonly string[];
  readonly extensions?: readonly string[];
}

export function languageOf(languages: readonly LanguageInfo[], path: string): string {
  const name = (path.slice(path.lastIndexOf('/') + 1) || path).toLowerCase();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  const found = languages.find((l) => l.filenames?.some((f) => f.toLowerCase() === name) || (ext !== '' && l.extensions?.includes(ext)));
  return found?.id ?? 'plaintext';
}
