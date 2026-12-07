/**
 * Phones only, during a round: a compact strip of every player so "who's
 * guessing?" is answered without scrolling. Guesser first with a tag, your own
 * name highlighted; wraps onto extra lines. Tapping it jumps to the full list.
 */
export default function PlayerStrip({ players, guesserKey, myKey, targetId }) {
  const ordered = [
    ...players.filter((p) => p.key === guesserKey),
    ...players.filter((p) => p.key !== guesserKey),
  ];
  const summary = ordered
    .map((p) => {
      const tags = [p.key === guesserKey && 'guesser', p.key === myKey && 'you'].filter(Boolean);
      return tags.length ? `${p.username} (${tags.join(', ')})` : p.username;
    })
    .join(', ');

  return (
    <button
      type="button"
      onClick={() =>
        document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
      aria-label={`Players: ${summary}. Show full player list.`}
      className="md:hidden w-full mb-4 flex flex-wrap items-center gap-1.5 text-left cursor-pointer"
    >
      {ordered.map((p) => {
        const isGuesser = p.key === guesserKey;
        const isMe = p.key === myKey;
        return (
          <span
            key={p.key}
            aria-hidden="true"
            className={`inline-flex items-center gap-1.5 max-w-full px-2.5 py-1 rounded-lg border text-sm font-medium ${
              isMe
                ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                : 'border-slate-700/50 bg-slate-800 text-slate-300'
            }`}
          >
            <span className="truncate">{p.username}</span>
            {isGuesser && (
              <span className="shrink-0 text-xs font-bold uppercase tracking-wider bg-amber-500 text-slate-950 px-1.5 py-0.5 rounded">
                Guesser
              </span>
            )}
          </span>
        );
      })}
    </button>
  );
}
