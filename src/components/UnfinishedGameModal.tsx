import { fmt, useI18n } from '../context/LanguageContext';

/**
 * Unified calm confirmation modal shown when a student clicks "End Game"
 * while open borders remain on the board (shared by GameRoomPage & InClassMatchStage — Claude Section 4).
 */
export function UnfinishedGameModal({
  openBorderCount,
  busy,
  onKeepPlaying,
  onStillEnd,
}: {
  openBorderCount: number;
  busy: boolean;
  onKeepPlaying: () => void;
  onStillEnd: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/60 p-4"
      onClick={onKeepPlaying}
    >
      <div
        className="w-full max-w-md space-y-3 rounded-2xl border border-amber-200 bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-base font-extrabold text-stone-900">
          🤔 {t.games.unfinishedConfirmTitle}
        </h3>
        <p className="text-xs leading-relaxed text-stone-600">
          {fmt(t.games.unfinishedConfirmDesc, { count: openBorderCount })}
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onKeepPlaying}
            className="cursor-pointer rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-emerald-700"
          >
            {t.games.unfinishedKeepPlayingBtn}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onStillEnd}
            className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-950 hover:bg-amber-100 disabled:opacity-45"
          >
            {t.games.unfinishedStillEndBtn}
          </button>
        </div>
      </div>
    </div>
  );
}
