import { useI18n } from '../context/LanguageContext';
import type { MoveNumberMode } from '../services/classroomService';

export type MultiGoToolId =
  | 'auto'
  | 'B'
  | 'W'
  | 'erase'
  | 'right'
  | 'wrong'
  | 'triangle'
  | 'square'
  | 'circle'
  | 'cross'
  | 'letter'
  | 'number';

export interface MultiGoToolbarProps {
  activeTool: MultiGoToolId;
  onSelectTool: (tool: MultiGoToolId) => void;
  /** 1-click Black <-> White toggle (inverts all board stones B<->W). */
  onToggleBlackWhite?: () => void;
  blackWhiteInverted?: boolean;
  toggleBlackWhiteTitle?: string;
  /** Optional Erase stone tool visibility. */
  showErase?: boolean;
  /** Optional Right (✓) / Wrong (✕) direct answer tools (used in Author Studio). */
  showAnswerTools?: boolean;
  /** Optional MultiGo board marker strip (△ □ ○ ✕ A 1). */
  showMarkers?: boolean;
  markerCount?: number;
  onClearMarkers?: () => void;
  /** Optional Undo / Reset buttons. */
  canUndo?: boolean;
  onUndo?: () => void;
  canReset?: boolean;
  onReset?: () => void;
  resetTitle?: string;
  /** Optional Move Numbers cycle pill (#0 / #10 / #All) like MultiGo's (1) button. */
  moveNumberMode?: MoveNumberMode;
  onChangeMoveNumberMode?: (mode: MoveNumberMode) => void;
  /** Optional extra trailing buttons (e.g. zoom, heatmap, SGF import/export). */
  extraRight?: React.ReactNode;
  compact?: boolean;
}

const NEXT_MOVE_NUM_MODE: Record<MoveNumberMode, MoveNumberMode> = {
  none: 'last10',
  last10: 'all',
  all: 'none',
};

function moveNumBadge(mode: MoveNumberMode, locale: 'en' | 'de' | 'zh'): string {
  if (mode === 'last10') return '#10';
  if (mode === 'all') {
    return locale === 'zh' ? '#全' : locale === 'de' ? '#Alle' : '#All';
  }
  return locale === 'zh' ? '#关' : locale === 'de' ? '#Aus' : '#Off';
}

/**
 * Ultra-compact MultiGo-benchmarked icon toolbar shared across Author Studio,
 * Live Classroom, SGF Replay Workbench, and Teacher Dojo.
 */
export function MultiGoToolbar({
  activeTool,
  onSelectTool,
  onToggleBlackWhite,
  blackWhiteInverted = false,
  toggleBlackWhiteTitle,
  showErase = false,
  showAnswerTools = false,
  showMarkers = false,
  markerCount = 0,
  onClearMarkers,
  canUndo = false,
  onUndo,
  canReset = false,
  onReset,
  resetTitle,
  moveNumberMode,
  onChangeMoveNumberMode,
  extraRight,
  compact = false,
}: MultiGoToolbarProps) {
  const { locale } = useI18n();
  const resolvedToggleTitle =
    toggleBlackWhiteTitle ??
    (locale === 'zh'
      ? '黑白互换（整盘黑白子翻转）'
      : locale === 'de'
        ? 'Schwarz und Weiß tauschen'
        : 'Invert Black ↔ White');
  const resolvedResetTitle =
    resetTitle ??
    (locale === 'zh' ? '还原' : locale === 'de' ? 'Zurücksetzen' : 'Reset');
  const btnBase = compact
    ? 'inline-flex h-7 min-w-[28px] cursor-pointer items-center justify-center rounded-md px-1.5 text-[11px] font-bold transition'
    : 'inline-flex h-8 min-w-[30px] cursor-pointer items-center justify-center rounded-md px-2 text-xs font-bold transition';

  const inactive =
    'border border-stone-200 bg-white text-stone-700 hover:bg-stone-100';
  const activeDark = 'bg-stone-900 text-white shadow-2xs';
  const activeIndigo = 'bg-indigo-600 text-white shadow-2xs';

  return (
    <div className="flex flex-wrap items-center gap-1 rounded-lg border border-stone-200 bg-stone-50/90 px-1.5 py-1">
      {/* Group 1: Stones (●○ Alternate / ● Black / ○ White / ⇄ Toggle B↔W / 🧽 Erase) */}
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          title="交替落子 / Alternate Play (MultiGo ●○)"
          onClick={() => onSelectTool('auto')}
          className={`${btnBase} ${activeTool === 'auto' ? activeDark : inactive}`}
        >
          ●○
        </button>
        <button
          type="button"
          title="摆黑子 / Place Black Stone"
          onClick={() => onSelectTool('B')}
          className={`${btnBase} ${activeTool === 'B' ? activeDark : inactive}`}
        >
          ●
        </button>
        <button
          type="button"
          title="摆白子 / Place White Stone"
          onClick={() => onSelectTool('W')}
          className={`${btnBase} ${
            activeTool === 'W'
              ? 'bg-amber-600 text-white shadow-2xs'
              : inactive
          }`}
        >
          ○
        </button>
        {onToggleBlackWhite && (
          <button
            type="button"
            title={resolvedToggleTitle}
            onClick={onToggleBlackWhite}
            className={`${btnBase} ${
              blackWhiteInverted
                ? 'bg-amber-600 text-white shadow-2xs'
                : 'border border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100'
            }`}
          >
            ⇄
          </button>
        )}
        {showErase && (
          <button
            type="button"
            title="擦除棋子 / Erase Stone"
            onClick={() => onSelectTool('erase')}
            className={`${btnBase} ${activeTool === 'erase' ? activeDark : inactive}`}
          >
            🧽
          </button>
        )}
      </div>

      {/* Group 2: Direct Right / Wrong answer points (Author Studio) */}
      {showAnswerTools && (
        <>
          <span className="mx-0.5 h-4 w-px bg-stone-300" aria-hidden="true" />
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              title="标正解点 / Mark Correct Answer Point (✓)"
              onClick={() => onSelectTool('right')}
              className={`${btnBase} ${
                activeTool === 'right'
                  ? 'bg-emerald-600 text-white shadow-2xs'
                  : 'border border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
              }`}
            >
              ✓
            </button>
            <button
              type="button"
              title="标错解点 / Mark Wrong Answer Point (✕)"
              onClick={() => onSelectTool('wrong')}
              className={`${btnBase} ${
                activeTool === 'wrong'
                  ? 'bg-rose-600 text-white shadow-2xs'
                  : 'border border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100'
              }`}
            >
              ✕
            </button>
          </div>
        </>
      )}

      {/* Group 3: MultiGo Board Markers (△ □ ○ ✕ A 1 🧹) */}
      {showMarkers && (
        <>
          <span className="mx-0.5 h-4 w-px bg-stone-300" aria-hidden="true" />
          <div className="flex items-center gap-0.5">
            {(
              [
                { id: 'triangle' as const, sym: '△', tip: '三角标记 / Triangle' },
                { id: 'square' as const, sym: '□', tip: '方块标记 / Square' },
                { id: 'circle' as const, sym: '○', tip: '圆圈标记 / Circle' },
                { id: 'cross' as const, sym: '✕', tip: '叉号标记 / Cross' },
                { id: 'letter' as const, sym: 'A', tip: '字母标记 A/B/C / Letters' },
                { id: 'number' as const, sym: '1', tip: '数字标记 1/2/3 / Numbers' },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                title={m.tip}
                onClick={() =>
                  onSelectTool(activeTool === m.id ? 'auto' : m.id)
                }
                className={`${btnBase} ${
                  activeTool === m.id
                    ? activeIndigo
                    : 'border border-indigo-200/80 bg-white text-indigo-950 hover:bg-indigo-50'
                }`}
              >
                {m.sym}
              </button>
            ))}
            {markerCount > 0 && onClearMarkers && (
              <button
                type="button"
                title="清除全部标记 / Clear All Markers"
                onClick={onClearMarkers}
                className={`${btnBase} border border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100`}
              >
                🧹{markerCount}
              </button>
            )}
          </div>
        </>
      )}

      {/* Group 4: Undo / Reset & Move Numbers */}
      {(onUndo || onReset || (moveNumberMode && onChangeMoveNumberMode)) && (
        <>
          <span className="mx-0.5 h-4 w-px bg-stone-300" aria-hidden="true" />
          <div className="flex items-center gap-0.5">
            {onUndo && (
              <button
                type="button"
                disabled={!canUndo}
                title="退一步 / Undo"
                onClick={onUndo}
                className={`${btnBase} ${inactive} disabled:opacity-35`}
              >
                ↩
              </button>
            )}
            {onReset && (
              <button
                type="button"
                disabled={!canReset}
                title={resolvedResetTitle}
                onClick={onReset}
                className={`${btnBase} border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100 disabled:opacity-35`}
              >
                ↺
              </button>
            )}
            {moveNumberMode && onChangeMoveNumberMode && (
              <button
                type="button"
                title={
                  locale === 'zh'
                    ? '切换棋子手数显示（关 → 近10手 → 全部）'
                    : locale === 'de'
                      ? 'Zugnummern umschalten (Aus → Letzte 10 → Alle)'
                      : 'Toggle Move Numbers (Off → Last 10 → All)'
                }
                onClick={() =>
                  onChangeMoveNumberMode(NEXT_MOVE_NUM_MODE[moveNumberMode])
                }
                className={`${btnBase} ${
                  moveNumberMode !== 'none'
                    ? 'bg-emerald-600 text-white shadow-2xs'
                    : inactive
                }`}
              >
                {moveNumBadge(moveNumberMode, locale)}
              </button>
            )}
          </div>
        </>
      )}

      {extraRight && (
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {extraRight}
        </div>
      )}
    </div>
  );
}
