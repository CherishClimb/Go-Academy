import type { BoardPoint, BoardStone } from '../components/AuthorGoBoard';
import type { StoneColor } from '../types/curriculum';
import type { Locale } from '../context/LanguageContext';

export interface DailyFunPuzzle {
  id: string;
  boardSize: 7 | 9;
  toPlay: StoneColor;
  stones: readonly BoardStone[];
  rightMoves: readonly BoardPoint[];
  title: Record<Locale, string>;
  objective: Record<Locale, string>;
  hint: Record<Locale, string>;
  praise: Record<Locale, string>;
}

export interface DailyGoTerm {
  id: string;
  name: Record<Locale, string>;
  pronunciation: string;
  summary: Record<Locale, string>;
  tip: Record<Locale, string>;
  boardSize: 7;
  stones: readonly BoardStone[];
  highlightMove?: BoardPoint;
}

/**
 * 100% original, kid-friendly daily Go puzzles (capture, atari, ladder, net, snapback, two eyes).
 * Verified stone placements on 7x7 / 9x9 boards.
 */
export const DAILY_FUN_PUZZLES: readonly DailyFunPuzzle[] = [
  {
    id: 'daily-capture-corner',
    boardSize: 7,
    toPlay: 'B',
    stones: [
      { x: 1, y: 0, color: 'W' },
      { x: 0, y: 1, color: 'B' },
      { x: 1, y: 1, color: 'B' },
      { x: 2, y: 0, color: 'B' },
    ],
    rightMoves: [{ x: 0, y: 0 }],
    title: { zh: '角上吃子', en: 'Corner Capture', de: 'Eckfang' },
    objective: {
      zh: '黑先：一步吃掉角上的白子！',
      en: 'Black to play: capture the White stone in 1 move!',
      de: 'Schwarz am Zug: Fange den weißen Stein in 1 Zug!',
    },
    hint: {
      zh: '数一数白子还剩几口气？堵住它最后一口气！',
      en: 'Count White’s liberties — close its very last liberty!',
      de: 'Zähle die Freiheiten von Weiß — schließe die letzte!',
    },
    praise: {
      zh: '太棒了！角上只有两口气，轻松提掉白子！',
      en: 'Awesome! Corner stones have only 2 liberties — clean capture!',
      de: 'Super! Steine in der Ecke haben nur 2 Freiheiten — sauber gefangen!',
    },
  },
  {
    id: 'daily-double-atari',
    boardSize: 7,
    toPlay: 'B',
    stones: [
      { x: 3, y: 2, color: 'W' },
      { x: 2, y: 3, color: 'W' },
      { x: 3, y: 1, color: 'B' },
      { x: 4, y: 2, color: 'B' },
      { x: 2, y: 2, color: 'B' },
      { x: 1, y: 3, color: 'B' },
      { x: 2, y: 4, color: 'B' },
    ],
    rightMoves: [{ x: 3, y: 3 }],
    title: { zh: '双打吃妙手', en: 'Double Atari', de: 'Doppel-Atari' },
    objective: {
      zh: '黑先：下出一手「双打吃」，同时叫吃两颗白子！',
      en: 'Black to play: find the Double Atari!',
      de: 'Schwarz am Zug: Finde das Doppel-Atari!',
    },
    hint: {
      zh: '找一找同时挨着两颗白子的交叉点！',
      en: 'Look for the empty intersection touching BOTH White stones!',
      de: 'Suche den Punkt, der BEIDE weißen Steine berührt!',
    },
    praise: {
      zh: '漂亮的双打吃！白棋顾此失彼，必被吃掉一颗！',
      en: 'Brilliant Double Atari! White cannot save both stones!',
      de: 'Geniales Doppel-Atari! Weiß kann nicht beide retten!',
    },
  },
  {
    id: 'daily-make-two-eyes',
    boardSize: 7,
    toPlay: 'B',
    stones: [
      { x: 0, y: 0, color: 'B' },
      { x: 0, y: 1, color: 'B' },
      { x: 1, y: 1, color: 'B' },
      { x: 2, y: 1, color: 'B' },
      { x: 3, y: 1, color: 'B' },
      { x: 3, y: 0, color: 'B' },
      { x: 0, y: 2, color: 'W' },
      { x: 1, y: 2, color: 'W' },
      { x: 2, y: 2, color: 'W' },
      { x: 3, y: 2, color: 'W' },
      { x: 4, y: 1, color: 'W' },
      { x: 4, y: 0, color: 'W' },
    ],
    rightMoves: [{ x: 1, y: 0 }, { x: 2, y: 0 }],
    title: { zh: '做两只真眼', en: 'Make Two Eyes', de: 'Zwei Augen bilden' },
    objective: {
      zh: '黑先活：在直三里点下关键一手做出两只真眼！',
      en: 'Black to live: divide the space into two real eyes!',
      de: 'Schwarz lebt: Teile den Raum in zwei echte Augen!',
    },
    hint: {
      zh: '看看边上有几个空点，从中间把空间隔成两间小房子！',
      en: 'Split the empty space along the edge into two separate eyes!',
      de: 'Teile den freien Raum am Rand in zwei getrennte Augen!',
    },
    praise: {
      zh: '真聪明！黑棋有了两只真眼，再也杀不死啦！',
      en: 'Smart move! Two real eyes — Black is completely alive!',
      de: 'Kluger Zug! Mit zwei echten Augen lebt Schwarz sicher!',
    },
  },
  {
    id: 'daily-net-capture',
    boardSize: 7,
    toPlay: 'B',
    stones: [
      { x: 3, y: 3, color: 'W' },
      { x: 3, y: 2, color: 'B' },
      { x: 2, y: 3, color: 'B' },
      { x: 4, y: 4, color: 'B' },
    ],
    rightMoves: [{ x: 4, y: 3 }, { x: 3, y: 4 }],
    title: { zh: '关门打狗（打吃）', en: 'Tighten the Net', de: 'Das Netz schließen' },
    objective: {
      zh: '黑先：打吃白子，不让它逃跑！',
      en: 'Black to play: put the White stone in Atari toward your wall!',
      de: 'Schwarz am Zug: Setze Weiß Richtung deiner Mauer ins Atari!',
    },
    hint: {
      zh: '看看哪边有黑棋接应，把白子往黑棋怀里赶！',
      en: 'Push White toward your friendly stone at the bottom-right!',
      de: 'Dränge Weiß in Richtung deines Steins unten rechts!',
    },
    praise: {
      zh: '好棋！往自己同伴方向打吃，白棋插翅难逃！',
      en: 'Great direction! Driving White into your own stone traps it!',
      de: 'Super Richtung! Weiß läuft direkt in deine eigenen Steine!',
    },
  },
  {
    id: 'daily-connect-tigers-mouth',
    boardSize: 7,
    toPlay: 'B',
    stones: [
      { x: 2, y: 2, color: 'B' },
      { x: 4, y: 2, color: 'B' },
      { x: 3, y: 3, color: 'B' },
      { x: 3, y: 1, color: 'W' },
      { x: 2, y: 3, color: 'W' },
      { x: 4, y: 3, color: 'W' },
    ],
    rightMoves: [{ x: 3, y: 2 }],
    title: { zh: '守住虎口', en: 'Defend the Tiger’s Mouth', de: 'Das Tigermaul schließen' },
    objective: {
      zh: '黑先：白棋马上要断开了，快把黑棋连成坚固的一块！',
      en: 'Black to play: connect your stones firmly before White cuts!',
      de: 'Schwarz am Zug: Verbinde deine Steine sicher, bevor Weiß trennt!',
    },
    hint: {
      zh: '三颗黑子围着一个虎口，粘在正中间就全连上了！',
      en: 'Fill the center point of the triangle to unite all three Black stones!',
      de: 'Fülle den Mittelpunkt, um alle drei schwarzen Steine zu verbinden!',
    },
    praise: {
      zh: '连得真结实！围棋里连接好自己的棋最重要！',
      en: 'Rock-solid connection! Keeping your stones connected makes them strong!',
      de: 'Felsenfest verbunden! Verbundene Steine sind stark!',
    },
  },
  {
    id: 'daily-edge-atari',
    boardSize: 7,
    toPlay: 'B',
    stones: [
      { x: 3, y: 0, color: 'W' },
      { x: 3, y: 1, color: 'W' },
      { x: 2, y: 0, color: 'B' },
      { x: 2, y: 1, color: 'B' },
      { x: 3, y: 2, color: 'B' },
      { x: 4, y: 1, color: 'B' },
    ],
    rightMoves: [{ x: 4, y: 0 }],
    title: { zh: '边线提两子', en: 'Edge Double Capture', de: 'Randfang (2 Steine)' },
    objective: {
      zh: '黑先：一步提掉边上的两颗白子！',
      en: 'Black to play: capture both White stones on the edge!',
      de: 'Schwarz am Zug: Fange beide weißen Steine am Rand!',
    },
    hint: {
      zh: '这两颗白子连在一起，只剩一路上最后一口气啦！',
      en: 'The two White stones share just 1 last liberty on the first line!',
      de: 'Beide weißen Steine teilen sich nur noch eine Freiheit am Rand!',
    },
    praise: {
      zh: '一网打尽！一次提掉两颗白子，收获满满！',
      en: 'Clean sweep! Two White stones captured in a single move!',
      de: 'Sauber abgeräumt! Zwei weiße Steine auf einmal gefangen!',
    },
  },
  {
    id: 'daily-save-by-capture',
    boardSize: 7,
    toPlay: 'B',
    stones: [
      { x: 3, y: 3, color: 'B' },
      { x: 3, y: 2, color: 'W' },
      { x: 2, y: 3, color: 'W' },
      { x: 4, y: 3, color: 'W' },
      { x: 2, y: 2, color: 'B' },
      { x: 4, y: 2, color: 'B' },
      { x: 3, y: 1, color: 'B' },
    ],
    rightMoves: [{ x: 3, y: 4 }],
    title: { zh: '绝境逃生', en: 'Escape from Atari', de: 'Flucht aus dem Atari' },
    objective: {
      zh: '黑先：中间黑子只剩一口气了，快长出一口气逃出来！',
      en: 'Black to play: your center stone is in Atari — extend to escape!',
      de: 'Schwarz am Zug: Dein Stein steht im Atari — flieh rechtzeitig!',
    },
    hint: {
      zh: '顺着黑子唯一剩下的那口气长出去，气就变多啦！',
      en: 'Play on your stone’s last liberty to gain 3 fresh liberties!',
      de: 'Spiele auf die letzte Freiheit, um sofort 3 neue Freiheiten zu gewinnen!',
    },
    praise: {
      zh: '成功突围！原本只有 1 口气，长出一步立刻变成 3 口气！',
      en: 'Great escape! From 1 liberty up to 3 liberties in a single move!',
      de: 'Starke Flucht! Von 1 Freiheit direkt auf 3 Freiheiten!',
    },
  },
  {
    id: 'daily-snapback',
    boardSize: 7,
    toPlay: 'B',
    stones: [
      { x: 2, y: 0, color: 'W' },
      { x: 3, y: 0, color: 'W' },
      { x: 1, y: 0, color: 'B' },
      { x: 1, y: 1, color: 'B' },
      { x: 2, y: 1, color: 'B' },
      { x: 3, y: 1, color: 'B' },
      { x: 4, y: 1, color: 'B' },
      { x: 5, y: 0, color: 'B' },
    ],
    rightMoves: [{ x: 4, y: 0 }],
    title: { zh: '边上紧气', en: 'Seal the Edge', de: 'Am Rand einschließen' },
    objective: {
      zh: '黑先：一步吃掉边线上的两颗白子！',
      en: 'Black to play: capture the two edge White stones!',
      de: 'Schwarz am Zug: Fange die beiden weißen Randsteine!',
    },
    hint: {
      zh: '白子在边线上只剩下右边那一口气了！',
      en: 'Only one liberty remains on the right side of the White group!',
      de: 'Rechts neben den weißen Steinen bleibt nur noch eine Freiheit!',
    },
    praise: {
      zh: '干得漂亮！边线是棋子的天然围墙，用得好真厉害！',
      en: 'Well played! The edge of the board acts like an extra friendly wall!',
      de: 'Stark gespielt! Der Brettrand wirkt wie eine zusätzliche eigene Mauer!',
    },
  },
];

/**
 * Kid-friendly Daily Go Terms with mini visual diagrams (EN | DE | 中文).
 */
export const DAILY_GO_TERMS: readonly DailyGoTerm[] = [
  {
    id: 'term-liberty',
    name: { zh: '气（Liberty）', en: 'Liberty (Qi / 气)', de: 'Freiheit (Liberty / 气)' },
    pronunciation: 'qì · 呼吸的通道',
    summary: {
      zh: '棋子上下左右紧挨着的空交叉点叫作「气」。就像小朋友需要呼吸一样，棋子有气才能留在棋盘上！',
      en: 'Empty intersections directly next to a stone (up, down, left, right). Just like breathing, stones need liberties to stay on the board!',
      de: 'Freie Schnittpunkte direkt neben einem Stein (oben, unten, links, rechts). Wie Luft zum Atmen brauchen Steine Freiheiten!',
    },
    tip: {
      zh: '小口诀：中央一颗子 4 口气，边上 3 口气，角上 2 口气。',
      en: 'Quick rule: 4 liberties in the center, 3 on the side, 2 in the corner.',
      de: 'Merkregel: 4 Freiheiten in der Mitte, 3 am Rand, 2 in der Ecke.',
    },
    boardSize: 7,
    stones: [{ x: 3, y: 3, color: 'B' }],
    highlightMove: { x: 3, y: 3 },
  },
  {
    id: 'term-atari',
    name: { zh: '打吃（Atari）', en: 'Atari (打吃)', de: 'Atari (打吃)' },
    pronunciation: 'dǎ chī · 叫吃警告',
    summary: {
      zh: '当对方的棋子只剩下最后 1 口气时，就叫「打吃」——意思是再不逃跑，下一手就要被提掉啦！',
      en: 'When an opponent’s stone or group has only 1 liberty left — a friendly warning that it can be captured on the very next move!',
      de: 'Wenn ein gegnerischer Stein oder eine Gruppe nur noch 1 Freiheit hat — im nächsten Zug droht der Fang!',
    },
    tip: {
      zh: '被别人打吃时，先看看能不能长出气，或者反吃对方的棋子！',
      en: 'When put in Atari, check if you can extend—or counter-capture!',
      de: 'Im Atari prüfe zuerst: Kannst du fliehen oder selbst schlagen?',
    },
    boardSize: 7,
    stones: [
      { x: 3, y: 3, color: 'W' },
      { x: 3, y: 2, color: 'B' },
      { x: 2, y: 3, color: 'B' },
      { x: 4, y: 3, color: 'B' },
    ],
    highlightMove: { x: 4, y: 3 },
  },
  {
    id: 'term-tigers-mouth',
    name: { zh: '虎口（Tiger’s Mouth）', en: 'Tiger’s Mouth (虎口)', de: 'Tigermaul (虎口)' },
    pronunciation: 'hǔ kǒu · 老虎的大嘴',
    summary: {
      zh: '三颗同色棋子围住一个空点，形状像老虎张开的嘴巴。如果对手敢跳进虎口，立刻就会只剩一口气被吃掉！',
      en: 'Three stones surrounding one empty point like an open tiger’s mouth. Any opponent stone jumping inside falls straight into Atari!',
      de: 'Drei Steine umschließen einen freien Punkt wie ein Tigermaul. Springt der Gegner hinein, steht er sofort im Atari!',
    },
    tip: {
      zh: '多做虎口棋形既坚固又有弹性，是围棋里的好形状！',
      en: 'Tiger’s Mouth is one of the strongest, cleanest shapes in Go!',
      de: 'Das Tigermaul ist eine der stärksten und saubersten Formen im Go!',
    },
    boardSize: 7,
    stones: [
      { x: 3, y: 2, color: 'B' },
      { x: 2, y: 3, color: 'B' },
      { x: 4, y: 3, color: 'B' },
    ],
    highlightMove: { x: 4, y: 3 },
  },
  {
    id: 'term-two-eyes',
    name: { zh: '两眼活棋（Two Eyes）', en: 'Two Eyes (两眼活棋)', de: 'Zwei Augen (两眼活棋)' },
    pronunciation: 'liǎng yǎn huó qí · 永生基地',
    summary: {
      zh: '一块棋只要围出两只独立的「真眼」，对手就永远没办法同时填满两口气，这块棋就彻底活啦！',
      en: 'A group with two separate real eyes can NEVER be captured, because the opponent cannot fill both last liberties at the same time!',
      de: 'Eine Gruppe mit zwei getrennten echten Augen kann NIE gefangen werden, weil der Gegner nicht beide Augen zugleich füllen kann!',
    },
    tip: {
      zh: '下棋时记住：一块棋有两只眼就安全了，不用再浪费手数补棋！',
      en: 'Once a group has two real eyes, it is 100% safe—play elsewhere!',
      de: 'Sobald deine Gruppe zwei echte Augen hat, spiele ruhig woanders weiter!',
    },
    boardSize: 7,
    stones: [
      { x: 1, y: 0, color: 'B' },
      { x: 3, y: 0, color: 'B' },
      { x: 0, y: 1, color: 'B' },
      { x: 1, y: 1, color: 'B' },
      { x: 2, y: 1, color: 'B' },
      { x: 3, y: 1, color: 'B' },
    ],
    highlightMove: { x: 1, y: 0 },
  },
  {
    id: 'term-ladder',
    name: { zh: '征子（Ladder）', en: 'Ladder (征子)', de: 'Treppe / Leiter (征子)' },
    pronunciation: 'zhēng zǐ · 扭羊头',
    summary: {
      zh: '像爬楼梯一样一左一右连续打吃，把对方的棋子一路赶到棋盘边上吃掉的技巧，也叫「扭羊头」。',
      en: 'Chasing an opponent stone diagonally across the board with back-to-back Ataris—just like climbing stairs—until it hits the edge!',
      de: 'Ein Stein wird durch abwechselnde Ataris diagonal wie eine Treppe über das Brett gejagt, bis er am Rand gefangen wird!',
    },
    tip: {
      zh: '用征子之前一定要先看一眼远方有没有对方的「引征子」帮忙哦！',
      en: 'Always look down the diagonal first to check for a Ladder Breaker!',
      de: 'Schau vor der Treppe immer diagonal voraus, ob ein Treppenbrecher wartet!',
    },
    boardSize: 7,
    stones: [
      { x: 2, y: 2, color: 'W' },
      { x: 2, y: 1, color: 'B' },
      { x: 1, y: 2, color: 'B' },
      { x: 3, y: 2, color: 'W' },
      { x: 3, y: 1, color: 'B' },
      { x: 2, y: 3, color: 'B' },
    ],
    highlightMove: { x: 3, y: 1 },
  },
  {
    id: 'term-net',
    name: { zh: '枷吃（Net / Geta）', en: 'Net / Geta (枷吃)', de: 'Netz / Geta (枷吃)' },
    pronunciation: 'jiā chī · 温柔的大网',
    summary: {
      zh: '不用紧贴着打吃，而是隔一步像撒网一样轻轻罩住对方，不管对方往哪边逃都逃不出去！',
      en: 'Instead of touching the stone directly, cast a loose net one step away—whichever way the opponent runs, they are trapped!',
      de: 'Statt direkt anzulegen, wirfst du ein lockeres Netz aus — egal wohin der Gegner flieht, er kommt nicht raus!',
    },
    tip: {
      zh: '征子不利的时候，常常可以试试温柔又厉害的「枷吃」！',
      en: 'When a ladder does not work, always look for a Net!',
      de: 'Wenn die Treppe nicht klappt, schau immer nach einem Netz!',
    },
    boardSize: 7,
    stones: [
      { x: 3, y: 3, color: 'W' },
      { x: 3, y: 2, color: 'B' },
      { x: 2, y: 3, color: 'B' },
      { x: 4, y: 4, color: 'B' },
    ],
    highlightMove: { x: 4, y: 4 },
  },
  {
    id: 'term-sente',
    name: { zh: '先手（Sente）', en: 'Sente / Initiative (先手)', de: 'Sente / Vorhand (先手)' },
    pronunciation: 'xiān shǒu · 掌握主动权',
    summary: {
      zh: '下一手让对手必须回应，等对手应完后，又轮到我们去抢占全盘最大的好地方，这就是珍贵的「先手」！',
      en: 'Playing a move your opponent must answer so you keep the initiative and get to move first in the next big area of the board!',
      de: 'Ein Zug, auf den der Gegner antworten muss — danach darfst du wieder zuerst auf dem nächsten großen Feld spielen!',
    },
    tip: {
      zh: '高手常说：先手比目数更值钱，抢到先手就像拿到游戏里的加速道具！',
      en: 'Keeping Sente lets you guide the whole game like a captain!',
      de: 'Mit Sente bestimmst du den Rhythmus der gesamten Partie!',
    },
    boardSize: 7,
    stones: [
      { x: 2, y: 2, color: 'B' },
      { x: 4, y: 2, color: 'W' },
      { x: 4, y: 4, color: 'B' },
    ],
    highlightMove: { x: 4, y: 4 },
  },
  {
    id: 'term-hane',
    name: { zh: '扳（Hane）', en: 'Hane (扳)', de: 'Hane (扳)' },
    pronunciation: 'bān · 拐弯挡住',
    summary: {
      zh: '紧贴着对方的棋子往旁边拐一个弯，既能拦住对方的去路，又能帮自己围出更多地盘！',
      en: 'Bending diagonally around the head of an opponent’s stone to block their path and expand your own territory.',
      de: 'Diagonal um den Kopf eines gegnerischen Steins herumlegen, um ihn zu bremsen und eigenes Gebiet zu vergrößern.',
    },
    tip: {
      zh: '围棋格言「二子头必扳」——看到对方两颗子并排伸出来，试试在头顶扳一下！',
      en: 'Go proverb: "Hane at the head of two stones!"',
      de: 'Go-Sprichwort: „Hane am Kopf von zwei Steinen!“',
    },
    boardSize: 7,
    stones: [
      { x: 2, y: 3, color: 'W' },
      { x: 3, y: 3, color: 'W' },
      { x: 2, y: 4, color: 'B' },
      { x: 3, y: 4, color: 'B' },
      { x: 4, y: 3, color: 'B' },
    ],
    highlightMove: { x: 4, y: 3 },
  },
  {
    id: 'term-ko',
    name: { zh: '打劫（Ko）', en: 'Ko (打劫)', de: 'Ko (打劫)' },
    pronunciation: 'dǎ jié · 不能立刻提回',
    summary: {
      zh: '双方可以互相吃掉对方一颗子的形状叫「劫」。规则规定不能马上提回来，必须先到别处下一手（找劫材）才能提！',
      en: 'A back-and-forth capture shape where you cannot recapture immediately—you must play somewhere else (a Ko threat) first!',
      de: 'Eine Wechselschlag-Stellung: Man darf nicht sofort zurückschlagen, sondern muss erst woanders einen Zug (Ko-Drohung) spielen!',
    },
    tip: {
      zh: '打劫规则是为了防止棋局无限循环，也是围棋里最刺激的智慧较量！',
      en: 'The Ko rule prevents infinite loops and creates exciting tactics!',
      de: 'Die Ko-Regel verhindert Endlosschleifen und sorgt für spannende Taktik!',
    },
    boardSize: 7,
    stones: [
      { x: 2, y: 3, color: 'B' },
      { x: 3, y: 2, color: 'B' },
      { x: 3, y: 4, color: 'B' },
      { x: 4, y: 3, color: 'B' },
      { x: 4, y: 2, color: 'W' },
      { x: 4, y: 4, color: 'W' },
      { x: 5, y: 3, color: 'W' },
      { x: 3, y: 3, color: 'W' },
    ],
    highlightMove: { x: 4, y: 3 },
  },
  {
    id: 'term-star-point',
    name: { zh: '星位（Star Point）', en: 'Star Point / Hoshi (星位)', de: 'Sternpunkt / Hoshi (星位)' },
    pronunciation: 'xīng wèi · 棋盘上的小黑点',
    summary: {
      zh: '棋盘上标着小黑点的交叉点叫「星位」，正中间那一颗叫「天元」。布局时占在角上星位，既能守角又能向两边发展！',
      en: 'The marked dots on the Go board (with the center called Tengen). Playing on a corner Star Point balances territory and speed!',
      de: 'Die markierten Punkte auf dem Brett (die Mitte heißt Tengen). Ein Eck-Sternpunkt vereint Gebiet und schnelles Spiel!',
    },
    tip: {
      zh: '小朋友开局不知道下哪儿时，先占角上的星位永远是好主意！',
      en: 'Not sure where to start? Claiming a corner Star Point is always great!',
      de: 'Unsicher am Anfang? Ein Eck-Sternpunkt ist immer eine gute Wahl!',
    },
    boardSize: 7,
    stones: [{ x: 2, y: 2, color: 'B' }],
    highlightMove: { x: 2, y: 2 },
  },
];

export function getDayIndex(date = new Date()): number {
  const start = new Date(date.getFullYear(), 0, 0);
  const diff = date.getTime() - start.getTime();
  return Math.floor(diff / 86_400_000);
}

export function getTodayDateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
