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
      {/* Phones: compact numbered lines (title + body on one line, no cards).
          sm+: three cards side by side. */}
      <ol className="flex flex-col gap-3 sm:grid sm:grid-cols-3">
        {STEPS.map((step, i) => (
          <li
            key={step.title}
            className="flex items-start gap-3 text-left sm:bg-slate-800 sm:border sm:border-slate-700 sm:rounded-2xl sm:p-4 sm:shadow-xl"
          >
            <span
              aria-hidden="true"
              className="shrink-0 w-6 h-6 sm:w-8 sm:h-8 text-sm sm:text-base rounded-full bg-amber-500 text-slate-950 font-extrabold flex items-center justify-center"
            >
              {i + 1}
            </span>
            <div className="min-w-0 sm:flex sm:flex-col sm:gap-1">
              <h3 className="inline sm:block font-bold text-slate-100">
                {step.title}
                {/* Phones read title and body as one sentence. */}
                <span className="sm:hidden">{/[!?.]$/.test(step.title) ? '' : '.'} </span>
              </h3>
              <p className="inline sm:block text-sm text-slate-400">{step.body}</p>
              {i === 0 && (
                <button
                  type="button"
                  onClick={onCopyLink}
                  aria-live="polite"
                  className={`mt-2 flex sm:inline-flex self-start items-center min-h-11 sm:min-h-0 px-3 py-1.5 rounded-lg text-sm font-bold transition-colors cursor-pointer ${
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
