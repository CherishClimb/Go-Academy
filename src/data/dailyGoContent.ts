import type { BoardPoint, BoardStone } from '../components/AuthorGoBoard';
import type { Locale } from '../context/LanguageContext';

export interface DailyGoTerm {
  id: string;
  name: Record<Locale, string>;
  pronunciation: string;
  summary: Record<Locale, string>;
  tip: Record<Locale, string>;
  boardSize: 7 | 9;
  stones: readonly BoardStone[];
  highlightMove?: BoardPoint;
}

export interface DailyGoStory {
  id: string;
  title: Record<Locale, string>;
  era: Record<Locale, string>;
  body: Record<Locale, string>;
  takeaway: Record<Locale, string>;
}

/**
 * Built-in classic Go Terms with Go-engine-verified diagrams (tested in tests/dailyGoContent.test.ts).
 * Teachers can also add their own custom terms in academyConfig/homeHub.
 */
export const DAILY_GO_TERMS: readonly DailyGoTerm[] = [
  {
    id: 'term-liberty',
    name: { zh: '气（Liberty）', en: 'Liberty (Qi / 气)', de: 'Freiheit (Liberty / 气)' },
    pronunciation: 'qì · 棋子的呼吸口',
    summary: {
      zh: '棋子上下左右紧挨着的空交叉点叫作「气」。就像人需要呼吸一样，棋子有气才能留在棋盘上。',
      en: 'Empty intersections directly adjacent (up, down, left, right) to a stone. Just like breathing, stones need liberties to stay on the board.',
      de: 'Freie Schnittpunkte direkt neben einem Stein (oben, unten, links, rechts). Wie Luft zum Atmen brauchen Steine Freiheiten.',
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
    pronunciation: 'dǎ chī · 只剩最后一口气',
    summary: {
      zh: '当对方一颗或一串棋子只剩下最后 1 口气时，就叫「打吃」——如果对方不逃跑，下一手就可以把它提掉。',
      en: 'When an opponent stone or group has only 1 liberty left — if they do not save it, you can capture it on the next move.',
      de: 'Wenn ein gegnerischer Stein oder eine Gruppe nur noch 1 Freiheit hat — rettet der Gegner sie nicht, kannst du sie im nächsten Zug fangen.',
    },
    tip: {
      zh: '被别人打吃时，先看看能不能长出气，或者反过来吃掉对方的棋子！',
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
    pronunciation: 'hǔ kǒu · 坚固的好形状',
    summary: {
      zh: '三颗同色棋子围住一个空点，形状像老虎张开的嘴。对手如果跳进虎口，立刻就会只剩一口气被吃掉。',
      en: 'Three stones surrounding one empty point like an open tiger’s mouth. If the opponent jumps inside, their stone immediately falls into Atari.',
      de: 'Drei Steine umschließen einen freien Punkt wie ein Tigermaul. Springt der Gegner hinein, steht er sofort im Atari.',
    },
    tip: {
      zh: '虎口既结实又有弹性，是围棋里最经典的好棋形之一。',
      en: 'Tiger’s Mouth is one of the strongest, cleanest shapes in Go.',
      de: 'Das Tigermaul ist eine der stärksten und saubersten Formen im Go.',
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
    pronunciation: 'liǎng yǎn huó qí · 永远吃不掉',
    summary: {
      zh: '一块棋只要围出两只独立的「真眼」（图中左上角两个空点），对手无法同时填满两口气，这块棋就彻底活了。',
      en: 'A group with two separate real eyes (the two empty corner points here) can never be captured, because the opponent cannot fill both at once.',
      de: 'Eine Gruppe mit zwei getrennten echten Augen kann nie gefangen werden, weil der Gegner nicht beide gleichzeitig füllen kann.',
    },
    tip: {
      zh: '一块棋已经做出两只真眼就彻底安全，可以放心去抢全盘其他大场！',
      en: 'Once your group has two real eyes, it is 100% alive—play elsewhere!',
      de: 'Sobald deine Gruppe zwei echte Augen hat, kannst du woanders weiterspielen!',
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
      zh: '像爬楼梯一样一左一右连续打吃，把对方棋子一路赶到棋盘边上吃掉的技巧，也常叫作「扭羊头」。',
      en: 'Chasing an opponent stone diagonally across the board with alternating Ataris—like climbing stairs—until it reaches the edge.',
      de: 'Ein Stein wird durch abwechselnde Ataris diagonal wie eine Treppe über das Brett gejagt, bis er am Rand gefangen wird.',
    },
    tip: {
      zh: '用征子之前一定要先顺着斜线往远处看，确认路上没有对方的「引征子」！',
      en: 'Always read along the diagonal first to check for a Ladder Breaker!',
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
      zh: '不用紧贴着打吃，而是隔一步像撒网一样轻轻罩住对方（图中带圆圈的黑子），无论白子往哪边逃都会被拦住。',
      en: 'Instead of touching the stone directly, cast a loose net one step away (marked Black stone)—whichever way White runs, it is trapped.',
      de: 'Statt direkt anzulegen, wirfst du ein lockeres Netz aus (markierter schwarzer Stein) — egal wohin Weiß flieht, es kommt nicht raus.',
    },
    tip: {
      zh: '当征子不利时，常常可以找一找有没有漂亮的「枷吃」！',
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
    id: 'term-hane',
    name: { zh: '扳（Hane）', en: 'Hane (扳)', de: 'Hane (扳)' },
    pronunciation: 'bān · 二子头必扳',
    summary: {
      zh: '紧贴着对方棋子的头部往旁边拐一个弯，既能拦住对方伸展，又能扩大自己的势力范围。',
      en: 'Bending diagonally around the head of an opponent’s stones to stop their push and expand your own territory.',
      de: 'Diagonal um den Kopf gegnerischer Steine herumlegen, um sie zu bremsen und eigenes Gebiet zu vergrößern.',
    },
    tip: {
      zh: '围棋格言「二子头必扳」——看到对方两颗子并排伸出来，常常要在头顶扳住！',
      en: 'Classic Go proverb: "Hane at the head of two stones!"',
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
      zh: '图中黑方带圆圈的子只剩左面一口气，白棋提掉它后，黑棋不能马上提回，必须先在别处下一手（找劫材）才能提。',
      en: 'Here the marked Black stone has 1 liberty on its left. After White captures it, Black cannot recapture immediately and must play a Ko threat elsewhere first.',
      de: 'Hier hat der markierte schwarze Stein links 1 Freiheit. Schlägt Weiß ihn, darf Schwarz nicht sofort zurückschlagen, sondern muss erst eine Ko-Drohung spielen.',
    },
    tip: {
      zh: '打劫规则防止了棋局无限来回重复，也是围棋中充满智慧的全局较量。',
      en: 'The Ko rule prevents endless loops and turns a local fight into a whole-board battle.',
      de: 'Die Ko-Regel verhindert Endlosschleifen und macht den Kampf zu einer Ganzbrett-Aufgabe.',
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
    ],
    highlightMove: { x: 4, y: 3 },
  },
  {
    id: 'term-star-point',
    name: { zh: '星位（Star Point）', en: 'Star Point / Hoshi (星位)', de: 'Sternpunkt / Hoshi (星位)' },
    pronunciation: 'xīng wèi · 棋盘上的小黑点',
    summary: {
      zh: '棋盘上标着小黑点的交叉点叫「星位」，正中央那一颗叫「天元」。布局占在角上星位，既能发展边空又速度快。',
      en: 'The marked dots on the Go board (with the center called Tengen). Opening on a corner Star Point balances speed and influence.',
      de: 'Die markierten Punkte auf dem Brett (die Mitte heißt Tengen). Ein Eck-Sternpunkt verbindet Tempo und Einfluss.',
    },
    tip: {
      zh: '刚开局不知道下哪儿时，先占住角上的星位永远是个稳健的好选择！',
      en: 'Not sure where to open? Claiming a corner Star Point is always a great move!',
      de: 'Unsicher beim ersten Zug? Ein Eck-Sternpunkt ist immer eine gute Wahl!',
    },
    boardSize: 9,
    stones: [{ x: 6, y: 2, color: 'B' }],
    highlightMove: { x: 6, y: 2 },
  },
  {
    id: 'term-sente',
    name: { zh: '先手（Sente）', en: 'Sente / Initiative (先手)', de: 'Sente / Vorhand (先手)' },
    pronunciation: 'xiān shǒu · 掌握主动权',
    summary: {
      zh: '下一手让对手不得不回应，等对手应完后，又轮到我们去抢占全盘最大的好地方，这就是珍贵的「先手」。',
      en: 'Playing a move your opponent must answer, so you keep the initiative and move first in the next big area of the board.',
      de: 'Ein Zug, auf den der Gegner antworten muss — danach darfst du wieder zuerst auf dem nächsten großen Feld spielen.',
    },
    tip: {
      zh: '围棋里常说「先手便宜」，学会抢先手，整盘棋的节奏就掌握在你手里！',
      en: 'Keeping Sente lets you steer the rhythm of the entire game!',
      de: 'Mit Sente bestimmst du den Rhythmus der gesamten Partie!',
    },
    boardSize: 9,
    stones: [
      { x: 2, y: 2, color: 'B' },
      { x: 6, y: 6, color: 'W' },
      { x: 6, y: 2, color: 'B' },
    ],
    highlightMove: { x: 6, y: 2 },
  },
];

/**
 * Classic kid-friendly Daily Go Stories (authentic historical & cultural tales, EN | DE | 中文).
 * Teachers can also add their own stories in academyConfig/homeHub.
 */
export const DAILY_GO_STORIES: readonly DailyGoStory[] = [
  {
    id: 'story-lanke',
    title: {
      zh: '烂柯山：王质观棋的故事',
      en: 'Mount Lanke: The Rotted Axe Handle',
      de: 'Der Berg Lanke: Der vermoderte Axtstiel',
    },
    era: { zh: '中国晋代传说', en: 'Ancient Chinese Legend', de: 'Alte chinesische Legende' },
    body: {
      zh: '古时候有位叫王质的樵夫上山砍柴，走进山洞看见两位仙人正在专心下围棋。仙人递给他一颗枣核般大小的果子，他含在嘴里一点也不觉得饿，看得入了迷。等这盘棋下完，仙人提醒他该回家了，他低头一看——手边斧子的木柄竟然已经完全腐烂！回到村里，已经过去了一百年。从此，「烂柯」就成了围棋最浪漫的别称。',
      en: 'Long ago, a woodcutter named Wang Zhi wandered into a mountain cave and watched two immortals playing Go. Fascinated by every move, he stood quietly until the game finished. When he looked down, the wooden handle of his axe had completely rotted away—a hundred years had passed in the village below! Ever since, "Lanke" (Rotted Axe Handle) has been a poetic name for Go.',
      de: 'Vor langer Zeit beobachtete der Holzfäller Wang Zhi in einer Berghöhle zwei Unsterbliche beim Go-Spiel. So vertieft war er in jeden Zug, dass er die Zeit völlig vergaß. Als die Partie endete, war der Holzstiel seiner Axt zu Staub zerfallen — im Tal waren hundert Jahre vergangen! Seitdem nennt man Go poetisch auch „Lanke“.',
    },
    takeaway: {
      zh: '围棋的魅力，在于一局之中自有千变万化的奇妙世界。',
      en: 'A single Go game holds a whole universe of wonder and focus.',
      de: 'In einer einzigen Go-Partie steckt eine ganze Welt voller Staunen.',
    },
  },
  {
    id: 'story-yao-danzhu',
    title: {
      zh: '尧造围棋，教子丹朱',
      en: 'Emperor Yao Creates Go for His Son',
      de: 'Kaiser Yao erfindet Go für seinen Sohn',
    },
    era: { zh: '四千年前典故', en: '4,000-Year-Old Origin', de: '4.000 Jahre alte Überlieferung' },
    body: {
      zh: '相传四千多年前，贤明的尧帝看到儿子丹朱性格急躁、静不下心来，便发明了围棋教他下。下围棋需要一步步思考全局，不能急躁，也不能只盯着眼前一颗子。慢慢地，丹朱学会了沉稳思考、顾全大局。这个故事也流传了四千多年，说明围棋从诞生起就是锻炼专注与智慧的好伙伴。',
      en: 'Over 4,000 years ago, wise Emperor Yao noticed his son Dan Zhu was impatient and rushed decisions. So he created Go to teach him how to pause, look at the whole board, and think calmly ahead. Step by step, Dan Zhu grew patient and thoughtful—just like young Go players today!',
      de: 'Vor über 4.000 Jahren erfand der weise Kaiser Yao das Go-Spiel für seinen ungeduldigen Sohn Dan Zhu. Beim Go lernte er, ruhig nachzudenken, das ganze Brett im Blick zu behalten und geduldig vorauszuplanen — genau wie junge Spieler heute!',
    },
    takeaway: {
      zh: '每落一子前先深呼吸看一眼全盘，你就在变得越来越沉稳！',
      en: 'Take one calm breath and scan the whole board before each move.',
      de: 'Atme vor jedem Zug ruhig durch und schau einmal über das ganze Brett.',
    },
  },
  {
    id: 'story-shoutan',
    title: {
      zh: '「手谈」：不用语言也能交朋友',
      en: 'Hand Talk: Friendship Without Words',
      de: 'Handgespräch: Freundschaft ohne Worte',
    },
    era: { zh: '围棋雅称', en: 'Classic Go Culture', de: 'Klassische Go-Kultur' },
    body: {
      zh: '围棋有一个非常温暖的古称，叫作「手谈」——用手上的黑白棋子互相聊天。无论两个棋手来自中国、德国、日本还是世界任何角落，哪怕一句外语也不会说，只要摆开一张棋盘，你落一黑、我落一白，就能读懂彼此的想法，成为好朋友！',
      en: 'An ancient poetic name for Go is "Hand Talk" (Shoudan)—having a conversation through Black and White stones. Even if two players come from different countries and do not share a single spoken word, they can sit down at a Go board, understand each other’s ideas move by move, and become friends!',
      de: 'Ein wunderschöner alter Name für Go lautet „Handgespräch“ (Shoudan). Selbst wenn zwei Menschen aus verschiedenen Ländern keine gemeinsame Sprache sprechen, können sie am Go-Brett Zug um Zug miteinander reden und Freunde werden!',
    },
    takeaway: {
      zh: '每一盘对弈都是一次和对手的礼貌对话，认真倾听对手的每一手棋。',
      en: 'Every game is a respectful conversation—listen to what your opponent’s move says!',
      de: 'Jede Partie ist ein höfliches Gespräch — achte darauf, was der Zug des Gegners dir sagt!',
    },
  },
  {
    id: 'story-ear-reddening',
    title: {
      zh: '本因坊秀策的「耳赤之妙手」',
      en: 'Shusaku’s Famous Ear-Reddening Move',
      de: 'Shusakus berühmter Zug der roten Ohren',
    },
    era: { zh: '1846 年名局', en: '1846 Historic Game', de: 'Historische Partie 1846' },
    body: {
      zh: '1846 年，17 岁的少年棋手秀策与强敌幻庵因硕对弈。前半盘秀策一直落后，围观的人都觉得他快输了。突然，秀策在棋盘正中央轻轻落下一手看似安静的棋（第 127 手）。当时旁观的一位医生不懂围棋，却立刻断定「黑棋要赢了」——因为他看见对手的耳朵瞬间涨红了！原来这一手同时照顾到了上下左右四方，最终秀策神奇逆转取胜。',
      en: 'In 1846, 17-year-old Shusaku was behind against a legendary master. Suddenly, he placed one quiet stone right near the center of the board (Move 127). A doctor watching didn’t even know Go rules, yet predicted Shusaku would win—because he saw the master’s ears turn bright red in shock! That single balanced move connected everything and turned the game around.',
      de: 'Im Jahr 1846 lag der 17-jährige Shusaku gegen einen großen Meister zurück. Plötzlich setzte er ruhig einen einzigen Stein in die Mitte (Zug 127). Ein zuschauender Arzt kannte kaum Go-Regeln, sagte aber sofort Shusakus Sieg voraus — weil die Ohren des Meisters vor Staunen knallrot wurden! Dieser eine ausgewogene Zug drehte die gesamte Partie.',
    },
    takeaway: {
      zh: '局面落后也不要轻易放弃，冷静寻找兼顾全局的好棋，随时可能逆转！',
      en: 'Never give up when behind—one calm, whole-board move can change everything!',
      de: 'Gib bei Rückstand nie auf — ein ruhiger, kluger Zug kann das ganze Spiel drehen!',
    },
  },
  {
    id: 'story-wulu',
    title: {
      zh: '黑白子的诗意名字：「乌鹭」',
      en: 'Crow and Egret: Black & White Stones',
      de: 'Krähe und Reiher: Schwarz und Weiß',
    },
    era: { zh: '东方棋韵', en: 'Poetic Tradition', de: 'Poetische Tradition' },
    body: {
      zh: '古人喜欢把乌黑发亮的黑子比作「乌鸦」，把洁白温润的白子比作「白鹭」，所以围棋也有个好听的雅号叫「乌鹭」。黑子与白子在木质棋盘上相互呼应，就像大自然里一阴一阳、有攻有守，少了任何一方都无法构成美丽的棋局。',
      en: 'Ancient poets affectionately called Black stones "Crows" and White stones "Egrets," giving Go the nickname "Crow and Egret." On the warm wooden board, Black and White balance each other—attack and defense, give and take—creating art together.',
      de: 'Alte Dichter nannten schwarze Steine „Krähen“ und weiße Steine „Reiher“. Auf dem warmen Holzbrett gehören Schwarz und Weiß zusammen wie Angriff und Verteidigung — erst gemeinsam entsteht eine schöne Partie.',
    },
    takeaway: {
      zh: '尊重对手，感谢对手和你一起完成一盘漂亮的棋局。',
      en: 'Appreciate your opponent—it takes two players to create a great game.',
      de: 'Schätze deinen Gegner — erst zu zweit entsteht eine wirklich gute Partie.',
    },
  },
  {
    id: 'story-pingchangxin',
    title: {
      zh: '大师吴清源的「平常心」',
      en: 'Master Go Seigen’s Calm Mind',
      de: 'Meister Go Seigens ruhiger Geist',
    },
    era: { zh: '二十世纪棋圣', en: '20th-Century Master', de: 'Meister des 20. Jahrhunderts' },
    body: {
      zh: '被尊为「昭和棋圣」的吴清源大师，最常写给棋手们的三个字是「平常心」。意思是不管刚刚吃掉对方一大块棋有多开心，还是不小心走错一手有多懊恼，都要立刻把情绪放平，专注看清眼前的棋盘。心里平静了，好棋自然就会浮现出来。',
      en: 'Legendary master Go Seigen loved to write three words for every student: "Calm Mind" (Ping Chang Xin). Whether you just captured a huge group or made a small mistake, take a quiet breath and return your heart to calm—that is when your sharpest moves appear!',
      de: 'Der legendäre Meister Go Seigen empfahl allen Schülern einen „ruhigen Geist“. Egal ob du gerade viel gefangen hast oder ein kleiner Fehler passiert ist — bleib gelassen, dann siehst du die besten Züge!',
    },
    takeaway: {
      zh: '走错一手没关系！保持平常心，下一手才是最重要的一手。',
      en: 'Made a mistake? Shake it off—the very next move is the most important one!',
      de: 'Ein Fehler ist kein Problem — bleib ruhig, der nächste Zug zählt!',
    },
  },
  {
    id: 'story-no-greed',
    title: {
      zh: '围棋十诀第一句：「不得贪胜」',
      en: 'First Golden Rule: Do Not Be Greedy',
      de: 'Erste Goldene Regel: Sei nicht gierig',
    },
    era: { zh: '唐代《围棋十诀》', en: 'Tang Dynasty Ten Rules', de: 'Zehn Regeln der Tang-Zeit' },
    body: {
      zh: '一千多年前流传下来的《围棋十诀》，第一条就写着「不得贪胜」。很多小朋友下棋时总想把对手的棋子全部吃光，结果自己的棋反而被切得七零八落。围棋比的是谁围的地盘多，只要稳稳守住自己的优势，哪怕只赢半目也是漂亮的胜利！',
      en: 'The very first rule of the 1,000-year-old "Ten Golden Rules of Go" says: "Do not be greedy for victory." Trying to capture every single opponent stone often leaves your own groups weak. Play calmly, keep your stones connected, and even winning by half a point is a wonderful victory!',
      de: 'Die allererste der über 1.000 Jahre alten „Zehn Goldenen Regeln“ lautet: „Sei nicht zu gierig.“ Wer versucht, jeden gegnerischen Stein zu fangen, schwächt oft seine eigenen Gruppen. Auch ein halber Punkt Vorsprung ist ein wunderbarer Sieg!',
    },
    takeaway: {
      zh: '先保护好自己的棋，不贪心，稳稳守住优势就是真正的高手风范。',
      en: 'Protect your own stones first—steady, calm play beats greed every time.',
      de: 'Schütze zuerst deine eigenen Steine — ruhiges Spiel schlägt Gier immer.',
    },
  },
  {
    id: 'story-etiquette',
    title: {
      zh: '小棋手的礼仪三步',
      en: 'Three Polite Habits of a Young Go Player',
      de: 'Drei höfliche Gewohnheiten beim Go',
    },
    era: { zh: '棋道礼仪', en: 'Go Etiquette', de: 'Go-Etikette' },
    body: {
      zh: '真正受人尊敬的围棋高手，从不只是棋力强，更懂得棋盘礼仪：开局前说一声「请多指教」，下棋时不催促、不随意悔棋，终局无论输赢都微笑说一声「谢谢指教」。输了复盘长本事，赢了谦虚继续学——这就是最帅的小棋手！',
      en: 'The most respected Go players are known not only for strong moves, but for great manners: say "Have a good game" before Move 1, stay patient while your opponent thinks, and smile and say "Thank you for the game" win or lose. Every game teaches us something new!',
      de: 'Die beliebtesten Go-Spieler glänzen nicht nur durch starke Züge, sondern auch durch Fairness: Vor dem Spiel freundlich grüßen, geduldig warten und nach der Partie — ob Sieg oder Niederlage — lächelnd „Danke für die Partie“ sagen!',
    },
    takeaway: {
      zh: '棋品如人品：赢棋微笑、输棋复盘，每盘棋都是好朋友之间的成长礼物。',
      en: 'Smile when you win, learn when you lose—every match is a gift of growth.',
      de: 'Lächle beim Sieg, lerne bei der Niederlage — jede Partie bringt dich weiter.',
    },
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
