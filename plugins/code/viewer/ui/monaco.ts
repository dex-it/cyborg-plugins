// Monaco отдельным файлом поставки (`ui/monaco.js` и `ui/monaco.css`): его грузит `lib/monaco-load.ts`, когда понадобился редактор.
export { monacoCode, monacoEditor } from './lib/monaco-adapter.ts';
