// Порт `OsFs` поверх настоящего диска для тестов модулей без ядра: запись атомарна, как `writeText` ядра.
import fs from 'node:fs';

export const nodeFs = {
  readText: async (file: string): Promise<string> => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw Object.assign(new Error(`нет файла ${file}`), { code: 'NotFound' });
      throw error;
    }
  },
  writeText: async (file: string, text: string): Promise<void> => {
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
  },
  mkdir: async (dir: string): Promise<void> => void fs.mkdirSync(dir, { recursive: true }),
};
