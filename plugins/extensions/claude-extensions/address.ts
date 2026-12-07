// Адрес хаба задаёт человек, поэтому запрос по нему не должен вести на этот компьютер и в частную сеть (SSRF). Здесь отсекается то, что видно по самому адресу:
// имена только для своей сети и адреса-литералы. Имя из общей сети, которое DNS ведёт на частный адрес, плагину не видно: соединяется ядро, и его проверку включает `publicOnly` (net.ts).

export const LOCAL_ADDRESS = 'Адрес ведёт на этот компьютер или в частную сеть';

const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.intranet', '.corp'];

function privateV4(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return true;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
  return a === 203 && b === 0 && c === 113;
}

/** Из IPv6 открыт только общий диапазон 2000::/3 без туннелей и документации: всё прочее - свой компьютер, своя сеть или IPv4 внутри. */
function privateV6(address: string): boolean {
  const [first = '', second = ''] = address.split(':');
  const a = parseInt(first || '0', 16);
  const b = parseInt(second || '0', 16);
  if (a < 0x2000 || a >= 0x3fff || a === 0x2002) return true;
  return a === 0x2001 && (b === 0 || b === 0xdb8);
}

/** `hostname` - из `new URL(...)`: он уже приводит записи вроде `0x7f.1` и `2130706433` к `127.0.0.1`. */
export function hostProblem(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[')) return privateV6(host.slice(1, -1)) ? LOCAL_ADDRESS : null;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(host);
  if (v4) return privateV4(Number(v4[1]), Number(v4[2]), Number(v4[3])) ? LOCAL_ADDRESS : null;
  // Имя без точки (`localhost`, `intranet`) есть только в своей сети.
  if (!host.includes('.') || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return LOCAL_ADDRESS;
  return null;
}
