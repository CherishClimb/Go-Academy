/**
 * Import errors are written in English next to the check that raises them. Teachers see them in
 * their own language: known messages are translated, others get a general heading.
 */
type Translation = [pattern: RegExp, zh: string, de: string];

const TRANSLATIONS: Translation[] = [
  [/^No valid SGF game tree found in file\.$/, '文件里没有有效的 SGF 内容。', 'Die Datei enthält kein gültiges SGF.'],
  [/^No problems found in file\.$/, '文件里没有题目。', 'Die Datei enthält keine Aufgaben.'],
  [/^Not a valid SGF variation\.$/, '不是有效的 SGF 分支', 'keine gültige SGF-Variante'],
  [/^The position has no stones\.$|^the position has no stones$/, '棋盘上没有棋子', 'Stellung ohne Steine'],
  [/^board size (.+) is not supported \(9, 13 or 19\)$/, '不支持的棋盘大小 $1（只支持 9、13、19 路）', 'Brettgröße $1 wird nicht unterstützt (nur 9, 13 oder 19)'],
  [/^(.+) must be B or W$/, '$1 只能是 B 或 W', '$1 muss B oder W sein'],
  [/^stone \((.+)\) is outside the board$/, '棋子 ($1) 在棋盘外', 'Stein ($1) liegt außerhalb des Bretts'],
  [/^two stones on \((.+)\)$/, '($1) 上有两颗棋子', 'zwei Steine auf ($1)'],
  [/^this ID appears twice in the file$/, '编号在文件里重复', 'ID kommt doppelt vor'],
  [/^This file contains no problems\.$|^The file contains no puzzles\.$/, '文件里没有题目。', 'Die Datei enthält keine Aufgaben.'],
  [/^No problem in this file has a confirmed answer\.$/, '文件里没有一道题有已确认的正解。', 'Keine Aufgabe in dieser Datei hat eine bestätigte Lösung.'],
  [/^not a problem object$/, '不是题目数据', 'kein Aufgaben-Objekt'],
  [/^blackStones and whiteStones are missing$|^stones are missing$/, '缺少棋子数据', 'Steine fehlen'],
  [/^a stone is not an \[x, y\] pair$/, '棋子坐标不是 [x, y]', 'eine Steinkoordinate ist kein Paar [x, y]'],
  [/^Invalid collection JSON|^Unsupported JSON format/, '这不是题包或进度存档的 JSON 文件。', 'Diese JSON-Datei ist weder ein Aufgabenpaket noch ein Fortschritts-Export.'],
  [/duplicate ID "(.+)"$/, '编号 $1 重复', 'ID $1 kommt doppelt vor'],
];

const messageOf = (issue: unknown): string =>
  issue instanceof Error ? issue.message : typeof issue === 'string' ? issue : 'invalid';

/** The translation of a message raised by the import checks; null for any other error. */
export function knownIssueText(issue: unknown, locale: 'zh' | 'en' | 'de'): string | null {
  const text = messageOf(issue);
  const nested = /^No usable problem in this file\. Entry (\d+): (.+)\.$/s.exec(text);
  if (nested) {
    const reason = importIssueText(nested[2], locale);
    return locale === 'en' ? text : locale === 'zh'
      ? `文件里没有可用的题目。第 ${nested[1]} 题：${reason}。`
      : `Die Datei enthält keine brauchbare Aufgabe. Nr. ${nested[1]}: ${reason}.`;
  }
  for (const [pattern, zh, de] of TRANSLATIONS) {
    const match = pattern.exec(text);
    if (match) return locale === 'en' ? text : (locale === 'zh' ? zh : de).replace('$1', match[1] ?? '');
  }
  return null;
}

export function importIssueText(issue: unknown, locale: 'zh' | 'en' | 'de'): string {
  const text = messageOf(issue);
  const known = knownIssueText(issue, locale);
  if (known !== null || locale === 'en') return known ?? text;
  return locale === 'zh' ? `数据格式有误（${text}）` : `fehlerhafte Daten (${text})`;
}
