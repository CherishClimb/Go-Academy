# KataGo 候选题导入与三维标签

不依赖新 npm 包，运行环境为 Node 24+。脚本、类型及纯函数不调用 React 或 Firebase。

```powershell
node scripts/import-candidates.mjs candidates.json public/packs/my-originals/candidates.json
```

第二个路径可省略，默认写入当前仓库的 `public/packs/my-originals/candidates.json`。
已有文件不会覆盖；确认需要重导时加 `--force`。所有条目先校验，任一失败则不写输出。
不会更改输入文件或 `manifest.json`；错误返回非零退出码。

## 输入约定

根节点接受数组，或 `{ "candidates": [...] }`。示例：

```json
[
  {
    "sourceGame": "teacher-game-001.sgf",
    "moveNumber": 41,
    "boardSize": 19,
    "stones": [{ "x": 3, "y": 3, "color": "B" }],
    "winrateDrop": 12,
    "topGap": 10,
    "scoreLoss": 3.5,
    "rightMoves": [{ "x": 15, "y": 15 }],
    "wrongMoves": ["D5"]
  }
]
```

- `sourceGame` 为来源字符串，`moveNumber` 为要找的下一手的正整数手数。
  `stones` 必须是该手落子**之前**的局面，不是落子后的局面。
- 棋盘大小沿用旧草稿：2..19 的整数；石子颜色使用 `B` / `W`。
  石子坐标为零基坐标，x 从左向右、y 从上向下，范围 0..boardSize-1。
- `rightMoves` / `wrongMoves` 接受 `{x,y}`、`[x,y]` 或 GTP 字符串（如 `D4`）。
  GTP 跳过 I 列，从棋盘下方开始计数；19 路的 `A1` 转换为 `{x:0,y:18}`。
  停着接受 `"pass"` 或 `{ "type": "pass" }`，输出统一为后者。
  正解至少一项；错解可为 `[]`。重复答案、正误重叠、已占用的正解点会报错。
- AI 指标必须为有限数值；`winrateDrop` 和 `topGap` 使用**百分点**，10 表示
  10 个百分点，不是 0.1。`scoreLoss` 使用目数；不自动猜测或转换单位。
- 可额外提供 `id`、`title`、`objective`、`toPlay` 和已人工修订的标签。
  未提供 ID 时，使用完整来源字符串的 URL 编码和手数生成稳定 ID。
  同一来源/手数重复且没有独立 ID 会报错，不会悄悄覆盖。
- 执棋方优先读取每题 `toPlay`；缺失时奇数手为 B，偶数手为 W。
  让子棋、非交替落子或特殊编辑局面应显式提供 `toPlay`。也可对缺失值设置回退：

```powershell
node scripts/import-candidates.mjs candidates.json output.json --to-play W
```

## 三维标签与兼容策略

| 字段 | 可选值 | 新候选题的默认值 |
| --- | --- | --- |
| `stage` | 布局 / 中盘 / 收官 | 1–40 / 41–150 / 151+ |
| `topic` | 默认：死活 / 对杀 / 手筋 / 形状 / 方向 / 定式 / 官子 / 厚薄/攻防；也保留自定义非空字符串 | `[]`，留给老师选择 |
| `aiHighlight` | 妙手 / 恶手 / 官子亏目 | 分别由 topGap≥10 / winrateDrop≥10 / scoreLoss≥3 触发 |

三个 AI 条件独立判断，不按 stage 过滤。已有合法 stage/topic 保留；已有 aiHighlight
与推断结果合并去重。`厚薄/攻防` 是一个标签值。topic 会去除首尾空白并去重，
兼容旧题包的自定义主题；未知 stage/aiHighlight、空主题及错误字段类型会报错。

输出沿用 `schemaVersion: 1`、`licenseScope: "proprietary"`、`commercialUse: true`
和 `puzzles[]` 外层格式；该导入流程属于现有 my-originals 管线，不执行版权分类转换。
每题包含旧草稿全部字段、三维标签、sourceGame/moveNumber、三个指标、rightMoves、wrongMoves，
并设 `status: "draft"`，供人工检查。阈值只是预标记，不表示题目或答案已经验证通过。

旧草稿无需新增字段即可继续使用。解析/导出时缺少 topic、aiHighlight 会补 `[]`；
缺少 stage 则保持缺省，避免给没有手数依据的老题误标“布局”。已有标签和候选来源/答案
会在 `exportDraftPack` 和 `parsePuzzlePack` 往返时保留。

## 前端接入用纯函数

```ts
import { parsePuzzlePack } from './lib/packExport';

const response = await fetch('/packs/my-originals/candidates.json');
if (!response.ok) throw new Error(`题包读取失败：${response.status}`);
const pack = parsePuzzlePack(await response.text());
const drafts = pack.puzzles; // AuthorDraftPuzzle[]，可交给草稿检查逻辑
```

`importCandidatePack` 可在内存中转换候选对象；`parsePuzzlePack` 校验已有题包 JSON。
标签枚举与预填规则统一位于 `src/lib/puzzleTags.ts`，类型位于 `src/types/puzzle.ts`。
本次不改 UI：当前 `/author` 仍没有文件导入、标签点选或候选答案展示入口。
其现有“保存草稿”逻辑会重建旧字段，接入候选编辑时应另行保留新增元数据。
