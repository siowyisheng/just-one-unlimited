/**
 * Onboarding steps for a host alone in a fresh room: invite, get on a call,
 * play. Step 1 carries the copy-link action so the next move is one click.
 */
const STEPS = [
  {
    title: 'Invite your friends',
    body: 'Send them this room’s link.',
  },
  {
    title: 'Hop on a call',
    body: 'Get everyone into a Discord call so you can talk.',
  },
  {
    title: 'Play!',
    body: 'Add 5+ keywords, then hit Start Game.',
  },
];

export default function HowToPlay({ onCopyLink, linkCopied }) {
  return (
    <section aria-labelledby="how-to-play-heading" className="w-full max-w-4xl mb-8">
      {/* Not an <h2>: unlayered global h2 styles in index.css override Tailwind. */}
      <p
        id="how-to-play-heading"
        role="heading"
        aria-level={2}
        className="mb-3 text-sm font-bold text-slate-300 uppercase tracking-wider text-center"
      >
        How to play
      </p>
      <ol className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {STEPS.map((step, i) => (
          <li
            key={step.title}
            className="flex items-start gap-3 text-left bg-slate-800 border border-slate-700 rounded-2xl p-4 shadow-xl"
          >
            <span
              aria-hidden="true"
              className="shrink-0 w-8 h-8 rounded-full bg-amber-500 text-slate-950 font-extrabold flex items-center justify-center"
            >
              {i + 1}
            </span>
            <div className="min-w-0 flex flex-col gap-1">
              <h3 className="font-bold text-slate-100">{step.title}</h3>
              <p className="text-sm text-slate-400">{step.body}</p>
              {i === 0 && (
                <button
                  type="button"
                  onClick={onCopyLink}
                  aria-live="polite"
                  className={`mt-2 self-start px-3 py-1.5 rounded-lg text-sm font-bold transition-colors cursor-pointer ${
                    linkCopied
                      ? 'bg-emerald-500 text-slate-950'
                      : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
                  }`}
                >
                  {linkCopied ? 'Link copied!' : 'Copy invite link'}
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
