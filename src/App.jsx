import React, { useState, useEffect, useId, useLayoutEffect, useRef } from 'react';
import {
  supabase,
  measureServerTimeOffset,
  getServerNowMs,
  getServerNowIso,
} from './supabaseClient';

import WordSubmissionWidget from './components/WordSubmissionWidget';
import ClueCardsGrid, {
  MASKED_CLUE_PLACEHOLDER,
} from './components/ClueCardsGrid';
import ClueRulesExpander from './components/ClueRulesExpander';
import FeedbackWidget from './components/FeedbackWidget';
import VersionChangelogWidget from './components/VersionChangelogWidget';
import RoomSettings from './components/RoomSettings';
import PastKeywordsWidget from './components/PastKeywordsFocus';
import HowToPlay from './components/HowToPlay';
import PlayerStrip from './components/PlayerStrip';
import { STOCK_KEYWORDS } from './data/stockKeywords';
import {
  DEFAULT_CLUE_TIMER,
  DEFAULT_GUESS_TIMER,
  GUESS_TIMEOUT_LEEWAY_SECONDS,
  TIMER_VOTE_RESULT_MS,
  TIMER_VOTE_SECONDS,
  clueTimersEqual,
  guessTimersEqual,
  isInfiniteGuessTimer,
  normalizeClueTimer,
  normalizeGuessTimer,
  normalizeTimerVote,
  phaseTimerLimitOf,
  timerVoteTarget,
  voteReachesThreshold,
} from './guessTimer';

/**
 * Mid-round sibling card: keyword entry below the phase card (no status ping).
 * Phones start collapsed to one "+ Add keywords" button so the round stays
 * compact; md+ always shows the entry.
 */
function AddMoreKeywordsCard(props) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  return (
    <div className="bg-slate-800 border border-slate-700 rounded-2xl p-4 md:p-6 flex flex-col gap-6 shadow-xl">
      <button
        type="button"
        onClick={() => setExpanded((open) => !open)}
        aria-expanded={expanded}
        aria-controls={panelId}
        className="md:hidden flex items-center justify-between min-h-11 w-full text-sm font-bold text-slate-300 uppercase tracking-wider cursor-pointer"
      >
        <span>+ Add keywords</span>
        <svg className={`w-4 h-4 transition-transform ${expanded ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      <div className="hidden md:flex items-center border-b border-slate-700 pb-4">
        <span className="text-sm font-bold text-slate-300 uppercase tracking-wider">
          ADD MORE KEYWORDS
        </span>
      </div>
      <div id={panelId} className={expanded ? 'block' : 'hidden md:block'}>
        <WordSubmissionWidget {...props} />
      </div>
    </div>
  );
}

/**
 * Lets result keywords use the card's available width before truncating.
 * When the text still cannot fit, pointer hover, keyboard focus, or a tap
 * reveals the complete value in an immediate popover.
 */
function ResultKeyword({ className = '', children }) {
  const textRef = useRef(null);
  const tooltipId = useId();
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const text = String(children ?? '');

  useLayoutEffect(() => {
    const node = textRef.current;
    if (!node) return undefined;

    const measure = () => {
      const nextIsOverflowing = node.scrollWidth > node.clientWidth + 1;
      setIsOverflowing(nextIsOverflowing);
      if (!nextIsOverflowing) setIsOpen(false);
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;

    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);

  const toggleOpen = () => {
    if (isOverflowing) setIsOpen((open) => !open);
  };

  return (
    <span
      className="result-keyword"
      data-overflowing={isOverflowing || undefined}
      data-open={isOpen || undefined}
      role={isOverflowing ? 'button' : undefined}
      tabIndex={isOverflowing ? 0 : undefined}
      aria-expanded={isOverflowing ? isOpen : undefined}
      aria-controls={isOverflowing ? tooltipId : undefined}
      onClick={toggleOpen}
      onBlur={() => setIsOpen(false)}
      onKeyDown={(event) => {
        if (!isOverflowing) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          toggleOpen();
        } else if (event.key === 'Escape') {
          setIsOpen(false);
        }
      }}
    >
      <span ref={textRef} className={`${className} result-keyword__text`}>
        {text}
      </span>
      {isOverflowing && (
        <span id={tooltipId} role="tooltip" className="result-keyword__tooltip">
          {text}
        </span>
      )}
    </span>
  );
}

// Lightweight native Web Audio victory sound synth
const playVictorySound = () => {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();

    // Notes for a short, upbeat victory arpeggio: C5 -> E5 -> G5 -> C6
    const notes = [523.25, 659.25, 783.99, 1046.5];
    const startTime = ctx.currentTime;

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, startTime + idx * 0.1);

      gain.gain.setValueAtTime(0.3, startTime + idx * 0.1);
      gain.gain.exponentialRampToValueAtTime(0.001, startTime + idx * 0.1 + 0.25);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(startTime + idx * 0.1);
      osc.stop(startTime + idx * 0.1 + 0.25);
    });
  } catch (err) {
    console.error('Audio playback error:', err);
  }
};

// Last 8s of a visible countdown. Gaps shrink from ~1s to ~80ms; pitch rises.
const TIMER_BEEP_WINDOW_SECONDS = 8;

let timerBeepAudioCtx = null;

const timerBeepAudioContext = () => {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!timerBeepAudioCtx || timerBeepAudioCtx.state === 'closed') {
    timerBeepAudioCtx = new AudioCtx();
  }
  return timerBeepAudioCtx;
};

const unlockTimerBeepAudio = () => {
  try {
    const ctx = timerBeepAudioContext();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  } catch {
    // Autoplay policies vary; the next gesture retries.
  }
};

if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', unlockTimerBeepAudio, { passive: true });
  window.addEventListener('keydown', unlockTimerBeepAudio);
}

const timerBeepGapSeconds = (remaining) => {
  const t = Math.max(0, Math.min(1, remaining / TIMER_BEEP_WINDOW_SECONDS));
  return 0.08 + 0.92 * t * t;
};

const playTimerBeep = (urgency) => {
  try {
    const ctx = timerBeepAudioContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const clamped = Math.max(0, Math.min(1, urgency));
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    const dur = 0.06 - clamped * 0.02;
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660 + clamped * 520, now);
    const peak = 0.06 + clamped * 0.05;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(peak, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  } catch (err) {
    console.error('Audio playback error:', err);
  }
};

// Beeps on a shared deadline. No-op until the last 8s, then speeds up until 0.
const scheduleAcceleratingBeeps = (deadlineMs) => {
  let timeoutId = 0;
  let cancelled = false;

  const tick = () => {
    if (cancelled) return;
    const remaining = (deadlineMs - getServerNowMs()) / 1000;
    if (remaining <= 0) return;
    if (remaining > TIMER_BEEP_WINDOW_SECONDS) {
      timeoutId = window.setTimeout(tick, (remaining - TIMER_BEEP_WINDOW_SECONDS) * 1000);
      return;
    }
    playTimerBeep(1 - remaining / TIMER_BEEP_WINDOW_SECONDS);
    const gap = Math.min(timerBeepGapSeconds(remaining), remaining);
    timeoutId = window.setTimeout(tick, Math.max(40, gap * 1000));
  };

  tick();
  return () => {
    cancelled = true;
    window.clearTimeout(timeoutId);
  };
};

const normalizeKeyword = (value) => String(value ?? '').trim().replace(/\s+/g, '').toUpperCase();

const keywordText = (item) => (typeof item === 'object' && item !== null ? item.text : item);

// Shared guesser/word pick used by startNextRound and skip-keyword.
// playerList order matters: first candidate with a non-empty eligible pool wins.
const pickGuesserAndWord = (availableWords, playerList, counts = {}) => {
  if (!availableWords?.length || !playerList?.length) {
    return { kind: 'game_over' };
  }

  let chosenGuesser = null;
  let validWordPool = [];

  for (let i = 0; i < playerList.length; i++) {
    const candidate = playerList[i];
    const pool = availableWords.filter(
      (w) => typeof w === 'object' && w.authorId !== candidate.key
    );

    if (pool.length > 0) {
      chosenGuesser = candidate;
      validWordPool = pool;
      break;
    }
  }

  if (!chosenGuesser || validWordPool.length === 0) {
    return { kind: 'game_over' };
  }

  const weightedPool = validWordPool.map((word) => {
    const authorId = typeof word === 'object' ? word.authorId : 'unknown';
    const timesChosen = counts[authorId] || 0;
    const weight = 1 / (timesChosen + 1);
    return { word, weight };
  });

  const totalWeight = weightedPool.reduce((sum, item) => sum + item.weight, 0);
  let randomValue = Math.random() * totalWeight;
  let selectedWord = validWordPool[0];

  for (const item of weightedPool) {
    if (randomValue < item.weight) {
      selectedWord = item.word;
      break;
    }
    randomValue -= item.weight;
  }

  const authorId = typeof selectedWord === 'object' ? selectedWord.authorId : null;
  const updatedCounts = { ...counts };
  if (authorId) {
    updatedCounts[authorId] = (updatedCounts[authorId] || 0) + 1;
  }

  const updatedWordList = availableWords.filter((w) => w !== selectedWord);

  return {
    kind: 'round',
    chosenGuesser,
    selectedWord,
    updatedCounts,
    updatedWordList,
  };
};

const generateRandomUsername = () => {
  const randomId = Math.floor(1000 + Math.random() * 9000);
  return `Player_${randomId}`;
};

const getPersistentClientId = () => {
  let clientId = localStorage.getItem('just_one_client_id');
  if (!clientId) {
    clientId = 'client_' + Math.random().toString(36).substring(2, 11);
    localStorage.setItem('just_one_client_id', clientId);
  }
  return clientId;
};

const getInitialUsername = () => {
  const savedName = localStorage.getItem('just_one_username');
  if (savedName) return savedName;

  const newName = generateRandomUsername();
  localStorage.setItem('just_one_username', newName);
  return newName;
};

// Earliest join → latest join; tie-break by stable presence key (CLIENT_ID).
const sortPlayersByJoinOrder = (players) =>
  [...players].sort((a, b) => {
    const aJoin = Number.isFinite(a.joinedAt) ? a.joinedAt : Number.POSITIVE_INFINITY;
    const bJoin = Number.isFinite(b.joinedAt) ? b.joinedAt : Number.POSITIVE_INFINITY;
    if (aJoin !== bJoin) return aJoin - bJoin;
    return String(a.key).localeCompare(String(b.key));
  });

const CLIENT_ID = getPersistentClientId();
const CLUE_GLOW_MS = 1000;
const CLUE_BONK_MS = 500;
const TYPING_IDLE_MS = 1000;
const WIN_PHRASES = [
  'NAILED IT!',
  'BIG BRAIN!',
  'TOO EASY!',
  'CHEF\'S KISS!',
  'CRUSHED IT!',
];
const LOSS_PHRASES = [
  'OOF!',
  'NOT TODAY!',
  'SWING AND A MISS!',
  'TOUGH BREAK!',
  'BIG WHIFF!',
];

// Guessing-phase limit lives on the room (default 30s). UI counts limit→0;
// authoritative loss is limit + GUESS_TIMEOUT_LEEWAY_SECONDS. "infinity" skips both.

// Clue-review: delay before READY is clickable (client-local).
const READY_FOR_GUESSER_DELAY_SECONDS = 3;

// Solo-room trailer: how long the solo state must hold before it appears.
const TRAILER_SETTLE_MS = 1500;

const guesserTurnStartedAtOf = (word) =>
  typeof word === 'object' && word && typeof word.guesserTurnStartedAt === 'string'
    ? word.guesserTurnStartedAt
    : null;

const isGuessRoundTimedOut = (word) =>
  Boolean(typeof word === 'object' && word && word.timedOut);

const isGuessRoundGaveUp = (word) =>
  Boolean(typeof word === 'object' && word && word.gaveUp);

const cluePhaseStartedAtOf = (word) =>
  typeof word === 'object' && word && typeof word.cluePhaseStartedAt === 'string'
    ? word.cluePhaseStartedAt
    : null;

const isCluePhaseTimedOut = (word) =>
  Boolean(typeof word === 'object' && word && word.clueTimedOut);

// Placeholder submitted for a clue giver who misses a voted clue-giving limit.
// Check-clues cannot restore it, and it never counts as a guessable clue.
// During check clues the guesser still sees the full dash with OUT OF TIME.
const OUT_OF_TIME_CLUE = '\u2014';

const isOutOfTimeClue = (clue) => Boolean(clue?.outOfTime);

const appendOutOfTimeClues = (clues, givers) => {
  const prev = Array.isArray(clues) ? clues : [];
  const have = new Set(prev.map((clue) => clue?.playerKey).filter(Boolean));
  const missing = (Array.isArray(givers) ? givers : []).filter(
    (player) => player?.key && !have.has(player.key)
  );
  if (missing.length === 0) return prev;
  return [
    ...prev,
    ...missing.map((player) => ({
      clue: OUT_OF_TIME_CLUE,
      playerKey: player.key,
      username: player.username || 'Anonymous',
      outOfTime: true,
    })),
  ];
};

// Pins the room's clue limit onto this keyword so a later vote cannot move
// the countdown that is already running.
const beginCluePhase = (word, limit) => {
  const text = keywordText(word);
  const base = word && typeof word === 'object' ? { ...word } : { text };
  return {
    ...base,
    text,
    cluePhaseStartedAt: getServerNowIso(),
    cluePhaseLimit: normalizeClueTimer(limit),
  };
};

// board_state: legacy array of { text, correct }, or
// { keywords, playerStats, guessTimerSeconds, clueTimerSeconds, timerVote, roomRevision }.
// roomRevision is a compare-and-swap token so timer votes and round advances
// do not overwrite each other.
const emptyPlayerStat = () => ({
  cluesGiven: 0,
  successfulClues: 0,
  guessesMade: 0,
  correctGuesses: 0,
});

const emptyBoardState = () => ({
  keywords: [],
  playerStats: {},
  guessTimer: DEFAULT_GUESS_TIMER,
  clueTimer: DEFAULT_CLUE_TIMER,
  timerVote: null,
  roomRevision: 0,
});

const parseBoardState = (raw) => {
  if (Array.isArray(raw)) {
    return { ...emptyBoardState(), keywords: raw };
  }
  if (raw && typeof raw === 'object') {
    const revision = Number(raw.roomRevision);
    return {
      keywords: Array.isArray(raw.keywords) ? raw.keywords : [],
      playerStats:
        raw.playerStats && typeof raw.playerStats === 'object' && !Array.isArray(raw.playerStats)
          ? raw.playerStats
          : {},
      guessTimer: normalizeGuessTimer(
        Object.prototype.hasOwnProperty.call(raw, 'guessTimerSeconds')
          ? raw.guessTimerSeconds
          : DEFAULT_GUESS_TIMER
      ),
      clueTimer: normalizeClueTimer(
        Object.prototype.hasOwnProperty.call(raw, 'clueTimerSeconds')
          ? raw.clueTimerSeconds
          : DEFAULT_CLUE_TIMER
      ),
      timerVote: normalizeTimerVote(raw.timerVote),
      roomRevision: Number.isFinite(revision) ? revision : 0,
    };
  }
  return emptyBoardState();
};

const serializeBoardState = (parsed) => ({
  keywords: Array.isArray(parsed?.keywords) ? parsed.keywords : [],
  playerStats: parsed?.playerStats && typeof parsed.playerStats === 'object' ? parsed.playerStats : {},
  guessTimerSeconds: normalizeGuessTimer(parsed?.guessTimer),
  clueTimerSeconds: normalizeClueTimer(parsed?.clueTimer),
  timerVote: parsed?.timerVote ?? null,
  roomRevision: Number.isFinite(Number(parsed?.roomRevision)) ? Number(parsed.roomRevision) : 0,
});

// Missing roomRevision (legacy rows and arrays) matches revision 0.
const filterBoardRevision = (query, revision) => {
  if (!revision) {
    return query.or('board_state->>roomRevision.is.null,board_state->>roomRevision.eq.0');
  }
  return query.eq('board_state->>roomRevision', String(revision));
};

const normalizeClueText = (text) => String(text ?? '').trim().toLowerCase();

const exactDuplicateClueSet = (clues) => {
  const counts = {};
  (Array.isArray(clues) ? clues : []).forEach((c) => {
    if (!c?.clue || isOutOfTimeClue(c)) return;
    const norm = normalizeClueText(c.clue);
    counts[norm] = (counts[norm] || 0) + 1;
  });
  const exactDuplicates = new Set();
  Object.keys(counts).forEach((norm) => {
    if (counts[norm] > 1) exactDuplicates.add(norm);
  });
  return exactDuplicates;
};

// Fold one completed round into durable per-player counters (playerKey-keyed).
// Clues count only once the round is retired (not mid-round). Guesser attempts
// count for submitted guess (exact / wrong / CLOSE ENOUGH), give-up, or timeout.
// Zero-visible-clue automatic losses do NOT count — the guesser never got to guess.
// Skip-keyword does not retire via playedEntry, so it does not bump guess stats.
const accumulateRoundPlayerStats = (
  prevStats,
  {
    clues = [],
    invalidClues = [],
    guesserId = null,
    submittedGuess = null,
    currentWord = null,
    roundWon = false,
  } = {}
) => {
  const next = { ...prevStats };
  const bump = (playerKey, patch) => {
    if (!playerKey) return;
    const prev = next[playerKey] || emptyPlayerStat();
    next[playerKey] = {
      cluesGiven: (prev.cluesGiven || 0) + (patch.cluesGiven || 0),
      successfulClues: (prev.successfulClues || 0) + (patch.successfulClues || 0),
      guessesMade: (prev.guessesMade || 0) + (patch.guessesMade || 0),
      correctGuesses: (prev.correctGuesses || 0) + (patch.correctGuesses || 0),
    };
  };

  const exactDupes = exactDuplicateClueSet(clues);
  const invalid = Array.isArray(invalidClues) ? invalidClues : [];

  (Array.isArray(clues) ? clues : []).forEach((c) => {
    if (!c?.playerKey || !c?.clue) return;
    const norm = normalizeClueText(c.clue);
    const successful =
      !isOutOfTimeClue(c) && !exactDupes.has(norm) && !invalid.includes(norm);
    bump(c.playerKey, {
      cluesGiven: 1,
      successfulClues: successful ? 1 : 0,
    });
  });

  const hasSubmittedGuess =
    submittedGuess != null && String(submittedGuess).trim() !== '';
  // Auto-loss with no visible clues: no guess string, not give-up, not timeout.
  const countGuessAttempt =
    Boolean(guesserId) &&
    (hasSubmittedGuess ||
      isGuessRoundGaveUp(currentWord) ||
      isGuessRoundTimedOut(currentWord));

  if (countGuessAttempt) {
    bump(guesserId, {
      guessesMade: 1,
      correctGuesses: roundWon ? 1 : 0,
    });
  }

  return next;
};

// null = no denominator yet (hide); 0 = den≥1 and no successes (show "0%").
const statPercent = (numerator, denominator) => {
  const den = Number(denominator) || 0;
  if (den <= 0) return null;
  const num = Number(numerator) || 0;
  return Math.round((num / den) * 100);
};

// Shared by every PLAYERS success % — differ only via colorClass (sky vs amber).
const PLAYER_STAT_PCT_CLASS =
  'inline-flex items-center align-middle border-0 bg-transparent p-0 m-0 cursor-help text-xs sm:text-[10px] font-semibold leading-none tabular-nums';

/** Small % with hover title + tap-to-reveal label (mobile).
 *  Hide only when value is null (no denominator). value 0 renders as "0%". */
function PlayerStatPct({ value, label, colorClass }) {
  const [showTip, setShowTip] = useState(false);
  const tipTimerRef = useRef(null);

  useEffect(() => () => {
    if (tipTimerRef.current) window.clearTimeout(tipTimerRef.current);
  }, []);

  // Strict null: 0 is a real rate and must stay visible.
  if (value === null || value === undefined) return null;

  const revealTip = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setShowTip(true);
    if (tipTimerRef.current) window.clearTimeout(tipTimerRef.current);
    tipTimerRef.current = window.setTimeout(() => setShowTip(false), 1600);
  };

  const display = `${value}%`;

  return (
    <span className={`relative ${PLAYER_STAT_PCT_CLASS} ${colorClass}`}>
      <button
        type="button"
        title={label}
        aria-label={`${label}: ${display}`}
        onClick={revealTip}
        className={`${PLAYER_STAT_PCT_CLASS} text-inherit`}
      >
        {display}
      </button>
      {showTip && (
        <span
          role="tooltip"
          className="absolute left-1/2 -translate-x-1/2 bottom-full mb-1 z-20 whitespace-nowrap rounded bg-slate-950 px-1.5 py-0.5 text-xs sm:text-[9px] font-medium text-slate-200 shadow-lg pointer-events-none"
        >
          {label}
        </span>
      )}
    </span>
  );
}

export default function GameRoom() {
  const [sessionId, setSessionId] = useState(null);
  const [wordList, setWordList] = useState([]);
  const [newWord, setNewWord] = useState('');
  const [keywordError, setKeywordError] = useState('');
  const [loading, setLoading] = useState(false);

  // Username & Presence State
  const [myUsername, setMyUsername] = useState(getInitialUsername);
  const [tempName, setTempName] = useState(myUsername);
  const [isEditingName, setIsEditingName] = useState(false);
  const [onlinePlayers, setOnlinePlayers] = useState([]); // [{ key, username, isTyping, joinedAt }]

  // Start Game & Game State
  const [hasClickedStart, setHasClickedStart] = useState(false);
  const [startRequesters, setStartRequesters] = useState(new Set());
  const [gameStatus, setGameStatus] = useState('lobby'); // 'lobby', 'in_round', 'game_over'
  const [currentGuesserId, setCurrentGuesserId] = useState(null);
  const [currentWord, setCurrentWord] = useState(null);
  const [submittedClues, setSubmittedClues] = useState([]);
  const [myClueInput, setMyClueInput] = useState('');
  // Past keywords + per-player success stats. board_state is either a legacy
  // array of { text, correct } or { keywords, playerStats } (see parseBoardState).
  const [playedKeywords, setPlayedKeywords] = useState([]);
  const [trailerSettled, setTrailerSettled] = useState(false);
  const [playerStats, setPlayerStats] = useState({});
  const [guessTimer, setGuessTimer] = useState(DEFAULT_GUESS_TIMER);
  const [clueTimer, setClueTimer] = useState(DEFAULT_CLUE_TIMER);
  const [timerVote, setTimerVote] = useState(null);
  const advancingRoundRef = useRef(false);
  const skipKeywordInFlightRef = useRef(false);
  // Hover (desktop) / first-tap (mobile) reveal for the quiet skip affordance.
  const [skipKeywordAffordanceOpen, setSkipKeywordAffordanceOpen] = useState(false);
  const skipKeywordAnchorRef = useRef(null);
  const clueTakeBackInFlightRef = useRef(false);
  const clueSubmitInFlightRef = useRef(false);
  // Ephemeral "bonk" shake on a CLUE card (visible to all clients).
  // (Legacy form shake removed with the GIVE CLUE form — card shake covers it.)
  const [clueCardBonkingKey, setClueCardBonkingKey] = useState(null);
  const clueCardBonkTimerRef = useRef(null);
  const applyClueCardBonkRef = useRef(() => {});
  // Local polish animations (no broadcast).
  const [clueLockInKey, setClueLockInKey] = useState(null);
  const clueLockInTimerRef = useRef(null);
  const [readyBtnPulse, setReadyBtnPulse] = useState(false);
  const readyBtnPulseTimerRef = useRef(null);
  const [nextKeywordPulse, setNextKeywordPulse] = useState(false);
  const nextKeywordPulseTimerRef = useRef(null);
  const [enteringPlayerKeys, setEnteringPlayerKeys] = useState(() => new Set());
  const seenPlayerKeysRef = useRef(new Set());
  const playersListHydratedRef = useRef(false);
  const enteringPlayerTimersRef = useRef(new Map());

  // Tracks clues marked invisible (e.g. ['apple', 'fruit'])
  const [invalidClues, setInvalidClues] = useState([]);
  // Latest list, including clicks that have not been saved yet. Rapid clicks
  // read this so they do not all toggle the same stale snapshot.
  const invalidCluesRef = useRef([]);
  // Lists this client has already moved past. A late save of one of these
  // must not flip the card back.
  const supersededInvalidRef = useRef(new Set());
  const invalidWriteTailRef = useRef(Promise.resolve());
  const invalidWritePendingRef = useRef(false);

  // Guesser & Clue Interaction State
  const [guessInput, setGuessInput] = useState('');
  const [submittedGuess, setSubmittedGuess] = useState(null);
  const [roundWon, setRoundWon] = useState(false);
  const [showGiveUpConfirm, setShowGiveUpConfirm] = useState(false);
  // Hover (desktop) / tap (mobile) reveal for the quiet give-up affordance.
  const [giveUpMenuOpen, setGiveUpMenuOpen] = useState(false);
  const giveUpMenuAnchorRef = useRef(null);
  const winPhraseRef = useRef(null);
  // True after the victory sound has played for the current win. Later saves
  // that still carry the old win flag must not play it again.
  const victorySoundPlayedRef = useRef(false);
  const lossPhraseRef = useRef(null);

  useEffect(() => {
    if (!roundWon) winPhraseRef.current = null;
  }, [roundWon]);

  const currentWinPhrase = () => {
    if (!winPhraseRef.current) {
      winPhraseRef.current = WIN_PHRASES[Math.floor(Math.random() * WIN_PHRASES.length)];
    }
    return winPhraseRef.current;
  };

  // Soft fade-in for newly joined PLAYERS rows (skip first hydration).
  useEffect(() => {
    const currentKeys = new Set(onlinePlayers.map((p) => p.key));

    for (const key of [...seenPlayerKeysRef.current]) {
      if (!currentKeys.has(key)) seenPlayerKeysRef.current.delete(key);
    }

    if (onlinePlayers.length === 0) return;

    if (!playersListHydratedRef.current) {
      onlinePlayers.forEach((p) => seenPlayerKeysRef.current.add(p.key));
      playersListHydratedRef.current = true;
      return;
    }

    const newcomers = onlinePlayers.filter(
      (p) => !seenPlayerKeysRef.current.has(p.key)
    );
    if (newcomers.length === 0) return;

    newcomers.forEach((p) => seenPlayerKeysRef.current.add(p.key));
    setEnteringPlayerKeys((prev) => {
      const next = new Set(prev);
      newcomers.forEach((p) => next.add(p.key));
      return next;
    });

    newcomers.forEach((p) => {
      const existing = enteringPlayerTimersRef.current.get(p.key);
      if (existing) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        enteringPlayerTimersRef.current.delete(p.key);
        setEnteringPlayerKeys((prev) => {
          if (!prev.has(p.key)) return prev;
          const next = new Set(prev);
          next.delete(p.key);
          return next;
        });
      }, 400);
      enteringPlayerTimersRef.current.set(p.key, timer);
    });
  }, [onlinePlayers]);

  const playClueLockIn = (playerKey) => {
    if (!playerKey) return;
    if (clueLockInTimerRef.current) window.clearTimeout(clueLockInTimerRef.current);
    setClueLockInKey(playerKey);
    clueLockInTimerRef.current = window.setTimeout(() => {
      setClueLockInKey(null);
      clueLockInTimerRef.current = null;
    }, 360);
  };

  const playReadyBtnPulse = () => {
    if (readyBtnPulseTimerRef.current) window.clearTimeout(readyBtnPulseTimerRef.current);
    setReadyBtnPulse(true);
    readyBtnPulseTimerRef.current = window.setTimeout(() => {
      setReadyBtnPulse(false);
      readyBtnPulseTimerRef.current = null;
    }, 400);
  };

  const playNextKeywordPulse = () => {
    if (nextKeywordPulseTimerRef.current) {
      window.clearTimeout(nextKeywordPulseTimerRef.current);
    }
    setNextKeywordPulse(true);
    nextKeywordPulseTimerRef.current = window.setTimeout(() => {
      setNextKeywordPulse(false);
      nextKeywordPulseTimerRef.current = null;
    }, 400);
  };

  // Clue Glow / Flash State
  const [flashedClueText, setFlashedClueText] = useState(null);
  // Flash ids already shown on this client. The clicker records one before the
  // write, so the database echo does not play the glow a second time.
  const seenFlashIdsRef = useRef(new Set());
  const flashClearTokenRef = useRef(0);

  // Timer State
  const [guessCountdownSeconds, setGuessCountdownSeconds] = useState(DEFAULT_GUESS_TIMER);
  const [guessCountdownProgress, setGuessCountdownProgress] = useState(1);
  const [clueWaitSeconds, setClueWaitSeconds] = useState(0);
  const [clueCountdownSeconds, setClueCountdownSeconds] = useState(0);
  const [clueCountdownProgress, setClueCountdownProgress] = useState(1);
  const [readyDelaySeconds, setReadyDelaySeconds] = useState(READY_FOR_GUESSER_DELAY_SECONDS);
  const guessTimeoutInFlightRef = useRef(false);
  const clueTimeoutInFlightRef = useRef(false);
  const clueStampInFlightRef = useRef(false);
  const fireGuessTimeoutRef = useRef(null);

  // Animated Dots State for "STARTING SOON..."
  const [animatedDots, setAnimatedDots] = useState('.');
  const [linkCopied, setLinkCopied] = useState(false);
  const copyResetRef = useRef(null);

  // Cycling animation effect for 1, 2, 3 periods
  useEffect(() => {
    let interval = null;
    if (hasClickedStart) {
      interval = setInterval(() => {
        setAnimatedDots((prev) => {
          if (prev === '.') return '..';
          if (prev === '..') return '...';
          return '.';
        });
      }, 500);
    } else {
      setAnimatedDots('.');
    }

    return () => {
      if (interval) clearInterval(interval);
    };
  }, [hasClickedStart]);

  // Helper: Normalize clue strings for exact case-insensitive matching
  const normalizeClue = (text) => text.trim().toLowerCase();

  // Dynamic Username Resolver: Finds the active name for a playerKey in onlinePlayers
  const getPlayerName = (playerKey, fallbackName = 'Anonymous') => {
    const player = onlinePlayers.find((p) => p.key === playerKey);
    return player ? player.username : fallbackName;
  };

  // Auto-deduplicate exact identical clues
  const getAutoDeduplicatedClues = (clues) => {
    const counts = {};
    clues.forEach((c) => {
      if (!c?.clue || isOutOfTimeClue(c)) return;
      const norm = normalizeClue(c.clue);
      counts[norm] = (counts[norm] || 0) + 1;
    });

    // Collect clues that appear more than once
    const exactDuplicates = new Set();
    Object.keys(counts).forEach((norm) => {
      if (counts[norm] > 1) {
        exactDuplicates.add(norm);
      }
    });

    return exactDuplicates;
  };


  const channelRef = useRef(null);
  const editInputRef = useRef(null);
  const myUsernameRef = useRef(myUsername);
  myUsernameRef.current = myUsername;
  // Set once per channel subscribe; preserved across username re-track().
  const joinedAtRef = useRef(null);
  const isTypingRef = useRef(false);
  const typingIdleTimerRef = useRef(null);
  const wordListRef = useRef(wordList);
  wordListRef.current = wordList;
  const onlinePlayersRef = useRef(onlinePlayers);
  onlinePlayersRef.current = onlinePlayers;
  const gameStatusRef = useRef(gameStatus);
  gameStatusRef.current = gameStatus;
  const currentWordRef = useRef(currentWord);
  currentWordRef.current = currentWord;
  const submittedGuessRef = useRef(submittedGuess);
  submittedGuessRef.current = submittedGuess;
  const roundWonRef = useRef(roundWon);
  roundWonRef.current = roundWon;
  const submittedCluesRef = useRef(submittedClues);
  submittedCluesRef.current = submittedClues;
  const guessTimerRef = useRef(guessTimer);
  guessTimerRef.current = guessTimer;
  const clueTimerRef = useRef(clueTimer);
  clueTimerRef.current = clueTimer;
  const currentGuesserIdRef = useRef(currentGuesserId);
  currentGuesserIdRef.current = currentGuesserId;
  const timerVoteRef = useRef(timerVote);
  timerVoteRef.current = timerVote;
  const boardWriteChainRef = useRef(Promise.resolve());
  const expireTimerVoteRef = useRef(async () => {});
  const passTimerVoteRef = useRef(async () => {});
  const clearPassedTimerVoteRef = useRef(async () => {});
  const startNextRoundRef = useRef(null);
  const startRoundInFlightRef = useRef(false);

  // Align local clocks to Supabase REST Date so guess deadlines stay in sync.
  useEffect(() => {
    measureServerTimeOffset();
  }, []);

  // Existing rule: start once >=2 distinct start clicks. Only one client
  // (lexicographically first requester) writes the round to avoid racing picks.
  const tryStartRoundIfReady = (requesters) => {
    if (!requesters || requesters.size < 2) return;
    if (gameStatusRef.current !== 'lobby') return;
    if (startRoundInFlightRef.current) return;
    const leaderId = [...requesters].sort()[0];
    if (leaderId !== CLIENT_ID) return;
    const startRound = startNextRoundRef.current;
    if (!startRound) return;
    startRoundInFlightRef.current = true;
    startRound(wordListRef.current, onlinePlayersRef.current);
  };

  // Typing is broadcast-only so presence stays a stable join/leave roster.
  // Re-track() on typing start/stop was dropping peers from presence sync.
  const setPlayerTyping = (playerKey, isTyping) => {
    setOnlinePlayers((prev) => {
      let changed = false;
      const next = prev.map((player) => {
        if (player.key !== playerKey) return player;
        const nextTyping = Boolean(isTyping);
        if (Boolean(player.isTyping) === nextTyping) return player;
        changed = true;
        return { ...player, isTyping: nextTyping };
      });
      return changed ? next : prev;
    });
  };

  const broadcastTyping = (isTyping) => {
    if (!channelRef.current) return;
    channelRef.current.send({
      type: 'broadcast',
      event: 'player_typing',
      payload: { playerKey: CLIENT_ID, isTyping: Boolean(isTyping) },
    });
  };

  const clearTyping = () => {
    window.clearTimeout(typingIdleTimerRef.current);
    typingIdleTimerRef.current = null;
    if (!isTypingRef.current) return;
    isTypingRef.current = false;
    setPlayerTyping(CLIENT_ID, false);
    broadcastTyping(false);
  };

  const signalTyping = () => {
    window.clearTimeout(typingIdleTimerRef.current);
    if (!isTypingRef.current) {
      isTypingRef.current = true;
      setPlayerTyping(CLIENT_ID, true);
      broadcastTyping(true);
    }
    typingIdleTimerRef.current = window.setTimeout(() => {
      clearTyping();
    }, TYPING_IDLE_MS);
  };

  // Drop typing when leaving setup / clue phases (or any status change).
  useEffect(() => {
    clearTyping();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameStatus]);

  const applyClueCardBonk = (playerKey) => {
    if (!playerKey) return;
    // Restart the CSS animation if already shaking (re-bonk).
    setClueCardBonkingKey(null);
    window.requestAnimationFrame(() => {
      setClueCardBonkingKey(playerKey);
    });
    window.clearTimeout(clueCardBonkTimerRef.current);
    clueCardBonkTimerRef.current = window.setTimeout(() => {
      setClueCardBonkingKey(null);
      clueCardBonkTimerRef.current = null;
    }, CLUE_BONK_MS);
  };
  applyClueCardBonkRef.current = applyClueCardBonk;

  // Clear bonk shake when leaving clue-giving (or any status change).
  useEffect(() => {
    window.clearTimeout(clueCardBonkTimerRef.current);
    clueCardBonkTimerRef.current = null;
    setClueCardBonkingKey(null);
    window.clearTimeout(clueLockInTimerRef.current);
    clueLockInTimerRef.current = null;
    setClueLockInKey(null);
  }, [gameStatus]);

  useEffect(() => {
    return () => {
      window.clearTimeout(typingIdleTimerRef.current);
      window.clearTimeout(clueCardBonkTimerRef.current);
      window.clearTimeout(clueLockInTimerRef.current);
      window.clearTimeout(readyBtnPulseTimerRef.current);
      window.clearTimeout(nextKeywordPulseTimerRef.current);
      enteringPlayerTimersRef.current.forEach((timer) => window.clearTimeout(timer));
      enteringPlayerTimersRef.current.clear();
    };
  }, []);

  // Stable identity for the active keyword (object refs change on every row sync).
  const currentWordKey = [
    String(keywordText(currentWord) ?? ''),
    typeof currentWord === 'object' && currentWord ? String(currentWord.authorId ?? '') : '',
  ].join('\0');

  const guesserTurnStartedAt = guesserTurnStartedAtOf(currentWord);
  const roundTimedOut = isGuessRoundTimedOut(currentWord);
  const roundGaveUp = isGuessRoundGaveUp(currentWord);
  const cluePhaseStartedAt = cluePhaseStartedAtOf(currentWord);
  const cluePhaseTimedOut = isCluePhaseTimedOut(currentWord);
  // Room settings update as soon as a vote passes. A phase that is already
  // running keeps the limit pinned on the keyword.
  const activeClueLimit = phaseTimerLimitOf(currentWord, 'cluePhaseLimit') ?? clueTimer;
  const activeGuessLimit = phaseTimerLimitOf(currentWord, 'guessPhaseLimit') ?? guessTimer;

  // True while the guesser still has at least one visible clue (not wiped).
  const hasVisibleGuessClues = () => {
    const clues = submittedCluesRef.current;
    const invalid = invalidCluesRef.current;
    const exactDupes = getAutoDeduplicatedClues(clues);
    return clues.some((c) => {
      if (!c?.clue || isOutOfTimeClue(c)) return false;
      const norm = normalizeClue(c.clue);
      return !invalid.includes(norm) && !exactDupes.has(norm);
    });
  };

  // Authoritative timeout: any client may write timedOut once elapsed ≥ 31s.
  // CAS on guesser_turn + null guess + keyword text so a late guess wins cleanly.
  const fireGuessTimeout = async () => {
    if (!sessionId || guessTimeoutInFlightRef.current) return;
    if (gameStatusRef.current !== 'guesser_turn') return;
    if (submittedGuessRef.current || roundWonRef.current) return;
    // Give-up / zero-clue loss already ended the round — leave that path alone.
    if (isGuessRoundGaveUp(currentWordRef.current) || !hasVisibleGuessClues()) return;

    const word = currentWordRef.current;
    if (typeof word !== 'object' || !word || word.timedOut || word.gaveUp) return;
    if (!word.guesserTurnStartedAt) return;

    const expectedText = String(keywordText(word) ?? '').trim();
    if (!expectedText) return;

    guessTimeoutInFlightRef.current = true;
    try {
      const { data, error } = await supabase
        .from('game_sessions')
        .update({
          current_word: { ...word, timedOut: true },
        })
        .eq('id', sessionId)
        .eq('game_status', 'guesser_turn')
        .is('submitted_guess', null)
        .eq('current_word->>text', expectedText)
        .select('id');

      if (error) {
        console.error('Error recording guess timeout:', error);
        return;
      }
      if (data?.length) {
        setCurrentWord((prev) =>
          typeof prev === 'object' && prev ? { ...prev, timedOut: true } : prev
        );
      }
    } finally {
      guessTimeoutInFlightRef.current = false;
    }
  };
  fireGuessTimeoutRef.current = fireGuessTimeout;

  const cluesAlreadyComplete = () => {
    const giverCount = onlinePlayersRef.current.filter(
      (player) => player.key !== currentGuesserIdRef.current
    ).length;
    return giverCount > 0 && submittedCluesRef.current.length >= giverCount;
  };

  // Shared clue-phase start so every client counts the same deadline.
  const stampCluePhaseStart = async () => {
    if (!sessionId || clueStampInFlightRef.current) return;
    if (gameStatusRef.current !== 'in_round') return;
    const word = currentWordRef.current;
    if (typeof word !== 'object' || !word || word.clueTimedOut) return;
    // Already pinned, or this phase started before limits were stored.
    if (phaseTimerLimitOf(word, 'cluePhaseLimit') !== undefined || word.cluePhaseStartedAt) return;
    if (isInfiniteGuessTimer(clueTimerRef.current)) return;
    if (cluesAlreadyComplete()) return;
    const expectedText = String(keywordText(word) ?? '').trim();
    if (!expectedText) return;

    clueStampInFlightRef.current = true;
    const startedAt = getServerNowIso();
    const cluePhaseLimit = normalizeClueTimer(clueTimerRef.current);
    try {
      const { data, error } = await supabase
        .from('game_sessions')
        .update({ current_word: { ...word, cluePhaseStartedAt: startedAt, cluePhaseLimit } })
        .eq('id', sessionId)
        .eq('game_status', 'in_round')
        .eq('current_word->>text', expectedText)
        .select('id');
      if (error) {
        console.error('Error stamping clue timer:', error);
        return;
      }
      if (data?.length) {
        setCurrentWord((prev) => (
          typeof prev === 'object' && prev && !prev.cluePhaseStartedAt
            ? { ...prev, cluePhaseStartedAt: startedAt, cluePhaseLimit }
            : prev
        ));
      }
    } finally {
      clueStampInFlightRef.current = false;
    }
  };

  // Clue-giving hard stop: lock further clues, submit a long dash for anyone
  // still missing, and open check-clues. Those dashes are force-hidden.
  const fireClueTimeout = async () => {
    if (!sessionId || clueTimeoutInFlightRef.current) return;
    if (gameStatusRef.current !== 'in_round') return;
    const word = currentWordRef.current;
    if (typeof word !== 'object' || !word || !word.cluePhaseStartedAt) return;
    const expectedText = String(keywordText(word) ?? '').trim();
    if (!expectedText) return;
    const localGivers = onlinePlayersRef.current.filter(
      (player) => player.key !== currentGuesserIdRef.current
    );
    if (localGivers.length === 0) return;
    const localMissing = localGivers.some(
      (player) => !submittedCluesRef.current.some((clue) => clue?.playerKey === player.key)
    );
    // Everyone already submitted in time — leave the phase open until the
    // normal "all clues in" path. A timed-out round may still need dashes.
    if (!localMissing && !word.clueTimedOut) return;

    clueTimeoutInFlightRef.current = true;
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const { data: row, error: readError } = await supabase
          .from('game_sessions')
          .select('submitted_clues, game_status, current_word, current_guesser_id')
          .eq('id', sessionId)
          .maybeSingle();

        if (readError) {
          console.error('Error recording clue timeout:', readError);
          return;
        }
        if (!row || row.game_status !== 'in_round') return;
        if (String(keywordText(row.current_word) ?? '').trim() !== expectedText) return;

        const givers = onlinePlayersRef.current.filter(
          (player) => player.key && player.key !== row.current_guesser_id
        );
        if (givers.length === 0) return;

        const prev = Array.isArray(row.submitted_clues) ? row.submitted_clues : [];
        const nextClues = appendOutOfTimeClues(prev, givers);
        const alreadyTimedOut = isCluePhaseTimedOut(row.current_word);
        const cluesChanged = nextClues.length !== prev.length;
        // Nothing missing. If the round is not timed out yet, every giver
        // submitted in time — do not close the phase from this path.
        if (!cluesChanged) return;

        const patch = {};
        if (!alreadyTimedOut) {
          patch.current_word = { ...row.current_word, clueTimedOut: true };
        }
        if (cluesChanged) patch.submitted_clues = nextClues;

        let query = supabase
          .from('game_sessions')
          .update(patch)
          .eq('id', sessionId)
          .eq('game_status', 'in_round')
          .eq('current_word->>text', expectedText);
        if (cluesChanged) query = query.eq('submitted_clues', JSON.stringify(prev));
        if (!alreadyTimedOut) {
          query = query.or('current_word->>clueTimedOut.is.null,current_word->>clueTimedOut.eq.false');
        }

        const { data, error } = await query.select('id');
        if (error) {
          console.error('Error recording clue timeout:', error);
          return;
        }
        if (data?.length) {
          if (!alreadyTimedOut) {
            setCurrentWord((prevWord) => (
              typeof prevWord === 'object' && prevWord
                ? { ...prevWord, clueTimedOut: true }
                : prevWord
            ));
          }
          if (cluesChanged) setSubmittedClues(nextClues);
          return;
        }
      }
    } finally {
      clueTimeoutInFlightRef.current = false;
    }
  };

  // Shared countdown from current_word.guesserTurnStartedAt (set on READY).
  // UI: limit→0. Loss write: only after limit + leeway. No timer when unlimited.
  useEffect(() => {
    const limit = activeGuessLimit;
    const infinite = isInfiniteGuessTimer(limit);

    if (
      infinite ||
      gameStatus !== 'guesser_turn' ||
      roundWon ||
      submittedGuess ||
      roundTimedOut ||
      roundGaveUp
    ) {
      setGuessCountdownSeconds(infinite ? 0 : limit);
      setGuessCountdownProgress(1);
      return undefined;
    }

    if (!guesserTurnStartedAt) {
      setGuessCountdownSeconds(limit);
      setGuessCountdownProgress(1);
      return undefined;
    }

    const startedMs = Date.parse(guesserTurnStartedAt);
    if (!Number.isFinite(startedMs)) return undefined;

    const tick = () => {
      const elapsedSec = (getServerNowMs() - startedMs) / 1000;
      const remaining = Math.max(0, limit - Math.floor(elapsedSec));
      setGuessCountdownSeconds(remaining);
      setGuessCountdownProgress(
        Math.max(0, Math.min(1, 1 - elapsedSec / limit))
      );

      if (
        elapsedSec >= limit + GUESS_TIMEOUT_LEEWAY_SECONDS &&
        !isGuessRoundGaveUp(currentWordRef.current) &&
        hasVisibleGuessClues()
      ) {
        fireGuessTimeoutRef.current?.();
      }
    };

    tick();
    const interval = window.setInterval(tick, 100);
    return () => window.clearInterval(interval);
  }, [
    gameStatus,
    roundWon,
    submittedGuess,
    roundTimedOut,
    roundGaveUp,
    guesserTurnStartedAt,
    activeGuessLimit,
  ]);

  // Ticking timer for the clue-giving phase, shown to every player.
  // Resets when the keyword changes (including SKIP KEYWORD).
  useEffect(() => {
    if (gameStatus !== 'in_round') return;

    const startedAt = Date.now();
    setClueWaitSeconds(0);
    const interval = setInterval(() => {
      setClueWaitSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);

    return () => {
      clearInterval(interval);
      setClueWaitSeconds(0);
    };
  }, [gameStatus, currentWordKey]);

  // Clue-giving countdown. Unlimited rooms keep the elapsed stopwatch instead.
  // Missing start stamps are written once so every client shares the deadline.
  useEffect(() => {
    const limit = activeClueLimit;
    const infinite = isInfiniteGuessTimer(limit);
    const timedOut = isCluePhaseTimedOut(currentWord);
    const startedAt = cluePhaseStartedAtOf(currentWord);
    const allIn = cluesAlreadyComplete();

    if (gameStatus !== 'in_round' || infinite || timedOut || allIn) {
      setClueCountdownSeconds(typeof limit === 'number' ? limit : 0);
      setClueCountdownProgress(1);
      return undefined;
    }

    if (!startedAt) {
      stampCluePhaseStart();
      return undefined;
    }

    const startedMs = Date.parse(startedAt);
    if (!Number.isFinite(startedMs)) return undefined;

    const tick = () => {
      const elapsedSec = (getServerNowMs() - startedMs) / 1000;
      setClueCountdownSeconds(Math.max(0, limit - Math.floor(elapsedSec)));
      setClueCountdownProgress(Math.max(0, Math.min(1, 1 - elapsedSec / limit)));
      if (elapsedSec >= limit + GUESS_TIMEOUT_LEEWAY_SECONDS) {
        fireClueTimeout();
      }
    };

    tick();
    const interval = window.setInterval(tick, 100);
    return () => window.clearInterval(interval);
  }, [
    gameStatus,
    activeClueLimit,
    currentWord,
    currentWordKey,
    currentGuesserId,
    submittedClues,
    onlinePlayers,
  ]);

  // If the phase is already closed but a giver still has no clue (lost race
  // with the timeout write), fill the long dash without waiting on the clock.
  useEffect(() => {
    if (gameStatus !== 'in_round' || !cluePhaseTimedOut) return;
    const missing = onlinePlayers.some(
      (player) =>
        player.key !== currentGuesserId &&
        !submittedClues.some((clue) => clue?.playerKey === player.key)
    );
    if (!missing) return;
    fireClueTimeout();
  }, [
    gameStatus,
    cluePhaseTimedOut,
    currentGuesserId,
    submittedClues,
    onlinePlayers,
  ]);

  // Accelerating beeps for the last 8s of a countdown.
  // Guess timer: every player. Clue timer: clue givers only, and only while
  // clues are still being given. Check-clues has no countdown and no beeps.
  // Unlimited clue rooms (the default) never enter this path.
  const clueGiverCount = onlinePlayers.filter((player) => player.key !== currentGuesserId).length;
  const clueGivingOpen =
    gameStatus === 'in_round' &&
    !isInfiniteGuessTimer(activeClueLimit) &&
    !cluePhaseTimedOut &&
    !(clueGiverCount > 0 && submittedClues.length >= clueGiverCount);
  const isClueGiver = Boolean(currentGuesserId) && CLIENT_ID !== currentGuesserId;
  const guessBeepDeadlineMs = (
    !isInfiniteGuessTimer(activeGuessLimit) &&
    gameStatus === 'guesser_turn' &&
    !roundWon &&
    !submittedGuess &&
    !roundTimedOut &&
    !roundGaveUp &&
    guesserTurnStartedAt
  )
    ? Date.parse(guesserTurnStartedAt) + Number(activeGuessLimit) * 1000
    : NaN;
  const clueBeepDeadlineMs = (
    clueGivingOpen &&
    isClueGiver &&
    cluePhaseStartedAt
  )
    ? Date.parse(cluePhaseStartedAt) + Number(activeClueLimit) * 1000
    : NaN;
  const beepDeadlineMs = Number.isFinite(guessBeepDeadlineMs)
    ? guessBeepDeadlineMs
    : clueBeepDeadlineMs;

  useEffect(() => {
    if (!Number.isFinite(beepDeadlineMs)) return undefined;
    return scheduleAcceleratingBeeps(beepDeadlineMs);
  }, [beepDeadlineMs]);

  // Fresh clue draft + visibility state whenever the keyword changes (skip / next round).
  useEffect(() => {
    setMyClueInput('');
    setSkipKeywordAffordanceOpen(false);
    invalidCluesRef.current = [];
    supersededInvalidRef.current.clear();
    invalidWritePendingRef.current = false;
    setInvalidClues([]);
  }, [currentWordKey]);

  // Dismiss mobile tap-to-reveal when tapping outside the keyword/skip control.
  useEffect(() => {
    if (!skipKeywordAffordanceOpen) return;

    const onPointerDown = (event) => {
      if (skipKeywordAnchorRef.current?.contains(event.target)) return;
      setSkipKeywordAffordanceOpen(false);
    };

    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [skipKeywordAffordanceOpen]);

  // Dismiss give-up More menu when tapping outside the control.
  useEffect(() => {
    if (!giveUpMenuOpen) return;

    const onPointerDown = (event) => {
      if (giveUpMenuAnchorRef.current?.contains(event.target)) return;
      setGiveUpMenuOpen(false);
    };

    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [giveUpMenuOpen]);

  useEffect(() => {
    if (isEditingName && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [isEditingName]);

  // Initial Load Effect: Check URL or Auto-Create Session
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const existingSessionId = urlParams.get('sessionId');

    if (existingSessionId) {
      setSessionId(existingSessionId);
      loadSession(existingSessionId);
    } else {
      // If no session ID is in the URL, automatically create one!
      createNewSession();
    }
  }, []);

  // Realtime Subscription
  useEffect(() => {
    if (!sessionId) return;

    const channel = supabase.channel(`room_${sessionId}`, {
      config: {
        presence: { key: CLIENT_ID },
      },
    });

    channelRef.current = channel;

    // Database changes listener
    channel.on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'game_sessions',
        filter: `id=eq.${sessionId}`,
      },
      (payload) => {
        const data = payload.new;
        if (data.word_list) setWordList(data.word_list);
        if (data.current_guesser_id !== undefined) setCurrentGuesserId(data.current_guesser_id);
        if (data.current_word !== undefined) setCurrentWord(data.current_word);
        if (data.submitted_clues) setSubmittedClues(data.submitted_clues);
        if (Array.isArray(data.invalid_clues)) {
          acceptRemoteInvalidRef.current(data.invalid_clues);
        }
        if (data.board_state !== undefined) {
          const parsed = parseBoardState(data.board_state);
          setPlayedKeywords(parsed.keywords);
          setPlayerStats(parsed.playerStats);
          setGuessTimer(parsed.guessTimer);
          setClueTimer(parsed.clueTimer);
          setTimerVote(parsed.timerVote);
        }

        if (data.game_status) {
          setGameStatus(data.game_status);
          if (data.game_status === 'in_round') {
            setSubmittedGuess(null);
            setRoundWon(false);
            setGuessInput('');
          }
        }
        if (data.submitted_guess !== undefined) setSubmittedGuess(data.submitted_guess);
        if (data.round_won !== undefined) {
          const won = Boolean(data.round_won);
          if (won && !victorySoundPlayedRef.current) {
            victorySoundPlayedRef.current = true;
            playVictorySound();
          }
          if (!won) victorySoundPlayedRef.current = false;
          setRoundWon(won);
        }
        if (data.last_flashed_clue?.clueText) {
          const flash = data.last_flashed_clue;
          const flashKey = flash.flashId
            || (flash.timestamp != null ? `${flash.clueText}:${flash.timestamp}` : null);
          // Skip the clicker's own echo and any later row update that still
          // carries the same flash.
          if (flashKey && seenFlashIdsRef.current.has(flashKey)) {
            // already played
          } else {
            if (flashKey) seenFlashIdsRef.current.add(flashKey);
            const token = ++flashClearTokenRef.current;
            setFlashedClueText(flash.clueText);
            setTimeout(() => {
              if (flashClearTokenRef.current === token) setFlashedClueText(null);
            }, CLUE_GLOW_MS);
          }
        }
      }
    );

    // Clue glow for everyone except the clicker, who already glowed locally.
    channel.on('broadcast', { event: 'clue_flash' }, ({ payload }) => {
      const clueText = payload?.clueText;
      const flashId = payload?.flashId;
      if (!clueText) return;
      if (flashId && seenFlashIdsRef.current.has(flashId)) return;
      if (flashId) seenFlashIdsRef.current.add(flashId);
      const token = ++flashClearTokenRef.current;
      setFlashedClueText(clueText);
      setTimeout(() => {
        if (flashClearTokenRef.current === token) setFlashedClueText(null);
      }, CLUE_GLOW_MS);
    });

    // Presence listener — roster only. Typing is merged from local/broadcast state
    // so a presence sync does not wipe indicators or require re-track().
    // Order is earliest joinedAt → latest (not Object.keys order).
    channel.on('presence', { event: 'sync' }, () => {
      const state = channel.presenceState();

      setOnlinePlayers((prev) => {
        const prevTyping = new Map(prev.map((p) => [p.key, Boolean(p.isTyping)]));
        const players = [];

        Object.keys(state).forEach((key) => {
          const presences = state[key];
          if (presences && presences.length > 0) {
            // Prefer the latest meta if multiple exist (e.g. username re-track).
            // Prefer a meta that still carries joinedAt so a bad re-track cannot
            // wipe join order for peers mid-session.
            let meta = presences[presences.length - 1];
            for (let i = presences.length - 1; i >= 0; i--) {
              if (Number.isFinite(Number(presences[i]?.joinedAt))) {
                meta = {
                  ...presences[i],
                  ...presences[presences.length - 1],
                  joinedAt: Number(presences[i].joinedAt),
                };
                break;
              }
            }
            const joinedAtRaw = Number(meta.joinedAt);
            players.push({
              key, // CLIENT_ID
              username: meta.username || 'Anonymous',
              joinedAt: Number.isFinite(joinedAtRaw) ? joinedAtRaw : null,
              // Keep local typing across presence sync; peers come from broadcasts.
              isTyping:
                key === CLIENT_ID
                  ? isTypingRef.current
                  : Boolean(prevTyping.get(key)),
            });
          }
        });

        return sortPlayersByJoinOrder(players);
      });
    });

    // Typing indicators (setup keywords + clue typing). Not presence-tracked.
    channel.on('broadcast', { event: 'player_typing' }, ({ payload }) => {
      const playerKey = payload?.playerKey;
      if (!playerKey || playerKey === CLIENT_ID) return;
      setPlayerTyping(playerKey, Boolean(payload?.isTyping));
    });

    // Start Game Broadcast Listener — re-check the existing >=2 threshold so the
    // mutual-click race (both at size 1 locally) still starts the round.
    channel.on('broadcast', { event: 'start_game_click' }, (payload) => {
      const pKey = payload.payload?.playerKey;
      if (!pKey) return;

      setStartRequesters((prev) => {
        const next = new Set(prev);
        next.add(pKey);
        queueMicrotask(() => tryStartRoundIfReady(next));
        return next;
      });
    });

    // Clue-giving "bonk": shake target card (all clients).
    // Ignore own echo — bonker already applied card shake optimistically.
    channel.on('broadcast', { event: 'clue_bonk' }, ({ payload }) => {
      const playerKey = payload?.playerKey;
      if (!playerKey) return;
      if (payload?.from === CLIENT_ID) return;
      applyClueCardBonkRef.current(playerKey);
    });

    channel.subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        isTypingRef.current = false;
        if (joinedAtRef.current == null) {
          joinedAtRef.current = Date.now();
        }
        await channel.track({
          username: myUsernameRef.current,
          joinedAt: joinedAtRef.current,
        });
      }
    });

    return () => {
      window.clearTimeout(typingIdleTimerRef.current);
      typingIdleTimerRef.current = null;
      isTypingRef.current = false;
      joinedAtRef.current = null;
      supabase.removeChannel(channel);
      channelRef.current = null;
    };
  }, [sessionId]);

  // Auto-creates a new session and updates the URL
  const createNewSession = async () => {
    setLoading(true);

    const { data, error } = await supabase
      .from('game_sessions')
      .insert([{ word_list: [], game_status: 'lobby' }])
      .select()
      .single();

    if (error) {
      console.error('Error auto-creating session:', error);
      setLoading(false);
      return;
    }

    const newId = data.id;
    setWordList([]);
    setSessionId(newId);

    // Smoothly update URL query param without full page reload
    const newUrl = `${window.location.origin}${window.location.pathname}?sessionId=${newId}`;
    window.history.pushState({ path: newUrl }, '', newUrl);

    setLoading(false);
  };

  // Fetches an existing session or redirects to a fresh auto-created one if invalid
  const loadSession = async (id) => {
    setLoading(true);

    const { data, error } = await supabase
      .from('game_sessions')
      .select('*')
      .eq('id', id)
      .single();

    if (error || !data) {
      alert('Room expired or not found. Taking you to a new room...');
      // Clear URL param and auto-create a new session if link is dead/expired
      window.history.pushState({}, '', window.location.pathname);
      createNewSession();
    } else {
      setWordList(data.word_list || []);
      setGameStatus(data.game_status || 'lobby');
      setCurrentGuesserId(data.current_guesser_id || null);
      setCurrentWord(data.current_word || null);
      setSubmittedClues(data.submitted_clues || []);
      acceptRemoteInvalidClues(data.invalid_clues || []);
      {
        const parsed = parseBoardState(data.board_state);
        setPlayedKeywords(parsed.keywords);
        setPlayerStats(parsed.playerStats);
        setGuessTimer(parsed.guessTimer);
        setClueTimer(parsed.clueTimer);
        setTimerVote(parsed.timerVote);
      }
      setSubmittedGuess(data.submitted_guess ?? null);
      const alreadyWon = Boolean(data.round_won);
      setRoundWon(alreadyWon);
      victorySoundPlayedRef.current = alreadyWon;
      setLoading(false);
    }
  };

  // Helper: Check if a clue is an exact duplicate across submitted clues
  const isExactDuplicateClue = (clueText, allClues) => {
    const norm = clueText.trim().toLowerCase();
    const count = allClues.filter(
      (c) => !isOutOfTimeClue(c) && c.clue.trim().toLowerCase() === norm
    ).length;
    return count > 1;
  };

  // A round can start when some online player did not write at least one keyword.
  const roundCanStart = (words, players) => {
    if (!words?.length || !players?.length) return false;
    return players.some((player) =>
      words.some((word) => typeof word === 'object' && word.authorId !== player.key)
    );
  };

  // Helper: Start Next Round Logic with Weighted Word Selection.
  // When retiring a keyword (NEXT KEYWORD / playedEntry), concurrent clicks are
  // safe via compare-and-swap on current_word text — only the first successful
  // UPDATE appends to board_state and advances the round (same idea as SKIP).
  // Player clue/guess success counters are folded into board_state.playerStats
  // in that same winning write (append-once with the keyword).
  const startNextRound = async (availableWords, playerList, playedEntry) => {
    const expectedKeywordText = playedEntry
      ? String(playedEntry.text ?? '').trim()
      : null;

    for (let attempt = 0; attempt < 4; attempt += 1) {
    // 1. Fetch counts, played history, and (when advancing) the server word pool
    // plus round fields needed to score durable player stats.
    const { data: sessionData } = await supabase
      .from('game_sessions')
      .select(
        'player_word_counts, board_state, word_list, current_word, submitted_clues, invalid_clues, submitted_guess, round_won, current_guesser_id'
      )
      .eq('id', sessionId)
      .single();

    const counts = sessionData?.player_word_counts || {};
    const parsedBoard = parseBoardState(sessionData?.board_state);
    const existingPlayed = parsedBoard.keywords;
    const existingPlayerStats = parsedBoard.playerStats;

    // Prefer the server word list when retiring a keyword so racing clients
    // share one pool (local wordList can lag a concurrent skip/advance).
    const wordsForPick = expectedKeywordText
      ? (sessionData?.word_list || availableWords)
      : availableWords;

    // Append-once: skip if this keyword is already in past history.
    // Stats bump only on the first log so concurrent NEXT KEYWORD cannot double-count.
    let nextPlayed = existingPlayed;
    let nextPlayerStats = existingPlayerStats;
    if (playedEntry) {
      const entryNorm = normalizeKeyword(playedEntry.text);
      const alreadyLogged = existingPlayed.some(
        (item) => normalizeKeyword(keywordText(item)) === entryNorm
      );
      if (!alreadyLogged) {
        nextPlayed = [...existingPlayed, playedEntry];
        // Guesser attempt: submitted guess / CLOSE ENOUGH / give-up / timeout.
        // Zero-visible-clue auto-loss is skipped inside accumulateRoundPlayerStats.
        nextPlayerStats = accumulateRoundPlayerStats(existingPlayerStats, {
          clues: sessionData?.submitted_clues || [],
          invalidClues: sessionData?.invalid_clues || [],
          guesserId: sessionData?.current_guesser_id || null,
          submittedGuess: sessionData?.submitted_guess ?? null,
          currentWord: sessionData?.current_word ?? null,
          roundWon: Boolean(sessionData?.round_won) || Boolean(playedEntry.correct),
        });
      }
    }

    const nextBoardState = serializeBoardState({
      ...parsedBoard,
      keywords: nextPlayed,
      playerStats: nextPlayerStats,
      roomRevision: parsedBoard.roomRevision + 1,
    });

    // Another client already advanced past this keyword — no-op.
    if (expectedKeywordText) {
      const serverText = String(keywordText(sessionData?.current_word) ?? '').trim();
      if (serverText !== expectedKeywordText) return;
    }

    const pick = pickGuesserAndWord(wordsForPick, playerList, counts);

    // CAS when retiring a keyword: UPDATE … WHERE id AND same current_word text.
    // .select() returns rows only when the WHERE matched — empty means we lost.
    const applyAdvanceUpdate = (patch) => {
      let query = supabase
        .from('game_sessions')
        .update(patch)
        .eq('id', sessionId);
      if (expectedKeywordText) {
        query = query.eq('current_word->>text', expectedKeywordText);
      }
      return filterBoardRevision(query, parsedBoard.roomRevision).select('id');
    };

    // Empty update is either a lost keyword CAS or a lost board revision CAS.
    // Retry only while this keyword is still current.
    const advanceOutcome = async (updatedRows) => {
      if (updatedRows?.length) return 'ok';
      if (!expectedKeywordText) return 'retry';
      const { data: latest } = await supabase
        .from('game_sessions')
        .select('current_word')
        .eq('id', sessionId)
        .single();
      const serverText = String(keywordText(latest?.current_word) ?? '').trim();
      return serverText === expectedKeywordText ? 'retry' : 'lost';
    };

    if (pick.kind === 'game_over') {
      const { data: updated, error } = await applyAdvanceUpdate({
        game_status: 'game_over',
        round_won: false,
        board_state: nextBoardState,
      });
      if (error) {
        console.error('Error ending game after next keyword:', error);
        return;
      }
      const outcome = await advanceOutcome(updated);
      if (outcome === 'retry') continue;
      if (outcome === 'lost') return;
      if (playedEntry) {
        setPlayedKeywords(nextPlayed);
        setPlayerStats(nextPlayerStats);
      }
      return;
    }

    const { data: updated, error } = await applyAdvanceUpdate({
      game_status: 'in_round',
      current_guesser_id: pick.chosenGuesser.key,
      current_word: beginCluePhase(pick.selectedWord, parsedBoard.clueTimer),
      submitted_clues: [],
      invalid_clues: [],
      submitted_guess: null,
      round_won: false,
      word_list: pick.updatedWordList,
      player_word_counts: pick.updatedCounts,
      board_state: nextBoardState,
    });

    if (error) {
      console.error('Error advancing to next keyword:', error);
      return;
    }
    const outcome = await advanceOutcome(updated);
    if (outcome === 'retry') continue;
    if (outcome === 'lost') return;

    if (playedEntry) {
      setPlayedKeywords(nextPlayed);
      setPlayerStats(nextPlayerStats);
    }
    return;
    }
  };
  startNextRoundRef.current = startNextRound;

  const applyParsedBoard = (raw) => {
    const parsed = parseBoardState(raw);
    setPlayedKeywords(parsed.keywords);
    setPlayerStats(parsed.playerStats);
    setGuessTimer(parsed.guessTimer);
    setClueTimer(parsed.clueTimer);
    setTimerVote(parsed.timerVote);
    return parsed;
  };

  // Read-modify-write board_state under roomRevision so votes cannot clobber
  // a round advance (and the reverse). mutator returns the next parsed board,
  // { board, currentWord } when the running phase limit must be pinned, or
  // null to leave the row alone.
  const commitBoardState = (mutator) => {
    const run = async () => {
      if (!sessionId) return null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const { data, error } = await supabase
          .from('game_sessions')
          .select('board_state, game_status, current_word')
          .eq('id', sessionId)
          .single();
        if (error || !data) {
          console.error('Error reading room settings:', error);
          return null;
        }
        const parsed = parseBoardState(data.board_state);
        const session = { gameStatus: data.game_status, currentWord: data.current_word };
        const result = mutator(parsed, session);
        if (!result) return parsed;
        const nextBoard = result.board ?? result;
        const patch = { board_state: serializeBoardState(nextBoard) };
        const lockedText = result.currentWord
          ? String(keywordText(session.currentWord) ?? '').trim()
          : '';
        if (result.currentWord && lockedText) patch.current_word = result.currentWord;
        let query = supabase
          .from('game_sessions')
          .update(patch)
          .eq('id', sessionId);
        if (patch.current_word) {
          query = query
            .eq('game_status', session.gameStatus)
            .eq('current_word->>text', lockedText);
        }
        const { data: updated, error: writeError } = await filterBoardRevision(
          query,
          parsed.roomRevision
        ).select(patch.current_word ? 'board_state, current_word' : 'board_state');
        if (writeError) {
          console.error('Error saving room settings:', writeError);
          return null;
        }
        if (updated?.length) {
          if (patch.current_word && updated[0].current_word !== undefined) {
            setCurrentWord(updated[0].current_word);
          }
          return applyParsedBoard(updated[0].board_state);
        }
      }
      return null;
    };

    const queued = boardWriteChainRef.current.then(run, run);
    boardWriteChainRef.current = queued.then(() => {}, () => {});
    return queued;
  };

  // Pin the pre-vote limit onto the keyword when that phase is already running.
  // The room setting still updates, so the next time the phase starts it uses
  // the new value. A guess-timer vote during clue giving is not pinned here.
  const lockCurrentPhaseTimer = (vote, session) => {
    if (!session) return null;
    const target = timerVoteTarget(vote);
    const phaseIsCurrent = target === 'clue'
      ? session.gameStatus === 'in_round'
      : session.gameStatus === 'guesser_turn';
    if (!phaseIsCurrent) return null;
    const text = String(keywordText(session.currentWord) ?? '').trim();
    if (!text) return null;
    const key = target === 'clue' ? 'cluePhaseLimit' : 'guessPhaseLimit';
    const base = session.currentWord && typeof session.currentWord === 'object'
      ? { ...session.currentWord, text }
      : { text };
    if (phaseTimerLimitOf(base, key) !== undefined) return null;
    const limit = target === 'clue'
      ? normalizeClueTimer(vote.from)
      : normalizeGuessTimer(vote.from);
    return { ...base, [key]: limit };
  };

  const withPassedVote = (parsed, vote, session) => {
    const next = {
      ...parsed,
      roomRevision: parsed.roomRevision + 1,
      timerVote: {
        ...vote,
        status: 'passed',
        resolvedAt: getServerNowIso(),
      },
    };
    if (timerVoteTarget(vote) === 'clue') next.clueTimer = vote.to;
    else next.guessTimer = vote.to;
    const locked = lockCurrentPhaseTimer(vote, session);
    if (!locked) return next;
    return { board: next, currentWord: locked };
  };

  const proposeRoomTimer = (target, nextTimer) => {
    const isClue = target === 'clue';
    const normalized = isClue ? normalizeClueTimer(nextTimer) : normalizeGuessTimer(nextTimer);
    const current = isClue ? clueTimerRef.current : guessTimerRef.current;
    const unchanged = isClue
      ? clueTimersEqual(normalized, current)
      : guessTimersEqual(normalized, current);
    if (unchanged || timerVoteRef.current) return;
    const voteId = `vote_${CLIENT_ID}_${Date.now()}`;
    const proposerName = myUsernameRef.current;
    return commitBoardState((parsed, session) => {
      if (parsed.timerVote) return null;
      const serverCurrent = isClue ? parsed.clueTimer : parsed.guessTimer;
      const stillSame = isClue
        ? clueTimersEqual(parsed.clueTimer, normalized)
        : guessTimersEqual(parsed.guessTimer, normalized);
      if (stillSame) return null;
      const vote = {
        id: voteId,
        target: isClue ? 'clue' : 'guess',
        proposerKey: CLIENT_ID,
        proposerName,
        from: serverCurrent,
        to: normalized,
        startedAt: getServerNowIso(),
        resolvedAt: null,
        votes: { [CLIENT_ID]: 'for' },
        status: 'open',
      };
      if (voteReachesThreshold(vote, onlinePlayersRef.current)) {
        return withPassedVote(parsed, vote, session);
      }
      return {
        ...parsed,
        roomRevision: parsed.roomRevision + 1,
        timerVote: vote,
      };
    });
  };

  const castTimerVote = (choice) => {
    if (choice !== 'for' && choice !== 'against') return;
    return commitBoardState((parsed, session) => {
      const vote = parsed.timerVote;
      if (!vote || vote.status !== 'open') return null;
      if (vote.votes[CLIENT_ID] === choice) return null;
      const nextVote = { ...vote, votes: { ...vote.votes, [CLIENT_ID]: choice } };
      if (voteReachesThreshold(nextVote, onlinePlayersRef.current)) {
        return withPassedVote(parsed, nextVote, session);
      }
      return {
        ...parsed,
        roomRevision: parsed.roomRevision + 1,
        timerVote: nextVote,
      };
    });
  };

  const passTimerVoteIfThreshold = () => commitBoardState((parsed, session) => {
    const vote = parsed.timerVote;
    if (!vote || vote.status !== 'open') return null;
    if (!voteReachesThreshold(vote, onlinePlayersRef.current)) return null;
    return withPassedVote(parsed, vote, session);
  });

  const expireTimerVote = () => commitBoardState((parsed, session) => {
    const vote = parsed.timerVote;
    if (!vote || vote.status !== 'open' || !vote.startedAt) return null;
    const elapsed = (getServerNowMs() - Date.parse(vote.startedAt)) / 1000;
    if (elapsed < TIMER_VOTE_SECONDS) return null;
    if (voteReachesThreshold(vote, onlinePlayersRef.current)) {
      return withPassedVote(parsed, vote, session);
    }
    return {
      ...parsed,
      roomRevision: parsed.roomRevision + 1,
      timerVote: null,
    };
  });

  const clearPassedTimerVote = () => commitBoardState((parsed) => {
    const vote = parsed.timerVote;
    if (!vote || vote.status !== 'passed' || !vote.resolvedAt) return null;
    if (getServerNowMs() - Date.parse(vote.resolvedAt) < TIMER_VOTE_RESULT_MS) return null;
    return {
      ...parsed,
      roomRevision: parsed.roomRevision + 1,
      timerVote: null,
    };
  });

  expireTimerVoteRef.current = expireTimerVote;
  passTimerVoteRef.current = passTimerVoteIfThreshold;
  clearPassedTimerVoteRef.current = clearPassedTimerVote;

  useEffect(() => {
    if (!timerVote || timerVote.status !== 'open' || !timerVote.startedAt) return undefined;
    const startedMs = Date.parse(timerVote.startedAt);
    if (!Number.isFinite(startedMs)) return undefined;
    let pending = false;
    const tick = () => {
      if (pending) return;
      if ((getServerNowMs() - startedMs) / 1000 < TIMER_VOTE_SECONDS) return;
      pending = true;
      Promise.resolve(expireTimerVoteRef.current()).finally(() => {
        pending = false;
      });
    };
    tick();
    const interval = window.setInterval(tick, 200);
    return () => window.clearInterval(interval);
  }, [timerVote]);

  useEffect(() => {
    if (!timerVote || timerVote.status !== 'open') return undefined;
    if (voteReachesThreshold(timerVote, onlinePlayers)) {
      passTimerVoteRef.current();
    }
    return undefined;
  }, [timerVote, onlinePlayers]);

  useEffect(() => {
    if (!timerVote || timerVote.status !== 'passed' || !timerVote.resolvedAt) return undefined;
    const resolvedMs = Date.parse(timerVote.resolvedAt);
    if (!Number.isFinite(resolvedMs)) return undefined;
    const delay = Math.max(0, TIMER_VOTE_RESULT_MS - (getServerNowMs() - resolvedMs));
    const timeout = window.setTimeout(() => {
      clearPassedTimerVoteRef.current();
    }, delay);
    return () => window.clearTimeout(timeout);
  }, [timerVote]);

  const copySessionLink = async () => {
    if (!sessionId) return;

    const shareUrl = `${window.location.origin}${window.location.pathname}?sessionId=${sessionId}`;
    let copied = false;

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied) {
      const textarea = document.createElement('textarea');
      textarea.value = shareUrl;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '0';
      textarea.style.left = '0';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      copied = document.execCommand('copy');
      document.body.removeChild(textarea);
    }

    if (!copied) return;

    setLinkCopied(true);
    window.clearTimeout(copyResetRef.current);
    copyResetRef.current = window.setTimeout(() => setLinkCopied(false), 1600);
  };

  useEffect(() => {
    return () => window.clearTimeout(copyResetRef.current);
  }, []);

  // Handler for submitting edited username
  const handleSaveUsername = async (newName) => {
    const trimmed = newName.trim();
    if (!trimmed) return;

    localStorage.setItem('just_one_username', trimmed);
    setMyUsername(trimmed);

    // Re-track username but keep the original joinedAt (do not reset join order).
    if (channelRef.current) {
      if (joinedAtRef.current == null) {
        joinedAtRef.current = Date.now();
      }
      await channelRef.current.track({
        username: trimmed,
        joinedAt: joinedAtRef.current,
      });
    }

    setIsEditingName(false);
  };

  // Handle Start Game Button Click
  const handleStartGame = async () => {
    if (!sessionId || hasClickedStart) return;

    setHasClickedStart(true);
    const updatedRequesters = new Set(startRequesters);
    updatedRequesters.add(CLIENT_ID);
    setStartRequesters(updatedRequesters);

    // Broadcast my click to other clients
    if (channelRef.current) {
      await channelRef.current.send({
        type: 'broadcast',
        event: 'start_game_click',
        payload: { playerKey: CLIENT_ID },
      });
    }

    // If 2 or more players have clicked start, initialize round
    tryStartRoundIfReady(updatedRequesters);
  };

  const updateNewWord = (value) => {
    setNewWord(value);
    if (keywordError) setKeywordError('');
    // Keyword typing is setup-only (lobby / between-round game_over).
    const inSetup = gameStatus === 'lobby' || gameStatus === 'game_over';
    if (!inSetup) return;
    if (value) signalTyping();
    else clearTyping();
  };

  const persistNewKeyword = async (newEntry) => {
    if (!sessionId) return;

    const updatedWords = [...wordList, newEntry];
    setWordList(updatedWords);
    setNewWord('');
    setKeywordError('');
    clearTyping();

    const { error } = await supabase
      .from('game_sessions')
      .update({ word_list: updatedWords })
      .eq('id', sessionId);

    if (error) {
      console.error('Error adding word:', error);
      setWordList(wordList);
      return;
    }

    if (gameStatus === 'game_over' && roundCanStart(updatedWords, onlinePlayers)) {
      await startNextRound(updatedWords, onlinePlayers);
    }
  };

  const handleAddWord = async (e) => {
    e.preventDefault();
    const trimmed = normalizeKeyword(newWord);
    if (!trimmed || !sessionId) return;

    const alreadyInList = wordList.some((item) => normalizeKeyword(keywordText(item)) === trimmed);
    const alreadyPlayed = playedKeywords.some((item) => normalizeKeyword(keywordText(item)) === trimmed);
    if (alreadyInList) {
      setKeywordError('This keyword is already in the Shared Keyword List.');
      return;
    }
    if (alreadyPlayed) {
      setKeywordError('This keyword is already a past keyword.');
      return;
    }

    // Store word as an object with author details
    await persistNewKeyword({
      text: trimmed,
      authorId: CLIENT_ID,
      authorName: myUsername,
    });
  };

  // Pick a stock noun not already in the pool (or past keywords). Pool chips
  // store masked:true so everyone sees "?" until the word is drawn for a round.
  const handleAddRandomWord = async () => {
    if (!sessionId) return;

    const used = new Set([
      ...wordList.map((item) => normalizeKeyword(keywordText(item))),
      ...playedKeywords.map((item) => normalizeKeyword(keywordText(item))),
    ]);
    const available = STOCK_KEYWORDS.filter((word) => !used.has(normalizeKeyword(word)));
    if (available.length === 0) return;

    const picked = available[Math.floor(Math.random() * available.length)];
    await persistNewKeyword({
      text: normalizeKeyword(picked),
      authorId: CLIENT_ID,
      authorName: myUsername,
      masked: true,
    });
  };

  const handleRemoveWord = async (index) => {
    if (!sessionId || index < 0 || index >= wordList.length) return;

    const updatedWords = wordList.filter((_, i) => i !== index);
    setWordList(updatedWords);

    const { error } = await supabase
      .from('game_sessions')
      .update({ word_list: updatedWords })
      .eq('id', sessionId);

    if (error) {
      console.error('Error removing word:', error);
      setWordList(wordList);
    }
  };

  // Read-modify-write submitted_clues with CAS so concurrent take-backs / submits
  // do not clobber each other (last-write-wins on the whole array).
  const casUpdateSubmittedClues = async (expectedText, mutate, maxAttempts = 5) => {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const { data: row, error: readError } = await supabase
        .from('game_sessions')
        .select('submitted_clues, game_status, current_word')
        .eq('id', sessionId)
        .maybeSingle();

      if (readError) return { ok: false, error: readError, clues: null };
      if (!row || row.game_status !== 'in_round') {
        return { ok: false, error: null, clues: null, aborted: true };
      }
      if (String(keywordText(row.current_word) ?? '').trim() !== expectedText) {
        return { ok: false, error: null, clues: null, aborted: true };
      }
      if (isCluePhaseTimedOut(row.current_word)) {
        return { ok: false, error: null, clues: row.submitted_clues, aborted: true };
      }

      const prev = Array.isArray(row.submitted_clues) ? row.submitted_clues : [];
      const next = mutate(prev);
      if (next == null) {
        return { ok: false, error: null, clues: prev, aborted: true };
      }

      const unchanged =
        next.length === prev.length &&
        next.every(
          (c, i) =>
            c?.playerKey === prev[i]?.playerKey &&
            c?.clue === prev[i]?.clue &&
            c?.username === prev[i]?.username
        );
      if (unchanged) {
        return { ok: true, error: null, clues: prev };
      }

      // JSON.stringify is required: postgrest-js coerces a JS array via
      // String(value), so [] → "eq." and [{…}] → "eq.[object Object]", both
      // invalid JSON filters that make every CAS attempt fail (clue submit
      // optimistic UI then rolls back).
      const { data: updated, error } = await supabase
        .from('game_sessions')
        .update({ submitted_clues: next })
        .eq('id', sessionId)
        .eq('game_status', 'in_round')
        .eq('current_word->>text', expectedText)
        .eq('submitted_clues', JSON.stringify(prev))
        .select('submitted_clues');

      if (error) return { ok: false, error, clues: null };
      if (updated?.length) {
        return { ok: true, error: null, clues: updated[0].submitted_clues };
      }
      // CAS miss (another client changed submitted_clues) — retry.
    }
    return { ok: false, error: null, clues: null, aborted: true };
  };

  // Handle Giving a Clue (form submit, or Enter / blur on own CLUE card)
  const handleGiveClue = async (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    const trimmed = myClueInput.trim().replace(/\s+/g, '').toUpperCase();
    if (!trimmed || !sessionId || clueSubmitInFlightRef.current) return;
    if (isCluePhaseTimedOut(currentWord)) return;
    if (submittedClues.some((c) => c.playerKey === CLIENT_ID)) return;

    const expectedText = String(keywordText(currentWord) ?? '').trim();
    if (!expectedText) return;

    clearTyping();
    clueSubmitInFlightRef.current = true;

    const newClueEntry = {
      clue: trimmed,
      playerKey: CLIENT_ID,
      username: myUsername,
    };

    const optimistic = [...submittedClues, newClueEntry];
    setSubmittedClues(optimistic);
    setMyClueInput('');
    playClueLockIn(CLIENT_ID);

    try {
      const { ok, error, clues, aborted } = await casUpdateSubmittedClues(
        expectedText,
        (prev) => {
          if (prev.some((c) => c.playerKey === CLIENT_ID)) return prev;
          return [...prev, newClueEntry];
        }
      );

      if (error) {
        console.error('Error submitting clue:', error);
        setSubmittedClues((prev) => prev.filter((c) => c.playerKey !== CLIENT_ID));
        setMyClueInput(trimmed);
        return;
      }
      if (!ok || aborted) {
        // Keyword skipped / phase changed; realtime will resync.
        setSubmittedClues((prev) => prev.filter((c) => c.playerKey !== CLIENT_ID));
        return;
      }
      if (Array.isArray(clues)) setSubmittedClues(clues);
    } finally {
      clueSubmitInFlightRef.current = false;
    }
  };

  // Take back own clue while still waiting on other clue givers, then re-enter.
  const handleTakeBackClue = async () => {
    if (!sessionId || clueTakeBackInFlightRef.current) return;
    if (gameStatus !== 'in_round') return;

    const myClue = submittedClues.find((c) => c.playerKey === CLIENT_ID);
    if (!myClue || isOutOfTimeClue(myClue) || isCluePhaseTimedOut(currentWord)) return;

    const clueGiverCount = onlinePlayers.filter((p) => p.key !== currentGuesserId).length;
    if (clueGiverCount > 0 && submittedClues.length >= clueGiverCount) return;

    const expectedText = String(keywordText(currentWord) ?? '').trim();
    if (!expectedText) return;

    clueTakeBackInFlightRef.current = true;
    const snapshotBefore = submittedClues;

    // Optimistic unsubmit + clear draft so the own-entry card opens empty.
    setSubmittedClues((prev) => prev.filter((c) => c.playerKey !== CLIENT_ID));
    setMyClueInput('');

    try {
      const { ok, error, clues, aborted } = await casUpdateSubmittedClues(
        expectedText,
        (prev) => {
          if (!prev.some((c) => c.playerKey === CLIENT_ID)) return prev;
          // Once every clue giver has submitted, take-back is closed.
          if (clueGiverCount > 0 && prev.length >= clueGiverCount) return null;
          return prev.filter((c) => c.playerKey !== CLIENT_ID);
        }
      );

      if (error) {
        console.error('Error taking back clue:', error);
        setSubmittedClues(snapshotBefore);
        setMyClueInput('');
        return;
      }
      if (!ok || aborted) {
        // Too late (review started) or keyword/phase changed — restore or resync.
        if (Array.isArray(clues) && clues.some((c) => c.playerKey === CLIENT_ID)) {
          setSubmittedClues(clues);
          setMyClueInput('');
        } else if (!aborted) {
          setSubmittedClues(snapshotBefore);
          setMyClueInput('');
        }
        return;
      }
      if (Array.isArray(clues)) setSubmittedClues(clues);
    } finally {
      clueTakeBackInFlightRef.current = false;
    }
  };

  // Clue-giving "bonk": click an empty CLUE card to shake that giver's card
  // (all clients). Broadcast-only — no board_state write.
  // Card shake applies locally first so the bonker sees it without waiting
  // for the round-trip; own broadcast echo is ignored via `from`.
  // Own empty card is inline entry (not bonk) — self-bonk via that card dropped.
  const handleBonkClueGiver = (playerKey) => {
    if (!playerKey || !sessionId) return;
    if (gameStatus !== 'in_round') return;
    if (isCluePhaseTimedOut(currentWord)) return;
    if (playerKey === CLIENT_ID) return;
    if (submittedClues.some((c) => c.playerKey === playerKey)) return;

    applyClueCardBonk(playerKey);

    if (!channelRef.current) return;
    channelRef.current.send({
      type: 'broadcast',
      event: 'clue_bonk',
      payload: { playerKey, from: CLIENT_ID },
    });
  };

  const invalidClueSig = (list) => (Array.isArray(list) ? list.join('\u0000') : '');

  // Apply a list saved by someone else. Ignore it while this client is still
  // ahead of the database, and ignore an older list this client already left.
  const acceptRemoteInvalidClues = (next) => {
    const remote = Array.isArray(next) ? next : [];
    const remoteSig = invalidClueSig(remote);
    const localSig = invalidClueSig(invalidCluesRef.current);
    if (remoteSig === localSig) {
      supersededInvalidRef.current.clear();
      invalidWritePendingRef.current = false;
      return;
    }
    if (invalidWritePendingRef.current || supersededInvalidRef.current.has(remoteSig)) {
      return;
    }
    supersededInvalidRef.current.clear();
    invalidCluesRef.current = remote;
    setInvalidClues(remote);
  };
  const acceptRemoteInvalidRef = useRef(acceptRemoteInvalidClues);
  acceptRemoteInvalidRef.current = acceptRemoteInvalidClues;

  // Show the new visibility immediately, then save the latest list once.
  // Intermediate clicks are not written, so their echoes cannot flash the card.
  const persistInvalidClues = (next) => {
    const prevSig = invalidClueSig(invalidCluesRef.current);
    const nextSig = invalidClueSig(next);
    if (prevSig !== nextSig) supersededInvalidRef.current.add(prevSig);
    invalidCluesRef.current = next;
    setInvalidClues(next);
    invalidWritePendingRef.current = true;

    const targetSession = sessionId;
    invalidWriteTailRef.current = invalidWriteTailRef.current
      .catch(() => {})
      .then(async () => {
        if (invalidClueSig(invalidCluesRef.current) !== nextSig) return;
        try {
          const { error } = await supabase
            .from('game_sessions')
            .update({ invalid_clues: invalidCluesRef.current })
            .eq('id', targetSession);
          if (invalidClueSig(invalidCluesRef.current) !== nextSig) return;
          if (error) {
            console.error('Error updating clue visibility:', error);
            supersededInvalidRef.current.clear();
            invalidWritePendingRef.current = false;
            return;
          }
          invalidWritePendingRef.current = false;
        } catch (err) {
          console.error('Error updating clue visibility:', err);
          supersededInvalidRef.current.clear();
          invalidWritePendingRef.current = false;
        }
      });
  };

  // Toggle a clue's visibility state (between translucent/invisible and active)
  const handleToggleClueVisibility = (clueText) => {
    if (isGuesser || !sessionId) return;

    const normalized = normalizeClue(clueText);
    const current = invalidCluesRef.current;
    const updated = current.includes(normalized)
      ? current.filter((c) => c !== normalized)
      : [...current, normalized];

    persistInvalidClues(updated);
  };

  // Transition game phase when READY is clicked.
  // CAS on the current keyword so a concurrent SKIP KEYWORD is not overridden
  // into guesser_turn with a wiped clue list.
  // Stamps guesserTurnStartedAt (server-aligned ISO) on current_word so every
  // client — including late joiners — shares one countdown deadline.
  const handleConfirmCluesReady = async () => {
    if (!sessionId || readyDelaySeconds > 0) return;
    const expectedText = String(keywordText(currentWord) ?? '').trim();
    if (!expectedText) return;

    playReadyBtnPulse();
    await measureServerTimeOffset();

    const { data: row, error: rowError } = await supabase
      .from('game_sessions')
      .select('board_state, current_word, game_status')
      .eq('id', sessionId)
      .single();
    if (rowError || !row || row.game_status !== 'in_round') return;
    if (String(keywordText(row.current_word) ?? '').trim() !== expectedText) return;

    const baseWord =
      typeof row.current_word === 'object' && row.current_word
        ? row.current_word
        : { text: expectedText };

    await supabase
      .from('game_sessions')
      .update({
        game_status: 'guesser_turn',
        current_word: {
          ...baseWord,
          text: expectedText,
          guesserTurnStartedAt: getServerNowIso(),
          guessPhaseLimit: parseBoardState(row.board_state).guessTimer,
          timedOut: false,
          gaveUp: false,
        },
      })
      .eq('id', sessionId)
      .eq('game_status', 'in_round')
      .eq('current_word->>text', expectedText);
  };

  // 3. Trigger Clue Glow / Shine Effect for all players.
  // The clicker glows immediately; everyone else glows from the database update.
  const handleFlashClue = async (clueText) => {
    if (!sessionId) return;

    const flashId = `${Date.now()}-${++flashClearTokenRef.current}`;
    seenFlashIdsRef.current.add(flashId);
    const token = flashClearTokenRef.current;
    setFlashedClueText(clueText);
    setTimeout(() => {
      if (flashClearTokenRef.current === token) setFlashedClueText(null);
    }, CLUE_GLOW_MS);

    channelRef.current?.send({
      type: 'broadcast',
      event: 'clue_flash',
      payload: { clueText, flashId },
    });

    const { error } = await supabase
      .from('game_sessions')
      .update({
        last_flashed_clue: {
          clueText,
          timestamp: Date.now(),
          flashId,
        },
      })
      .eq('id', sessionId);

    if (error) console.error('Error flashing clue:', error);
  };

  // 4. Handle Guesser Submission
  const handleGuessSubmit = async (e) => {
    e.preventDefault();
    const trimmed = guessInput.trim().replace(/\s+/g, '').toUpperCase();
    if (!trimmed || !sessionId) return;
    if (isGuessRoundTimedOut(currentWord) || isGuessRoundGaveUp(currentWord)) return;

    const keyWordText = currentWord && typeof currentWord === 'object' ? currentWord.text : currentWord;
    const isMatch = trimmed.toLowerCase() === String(keyWordText ?? '').toLowerCase();

    // Optimistic local stop so the 31s timeout cannot blank the results panel
    // while the realtime echo is in flight.
    setSubmittedGuess(trimmed);
    submittedGuessRef.current = trimmed;

    // 1. Update database for ALL players to receive
    const { data, error } = await supabase
      .from('game_sessions')
      .update({
        submitted_guess: trimmed,
        round_won: isMatch,
      })
      .eq('id', sessionId)
      .eq('game_status', 'guesser_turn')
      .is('submitted_guess', null)
      .select('id');

    if (error) {
      console.error('Error submitting guess:', error);
      setSubmittedGuess(null);
      submittedGuessRef.current = null;
      return;
    }
    // Lost the race to timeout (or a duplicate submit) — resync from realtime.
    if (!data?.length) {
      setSubmittedGuess(null);
      submittedGuessRef.current = null;
      return;
    }

    if (isMatch) {
      setRoundWon(true);
      if (!victorySoundPlayedRef.current) {
        victorySoundPlayedRef.current = true;
        playVictorySound();
      }
    }
  };

  // 5. Handle "CLOSE ENOUGH" Override Action (clue givers only — conflict of interest for guesser)
  const handleCloseEnough = async () => {
    if (!sessionId || isGuesser) return;
    setRoundWon(true);
    if (!victorySoundPlayedRef.current) {
      victorySoundPlayedRef.current = true;
      playVictorySound();
    }

    await supabase
      .from('game_sessions')
      .update({ round_won: true })
      .eq('id', sessionId);
  };

  // 6. Handle "NEXT KEYWORD" Button Click (Advances Guesser & Word).
  // Concurrent clicks across clients are serialized in startNextRound via CAS
  // on current_word text + append-once dedupe into board_state.
  // Clue givers always; guesser on timeout / give-up / zero-visible-clue
  // losses and on exact-correct (or CLOSE ENOUGH) victory — not wrong-guess.
  const handleNextWord = async () => {
    if (!sessionId || advancingRoundRef.current) return;
    if (isGuesser) {
      const guesserMayAdvanceOnLoss =
        gameStatus === 'guesser_turn' &&
        !submittedGuess &&
        !roundWon &&
        (roundTimedOut || roundGaveUp || !hasVisibleGuessClues());
      const guesserMayAdvanceOnVictory =
        gameStatus === 'guesser_turn' && Boolean(submittedGuess) && roundWon;
      if (!guesserMayAdvanceOnLoss && !guesserMayAdvanceOnVictory) return;
    }
    playNextKeywordPulse();
    advancingRoundRef.current = true;

    const playedText = currentWord && typeof currentWord === 'object' ? currentWord.text : currentWord;
    const playedEntry = playedText
      ? { text: String(playedText).trim(), correct: Boolean(roundWon) }
      : null;

    // Find index of current guesser
    const currentGuesserIdx = onlinePlayers.findIndex((p) => p.key === currentGuesserId);

    // Reorder players array starting from the next player down the list
    const nextPlayersOrder = [
      ...onlinePlayers.slice(currentGuesserIdx + 1),
      ...onlinePlayers.slice(0, currentGuesserIdx + 1),
    ];

    // Reset round state variables in UI
    setSubmittedGuess(null);
    setRoundWon(false);
    setGuessInput('');

    try {
      // Call round setup helper
      await startNextRound(wordList, nextPlayersOrder, playedEntry);
    } finally {
      advancingRoundRef.current = false;
    }
  };

  // Clue-giver skip: replace the round keyword without scoring it.
  // Concurrent clicks are safe via compare-and-swap on current_word text +
  // guesser + in_round — only the first successful UPDATE wins.
  const handleSkipKeyword = async () => {
    if (!sessionId || skipKeywordInFlightRef.current) return;
    if (gameStatus !== 'in_round') return;
    if (CLIENT_ID === currentGuesserId) return;
    if (isCluePhaseTimedOut(currentWord)) return;
    // Skip window closes once check-clues / review starts.
    const clueGiverCount = onlinePlayers.filter((p) => p.key !== currentGuesserId).length;
    if (clueGiverCount > 0 && submittedClues.length >= clueGiverCount) return;

    const expectedText = String(keywordText(currentWord) ?? '').trim();
    const expectedGuesserId = currentGuesserId;
    if (!expectedText || !expectedGuesserId) return;

    skipKeywordInFlightRef.current = true;
    clearTyping();

    try {
      const { data: sessionData, error: fetchError } = await supabase
        .from('game_sessions')
        .select('word_list, player_word_counts, current_word, current_guesser_id, game_status, board_state')
        .eq('id', sessionId)
        .single();

      if (fetchError || !sessionData) {
        console.error('Error loading session for skip:', fetchError);
        return;
      }

      if (sessionData.game_status !== 'in_round') return;
      if (sessionData.current_guesser_id !== expectedGuesserId) return;
      if (String(keywordText(sessionData.current_word) ?? '').trim() !== expectedText) return;

      const availableWords = sessionData.word_list || [];
      const counts = sessionData.player_word_counts || {};
      const players = onlinePlayersRef.current;

      // Prefer keeping the same guesser; otherwise rotate like NEXT KEYWORD.
      const guesserIdx = players.findIndex((p) => p.key === expectedGuesserId);
      const playerList =
        guesserIdx >= 0
          ? [...players.slice(guesserIdx), ...players.slice(0, guesserIdx)]
          : players;

      const pick = pickGuesserAndWord(availableWords, playerList, counts);

      // CAS: UPDATE … WHERE id AND in_round AND same guesser AND same keyword text.
      // .select() returns rows only when the WHERE matched — empty means we lost the race.
      const applySkipUpdate = (patch) =>
        supabase
          .from('game_sessions')
          .update(patch)
          .eq('id', sessionId)
          .eq('game_status', 'in_round')
          .eq('current_guesser_id', expectedGuesserId)
          .eq('current_word->>text', expectedText)
          .select('id');

      if (pick.kind === 'game_over') {
        const { data: updated, error } = await applySkipUpdate({
          game_status: 'game_over',
          round_won: false,
          submitted_clues: [],
          invalid_clues: [],
          submitted_guess: null,
          current_word: null,
        });

        if (error) {
          console.error('Error ending game after skip:', error);
          return;
        }
        if (!updated?.length) return;
        return;
      }

      const { data: updated, error } = await applySkipUpdate({
        game_status: 'in_round',
        current_guesser_id: pick.chosenGuesser.key,
        current_word: beginCluePhase(
          pick.selectedWord,
          parseBoardState(sessionData.board_state).clueTimer
        ),
        submitted_clues: [],
        invalid_clues: [],
        submitted_guess: null,
        round_won: false,
        word_list: pick.updatedWordList,
        player_word_counts: pick.updatedCounts,
      });

      if (error) {
        console.error('Error skipping keyword:', error);
        return;
      }
      if (!updated?.length) return;

      setMyClueInput('');
    } finally {
      skipKeywordInFlightRef.current = false;
    }
  };

  // User details & round helpers
  const isGuesser = CLIENT_ID === currentGuesserId;
  const numClueGivers = onlinePlayers.filter((p) => p.key !== currentGuesserId).length;
  const mySubmittedClue = submittedClues.find((c) => c.playerKey === CLIENT_ID) || null;
  const hasSubmittedMyClue = Boolean(mySubmittedClue);
  const allCluesSubmitted = submittedClues.length >= numClueGivers && numClueGivers > 0;
  const clueTimedOut = isCluePhaseTimedOut(currentWord);
  const cluePhaseClosed = allCluesSubmitted || clueTimedOut;
  const canTakeBackClue =
    !isGuesser &&
    hasSubmittedMyClue &&
    !cluePhaseClosed &&
    gameStatus === 'in_round';

  // Clue-giving waiting cards: one slot per clue giver. Mask others' clues
  // in the UI only (guesser + peers see blank / ******; own card shows real text).
  // Roster is a union — presence alone can be empty/incomplete at paint time
  // (ClueCardsGrid returns null for []), which hid the whole grid.
  const EMPTY_CLUE_PLACEHOLDER = ''; // blank until a clue is submitted
  const clueGiverRoster = (() => {
    const byKey = new Map();
    const add = (key, username) => {
      if (!key || key === currentGuesserId) return;
      if (byKey.has(key)) return;
      byKey.set(key, {
        key,
        username: username || getPlayerName(key, 'Anonymous'),
      });
    };
    onlinePlayers.forEach((p) => add(p.key, p.username));
    // Lobby start clicks persist into the round — useful when presence lags.
    startRequesters.forEach((key) => add(key));
    submittedClues.forEach((c) => add(c?.playerKey, c?.username));
    if (!isGuesser) add(CLIENT_ID, myUsername);
    return Array.from(byKey.values());
  })();
  const clueGivingDisplayClues = clueGiverRoster.map((p) => {
    const submitted = submittedClues.find((c) => c.playerKey === p.key);
    const isOwn = p.key === CLIENT_ID && !isGuesser;
    const playerOnline = onlinePlayers.find((op) => op.key === p.key);
    let clue;
    if (!submitted?.clue) {
      clue = EMPTY_CLUE_PLACEHOLDER;
    } else if (isOutOfTimeClue(submitted)) {
      clue = submitted.clue;
    } else if (isOwn) {
      clue = submitted.clue;
    } else {
      clue = MASKED_CLUE_PLACEHOLDER;
    }
    // Hide status from real submitted text + synced invalid_clues so the
    // guesser's masked ****** cards mirror check-clues toggles live.
    // Never derived from the masked placeholder string.
    // Duplicate chrome waits until every clue giver has submitted (Check
    // Clues). Showing it earlier lets a giver who matched someone else
    // take their clue back and rewrite it.
    let hideStatus = null;
    if (submitted?.clue) {
      const norm = normalizeClue(submitted.clue);
      const isDup =
        allCluesSubmitted &&
        isExactDuplicateClue(submitted.clue, submittedClues);
      if (isOutOfTimeClue(submitted)) hideStatus = 'outOfTime';
      else if (isDup) hideStatus = 'duplicate';
      else if (allCluesSubmitted && invalidClues.includes(norm)) hideStatus = 'hidden';
    }
    return {
      playerKey: p.key,
      username: p.username,
      clue,
      hideStatus,
      // Clue-phase typing shows on the CLUE card, not the PLAYERS row.
      isTyping: Boolean(playerOnline?.isTyping) && !submitted?.clue,
    };
  });

  // Close skip affordance when check-clues starts (control unmounts too).
  useEffect(() => {
    if (cluePhaseClosed) setSkipKeywordAffordanceOpen(false);
  }, [cluePhaseClosed]);

  // Client-local delay before READY: starts when review UI appears
  // (all clues in), not from earlier page load / clue-giving wait.
  useEffect(() => {
    if (gameStatus !== 'in_round' || !cluePhaseClosed) {
      setReadyDelaySeconds(READY_FOR_GUESSER_DELAY_SECONDS);
      return undefined;
    }

    const startedAt = Date.now();
    setReadyDelaySeconds(READY_FOR_GUESSER_DELAY_SECONDS);

    const tick = () => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      setReadyDelaySeconds(
        Math.max(0, READY_FOR_GUESSER_DELAY_SECONDS - elapsed)
      );
    };

    tick();
    const interval = window.setInterval(tick, 250);
    return () => window.clearInterval(interval);
  }, [gameStatus, cluePhaseClosed, currentWordKey]);

  // Guesser give-up: stamp gaveUp on current_word (same sync pattern as
  // timedOut) so roundLost runs without wiping invalid_clues / visibility.
  const handleConfirmGiveUp = async () => {
    if (!sessionId || !isGuesser) return;
    if (gameStatusRef.current !== 'guesser_turn') return;
    if (submittedGuessRef.current || roundWonRef.current) return;

    const word = currentWordRef.current;
    if (typeof word !== 'object' || !word || word.gaveUp || word.timedOut) return;

    const expectedText = String(keywordText(word) ?? '').trim();
    if (!expectedText) return;

    setShowGiveUpConfirm(false);

    const { data, error } = await supabase
      .from('game_sessions')
      .update({
        current_word: { ...word, gaveUp: true },
      })
      .eq('id', sessionId)
      .eq('game_status', 'guesser_turn')
      .is('submitted_guess', null)
      .eq('current_word->>text', expectedText)
      .select('id');

    if (error) {
      console.error('Error recording give-up:', error);
      return;
    }
    if (data?.length) {
      setCurrentWord((prev) =>
        typeof prev === 'object' && prev ? { ...prev, gaveUp: true } : prev
      );
    }
  };

  // Auto-flag exact duplicate clues as invisible when all clues arrive
  useEffect(() => {
    if (
      gameStatus === 'in_round' &&
      cluePhaseClosed &&
      submittedClues.length > 0
    ) {
      const exactDupes = Array.from(getAutoDeduplicatedClues(submittedClues));
      const currentInvalid = invalidCluesRef.current;

      // Combine existing manually hidden clues with exact duplicate clues
      const combinedInvalid = Array.from(
        new Set([...currentInvalid, ...exactDupes])
      );

      // Only update if there are new duplicate items not yet present
      if (invalidClueSig(combinedInvalid) !== invalidClueSig(currentInvalid)) {
        persistInvalidClues(combinedInvalid);
      }
    }
  }, [cluePhaseClosed, submittedClues, gameStatus]);

  const exactDuplicateClues = getAutoDeduplicatedClues(submittedClues);
  const visibleClues = submittedClues.filter((c) => {
    if (!c?.clue || isOutOfTimeClue(c)) return false;
    const norm = normalizeClue(c.clue);
    return !invalidClues.includes(norm) && !exactDuplicateClues.has(norm);
  });
  const keyWordText = currentWord && typeof currentWord === 'object' ? currentWord.text : currentWord;
  const clueWordClass = 'text-2xl font-extrabold text-sky-400';
  const keywordClass = 'text-2xl font-extrabold text-amber-500';
  const isExactCorrectWin =
    Boolean(roundWon) &&
    Boolean(submittedGuess) &&
    String(submittedGuess).toLowerCase() === String(keyWordText ?? '').toLowerCase();
  const celebrateClass = isExactCorrectWin ? ' exact-correct-celebrate' : '';
  const nextKeywordBtnClass = `px-5 py-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold rounded-xl transition-all cursor-pointer shadow-lg active:scale-95 text-sm flex items-center gap-2${
    nextKeywordPulse ? ' btn-success-pulse' : ''
  }`;
  const pastKeywords = (Array.isArray(playedKeywords) ? playedKeywords : []).filter(
    (item) => item && typeof item.text === 'string' && item.text.trim()
  );
  const roundLost =
    gameStatus === 'guesser_turn' &&
    !submittedGuess &&
    !roundWon &&
    (visibleClues.length === 0 || roundTimedOut || roundGaveUp);
  // Result screens (submitted guess, CLOSE ENOUGH, give-up, timeout, zero-clue)
  // share one header. Active guessing keeps the role titles.
  const showRoundResult = Boolean(submittedGuess) || roundLost;
  const guessPhaseTitle = showRoundResult
    ? 'Round Result'
    : isGuesser
      ? 'Guess the Keyword'
      : 'Trust the Clues';

  useEffect(() => {
    if (!roundLost) lossPhraseRef.current = null;
  }, [roundLost]);

  useEffect(() => {
    if (roundLost || gameStatus !== 'guesser_turn' || submittedGuess) {
      setShowGiveUpConfirm(false);
      setGiveUpMenuOpen(false);
    }
  }, [roundLost, gameStatus, submittedGuess]);

  const currentLossPhrase = () => {
    if (roundTimedOut) return 'OUT OF TIME!';
    if (!lossPhraseRef.current) {
      lossPhraseRef.current = LOSS_PHRASES[Math.floor(Math.random() * LOSS_PHRASES.length)];
    }
    return lossPhraseRef.current;
  };

  // Solo, fresh room: lead with the gameplay trailer so a first-time host
  // sees how a round plays before inviting anyone.
  const trailerEligible =
    Boolean(sessionId) && !loading && onlinePlayers.length === 1 && playedKeywords.length === 0;
  const showTrailer = trailerEligible && trailerSettled;

  // Presence can briefly list only this client before peers sync, so wait for
  // the solo state to hold before showing the trailer (no flash for joiners).
  useEffect(() => {
    if (!trailerEligible) {
      setTrailerSettled(false);
      return undefined;
    }
    const id = setTimeout(() => setTrailerSettled(true), TRAILER_SETTLE_MS);
    return () => clearTimeout(id);
  }, [trailerEligible]);

  // Start the trailer with sound; browsers block unmuted autoplay until the
  // user has interacted with the page, so fall back to muted autoplay there
  // (the native controls let them unmute or pause).
  const trailerRef = useRef(null);
  useEffect(() => {
    const video = trailerRef.current;
    if (!showTrailer || !video) return;
    video.muted = false;
    video.play().catch(() => {
      video.muted = true;
      video.play().catch(() => {});
    });
  }, [showTrailer]);

  return (
    <div className="relative flex flex-col items-center min-h-screen bg-slate-900 text-slate-100 p-6 pb-6 md:pb-14">
      <header className="mb-8 text-center">
        <h1 className="game-title text-4xl">
          Just <span className="keyword-mark">One</span> Unlimited
        </h1>
        {sessionId && (
          <button
            type="button"
            onClick={copySessionLink}
            aria-label={linkCopied ? 'Room link copied' : 'Copy room link'}
            title={linkCopied ? 'Link copied' : 'Copy room link'}
            className="mt-2 inline-flex items-center gap-1.5 min-h-11 md:min-h-0 px-3 md:px-2 py-1 rounded-lg text-slate-400 hover:text-amber-300 hover:bg-slate-800 text-sm font-mono tracking-wide cursor-pointer transition-colors"
          >
            <span className="whitespace-nowrap">{linkCopied ? 'Link Copied!' : sessionId.slice(0, 8)}</span>
            {linkCopied ? (
              <svg className="w-4 h-4 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            ) : (
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
              </svg>
            )}
          </button>
        )}
      </header>

      {showTrailer && (
        <video
          ref={trailerRef}
          className="w-full max-w-4xl aspect-video mb-8 rounded-2xl border border-slate-700 shadow-xl bg-slate-950"
          src={`${import.meta.env.BASE_URL}trailer.mp4`}
          aria-label="Gameplay trailer"
          controls
          loop
          playsInline
          preload="auto"
        />
      )}

      {showTrailer && (
        <HowToPlay onCopyLink={copySessionLink} linkCopied={linkCopied} />
      )}

      {(gameStatus === 'in_round' || gameStatus === 'guesser_turn') && (
        <div className="w-full max-w-4xl md:hidden">
          <PlayerStrip
            players={onlinePlayers}
            guesserKey={currentGuesserId}
            myKey={CLIENT_ID}
            targetId="players-panel"
          />
        </div>
      )}

      {/* Main Layout Grid */}
      <div className="w-full max-w-4xl grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="md:col-span-2 flex flex-col gap-6">

          {/* GUESSER TURN PHASE: no clues left, so the round is lost */}
          {roundLost && (
            <div className="bg-slate-800 border border-slate-700 rounded-2xl p-6 flex flex-col gap-6 shadow-xl">
              <div className="flex items-center border-b border-slate-700 pb-4">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-sm font-bold text-slate-300 uppercase tracking-wider">
                    {guessPhaseTitle}
                  </span>
                </div>
              </div>
              <div className="flex flex-col items-center gap-6 bg-slate-900/80 border border-rose-500/30 p-8 rounded-2xl w-full max-w-xl mx-auto shadow-2xl text-center">
                <h2 className="text-3xl font-black text-rose-400 tracking-wider">
                  {currentLossPhrase()}
                </h2>
                <div className="bg-slate-900/80 px-6 py-3 rounded-xl border border-slate-700 min-w-0 max-w-full">
                  <p className="text-xs text-slate-400 uppercase tracking-widest">Keyword</p>
                  <ResultKeyword className={keywordClass}>
                    {keyWordText}
                  </ResultKeyword>
                </div>
                <ClueCardsGrid
                  clues={submittedClues}
                  invalidClues={invalidClues}
                  normalizeClue={normalizeClue}
                  isExactDuplicateClue={isExactDuplicateClue}
                  getPlayerName={getPlayerName}
                  clueWordClass={clueWordClass}
                />
                {/* Timeout / give-up / zero-clue loss: both sides see NEXT KEYWORD */}
                <button
                  type="button"
                  onClick={handleNextWord}
                  className={`mt-2 ${nextKeywordBtnClass}`}
                >
                  <span>NEXT KEYWORD</span>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="3">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M13 5l7 7-7 7M5 5l7 7-7 7" />
                  </svg>
                </button>
              </div>
            </div>
          )}

          {/* GUESSER TURN PHASE */}
          {gameStatus === 'guesser_turn' && visibleClues.length > 0 && !roundGaveUp && (!roundTimedOut || submittedGuess) && (
            <>
            <div className="bg-slate-800 border border-slate-700 rounded-2xl p-6 flex flex-col gap-6 shadow-xl relative">

              {/* Timer & Phase Header */}
              <div className="flex items-center justify-between border-b border-slate-700 pb-4 gap-4">
                <div className="flex items-center gap-2 min-w-0">
                  {!showRoundResult && (
                    <span className={`w-2.5 h-2.5 rounded-full animate-ping shrink-0 ${isGuesser ? 'bg-emerald-500' : 'bg-amber-400'}`}></span>
                  )}
                  <span className="text-sm font-bold text-slate-300 uppercase tracking-wider">
                    {guessPhaseTitle}
                  </span>
                </div>
                {!showRoundResult && !isInfiniteGuessTimer(activeGuessLimit) && (
                  <div
                    className={`guess-countdown ${guessCountdownSeconds <= 5 ? 'guess-countdown--urgent' : ''} ${guessCountdownSeconds === 0 ? 'guess-countdown--zero' : ''}`}
                    role="timer"
                    aria-live="polite"
                    aria-atomic="true"
                    aria-label={`${guessCountdownSeconds} seconds remaining`}
                  >
                    <svg className="guess-countdown__ring" viewBox="0 0 36 36" aria-hidden="true">
                      <circle className="guess-countdown__track" cx="18" cy="18" r="15.5" />
                      <circle
                        className="guess-countdown__progress"
                        cx="18"
                        cy="18"
                        r="15.5"
                        style={{
                          strokeDasharray: `${guessCountdownProgress * 97.4} 97.4`,
                        }}
                      />
                    </svg>
                    <span className="guess-countdown__value">{guessCountdownSeconds}</span>
                  </div>
                )}
              </div>

              {/* SUB-PHASE A: GUESS IN PROGRESS (No guess submitted yet) */}
              {!submittedGuess ? (
                <div className="flex flex-col gap-6">

                  {/* Guesser Input Form (Only visible to the Guesser) */}
                  {isGuesser && (
                    <div className="flex flex-col gap-3 w-full">
                      <form onSubmit={handleGuessSubmit} className="flex flex-col sm:flex-row gap-2 sm:gap-0 w-full">
                        <input
                          type="text"
                          value={guessInput}
                          onChange={(e) => setGuessInput(e.target.value.replace(/\s+/g, '').toUpperCase())}
                          aria-label="Guess keyword"
                          className={`flex-1 min-w-0 text-center bg-slate-800 border border-slate-600 sm:border-r-0 rounded-xl sm:rounded-l-xl sm:rounded-r-none px-3 py-3 focus:outline-none focus:border-amber-400 uppercase ${keywordClass}`}
                        />
                        <button
                          type="submit"
                          className="px-5 py-3 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold rounded-xl sm:rounded-r-xl sm:rounded-l-none transition-all cursor-pointer whitespace-nowrap shadow-md active:scale-95"
                        >
                          GUESS KEYWORD
                        </button>
                      </form>
                      <div
                        ref={giveUpMenuAnchorRef}
                        className="relative self-center"
                        onMouseEnter={() => setGiveUpMenuOpen(true)}
                        onMouseLeave={() => setGiveUpMenuOpen(false)}
                      >
                        <button
                          type="button"
                          onClick={() => setGiveUpMenuOpen((open) => !open)}
                          aria-expanded={giveUpMenuOpen}
                          aria-controls="give-up-menu"
                          aria-haspopup="menu"
                          aria-label="More options"
                          className="min-w-11 min-h-11 md:min-w-0 md:min-h-0 px-2 py-1 text-sm font-semibold leading-none text-slate-500 hover:text-slate-300 transition-colors cursor-pointer touch-manipulation focus:outline-none focus-visible:text-slate-300"
                        >
                          ⋯
                        </button>
                        <div
                          id="give-up-menu"
                          role="menu"
                          className={`absolute left-1/2 top-full z-10 -translate-x-1/2 pt-0.5 transition-all duration-150 ${
                            giveUpMenuOpen
                              ? 'pointer-events-auto translate-y-0 opacity-100'
                              : 'pointer-events-none -translate-y-1 opacity-0'
                          }`}
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setGiveUpMenuOpen(false);
                              setShowGiveUpConfirm(true);
                            }}
                            className="whitespace-nowrap min-h-11 md:min-h-0 px-3 md:px-2 py-1 text-xs font-medium text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
                          >
                            Give up
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Visible Clues Grid (Shown to BOTH Guesser and Clue Givers) */}
                  <div className="flex flex-col gap-3">
                    <div className="grid grid-cols-2 gap-3">
                      {visibleClues.map((c, idx) => {
                        const isFlashed = flashedClueText === c.clue;

                        return (
                          <div
                            key={idx}
                            onClick={() => !isGuesser && handleFlashClue(c.clue)}
                            className={`p-4 rounded-xl text-center border transition-all select-none relative overflow-hidden ${!isGuesser ? 'cursor-pointer' : 'cursor-default'
                              } ${isFlashed
                                ? 'bg-slate-900 border-sky-400 shadow-[0_0_25px_rgba(56,189,248,0.85)] scale-105 z-10'
                                : 'bg-slate-700/80 border-slate-600/80 text-slate-100'
                              }`}
                          >
                            <p className={clueWordClass}>
                              {c.clue}
                            </p>
                            <p className="text-xs italic mt-1 text-slate-300">
                              by {getPlayerName(c.playerKey, c.username)}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                </div>
              ) : (
                /* SUB-PHASE B: GUESS SUBMITTED / RESULTS VIEW (Shown to ALL PLAYERS) */
                <div className="flex flex-col items-center gap-6 text-center py-4 w-full">

                  {/* CASE 1 OR OVERRIDDEN: VICTORY STATE */}
                  {roundWon ? (
                    <div className="flex flex-col items-center gap-4 bg-emerald-500/10 border border-emerald-500/40 p-8 rounded-2xl w-full max-w-xl shadow-2xl animate-fade-in">
                      <span className="text-5xl">🎉</span>
                      <h2 className={`text-3xl font-black text-emerald-400 tracking-wider${celebrateClass}`}>
                        {currentWinPhrase()}
                      </h2>
                      <div className="bg-slate-900/80 px-6 py-3 rounded-xl border border-slate-700 min-w-0 max-w-full">
                        <p className="text-xs text-slate-400 uppercase tracking-widest">Keyword</p>
                        <ResultKeyword className={`${keywordClass}${celebrateClass}`}>
                          {keyWordText}
                        </ResultKeyword>
                      </div>
                      <ClueCardsGrid
                        clues={submittedClues}
                        invalidClues={invalidClues}
                        normalizeClue={normalizeClue}
                        isExactDuplicateClue={isExactDuplicateClue}
                        getPlayerName={getPlayerName}
                        clueWordClass={clueWordClass}
                      />

                      {/* Exact-correct victory: guesser and clue givers both see NEXT KEYWORD */}
                      <button
                        type="button"
                        onClick={handleNextWord}
                        className={`mt-4 ${nextKeywordBtnClass}`}
                      >
                        <span>NEXT KEYWORD</span>
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="3">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M13 5l7 7-7 7M5 5l7 7-7 7" />
                        </svg>
                      </button>
                    </div>
                  ) : (
                    /* CASE 2: INCORRECT GUESS STATE */
                    <div className="flex flex-col items-center gap-6 bg-slate-900/80 border border-rose-500/30 p-8 rounded-2xl w-full max-w-xl shadow-2xl">
                      <div className="grid grid-cols-1 sm:grid-cols-[minmax(7rem,2fr)_minmax(12rem,3fr)] gap-4 w-full">
                        <div className="bg-slate-800 p-4 rounded-xl border border-slate-700 min-w-0">
                          <p className="text-xs text-slate-400 uppercase tracking-wider">Guess</p>
                          <p className="text-2xl font-bold text-rose-400 truncate">{submittedGuess}</p>
                        </div>
                        <div className="bg-slate-800 p-4 rounded-xl border border-slate-700 min-w-0">
                          <p className="text-xs text-slate-400 uppercase tracking-wider">Keyword</p>
                          <ResultKeyword className={keywordClass}>
                            {keyWordText}
                          </ResultKeyword>
                        </div>
                      </div>
                      <ClueCardsGrid
                        clues={submittedClues}
                        invalidClues={invalidClues}
                        normalizeClue={normalizeClue}
                        isExactDuplicateClue={isExactDuplicateClue}
                        getPlayerName={getPlayerName}
                        clueWordClass={clueWordClass}
                      />

                      {!isGuesser && (
                        <div className="flex flex-wrap sm:flex-nowrap gap-3 w-full">
                          <button
                            type="button"
                            onClick={handleCloseEnough}
                            className="flex-1 px-5 py-2.5 bg-slate-800 hover:bg-slate-700 border border-slate-600 hover:border-slate-500 text-slate-300 hover:text-slate-100 font-bold rounded-xl transition-colors cursor-pointer text-sm flex items-center justify-center"
                          >
                            CLOSE ENOUGH
                          </button>

                          <button
                            onClick={handleNextWord}
                            className={`flex-1 ${nextKeywordBtnClass} justify-center`}
                          >
                            <span>NEXT KEYWORD</span>
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="3">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M13 5l7 7-7 7M5 5l7 7-7 7" />
                            </svg>
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
            {!submittedGuess && !isGuesser && (
              <AddMoreKeywordsCard
                newWord={newWord}
                setNewWord={updateNewWord}
                onAddWord={handleAddWord}
                onAddRandomWord={handleAddRandomWord}
                onRemoveWord={handleRemoveWord}
                wordList={wordList}
                getPlayerName={getPlayerName}
                currentUserId={CLIENT_ID}
                keywordError={keywordError}
              />
            )}
            </>
          )}

          {/* GAME OVER VIEW */}
          {/* 1. GAME OVER VIEW */}
          {gameStatus === 'game_over' ? (
            <>
              <div className="bg-slate-800 border border-slate-700 rounded-2xl p-12 text-center shadow-2xl">
                <h2 className="text-5xl font-extrabold text-red-500 mb-4 tracking-wider">
                  NO KEYWORDS LEFT
                </h2>
                <p className="text-slate-300">
                  Add more keywords to continue.
                </p>
              </div>
              <WordSubmissionWidget
                newWord={newWord}
                setNewWord={updateNewWord}
                onAddWord={handleAddWord}
                onAddRandomWord={handleAddRandomWord}
                onRemoveWord={handleRemoveWord}
                wordList={wordList}
                getPlayerName={getPlayerName}
                currentUserId={CLIENT_ID}
                keywordError={keywordError}
              />
            </>
          ) : gameStatus === 'in_round' ? (
            /* MAIN GAME DIV */
            <>
            <div className="bg-slate-800 border border-slate-700 rounded-2xl p-6 flex flex-col gap-6 shadow-xl">
              <div className="flex items-center justify-between border-b border-slate-700 pb-4">
                <div className="flex items-center gap-2">
                  <span className={`w-2.5 h-2.5 rounded-full animate-ping ${isGuesser ? 'bg-yellow-400' : 'bg-emerald-500'}`}></span>
                  <span className="text-sm font-bold text-slate-300 uppercase tracking-wider">
                    {isGuesser
                      ? 'Wait for Clues'
                      : cluePhaseClosed
                        ? 'Check Clues'
                        : 'Give a Clue'}
                  </span>
                </div>
                {!isInfiniteGuessTimer(activeClueLimit) && !cluePhaseClosed ? (
                  <div
                    className={`guess-countdown ${clueCountdownSeconds <= 5 ? 'guess-countdown--urgent' : ''} ${clueCountdownSeconds === 0 ? 'guess-countdown--zero' : ''}`}
                    role="timer"
                    aria-live="polite"
                    aria-atomic="true"
                    aria-label={`${clueCountdownSeconds} seconds remaining`}
                  >
                    <svg className="guess-countdown__ring" viewBox="0 0 36 36" aria-hidden="true">
                      <circle className="guess-countdown__track" cx="18" cy="18" r="15.5" />
                      <circle
                        className="guess-countdown__progress"
                        cx="18"
                        cy="18"
                        r="15.5"
                        style={{
                          strokeDasharray: `${clueCountdownProgress * 97.4} 97.4`,
                        }}
                      />
                    </svg>
                    <span className="guess-countdown__value">{clueCountdownSeconds}</span>
                  </div>
                ) : (
                  <div className="font-mono text-base font-bold bg-slate-900 border border-slate-700 px-3 py-1 rounded-lg text-slate-100">
                    ⏱️ {clueWaitSeconds}s
                  </div>
                )}
              </div>
              {isGuesser ? (
                /* GUESSER VIEW */
                <div className="flex flex-col gap-6">
                  {/* Masked keyword card — same chrome as clue givers; never reveal the word or submitter */}
                  <div
                    key={`kw-${currentWordKey}`}
                    className="text-center bg-slate-900/60 p-6 rounded-xl border border-slate-700 round-enter-keyword"
                  >
                    <p className="text-xs text-slate-400 uppercase tracking-widest mb-1">
                      Keyword
                    </p>
                    <p className={keywordClass} aria-label="Keyword hidden">
                      ******
                    </p>
                  </div>
                  <ClueCardsGrid
                    key={`clues-${currentWordKey}`}
                    clues={clueGivingDisplayClues}
                    getPlayerName={getPlayerName}
                    clueWordClass={clueWordClass}
                    waitingDisplay
                    onBonk={handleBonkClueGiver}
                    bonkingPlayerKey={clueCardBonkingKey}
                    staggerEnter
                  />
                </div>
              ) : (
                /* CLUE GIVER VIEW */
                <div className="flex flex-col gap-6">
                  {/* Chosen Word Banner — skip hover/tap only during clue-giving (not check-clues) */}
                  <div
                    key={`kw-${currentWordKey}`}
                    className="text-center bg-slate-900/60 p-6 rounded-xl border border-slate-700 round-enter-keyword"
                  >
                    <p className="text-xs text-slate-400 uppercase tracking-widest mb-1">
                      Keyword
                    </p>
                    {!cluePhaseClosed ? (
                      <div
                        ref={skipKeywordAnchorRef}
                        className="relative inline-flex flex-col items-center"
                        onMouseEnter={() => setSkipKeywordAffordanceOpen(true)}
                        onMouseLeave={() => setSkipKeywordAffordanceOpen(false)}
                      >
                        <button
                          type="button"
                          onClick={() => setSkipKeywordAffordanceOpen(true)}
                          className={`${keywordClass} cursor-pointer touch-manipulation transition-colors hover:text-amber-400 focus:outline-none focus-visible:text-amber-400`}
                          aria-expanded={skipKeywordAffordanceOpen}
                          aria-controls="skip-keyword-affordance"
                          aria-label={`Keyword ${keyWordText}. Show skip option.`}
                        >
                          {keyWordText}
                        </button>
                        <div
                          id="skip-keyword-affordance"
                          className={`absolute left-1/2 top-full z-10 -translate-x-1/2 pt-1.5 transition-all duration-150 ${
                            skipKeywordAffordanceOpen
                              ? 'pointer-events-auto translate-y-0 opacity-100'
                              : 'pointer-events-none -translate-y-1 opacity-0'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={handleSkipKeyword}
                            className="whitespace-nowrap rounded-md border border-slate-700/70 bg-slate-950/95 min-h-11 md:min-h-0 px-3 md:px-2.5 py-1 text-xs md:text-[11px] font-medium uppercase tracking-wider text-slate-500 shadow-lg backdrop-blur-sm transition-colors hover:border-slate-600 hover:text-slate-200 cursor-pointer"
                          >
                            SKIP KEYWORD
                          </button>
                        </div>
                      </div>
                    ) : (
                      <p className={keywordClass}>{keyWordText}</p>
                    )}
                    {currentWord && typeof currentWord === 'object' && (
                      <p className="text-xs italic text-slate-400 mt-2">
                        {currentWord.masked
                          ? 'From stock words'
                          : `Submitted by ${getPlayerName(currentWord.authorId, currentWord.authorName)}`}
                      </p>
                    )}
                  </div>

                  {/* Waiting clue cards — own empty = inline entry; others bonk; own submitted = take-back */}
                  {!cluePhaseClosed && (
                    <ClueCardsGrid
                      key={`clues-${currentWordKey}`}
                      clues={clueGivingDisplayClues}
                      getPlayerName={getPlayerName}
                      clueWordClass={clueWordClass}
                      waitingDisplay
                      ownPlayerKey={CLIENT_ID}
                      takeBackPlayerKey={canTakeBackClue ? CLIENT_ID : null}
                      onTakeBack={canTakeBackClue ? handleTakeBackClue : null}
                      clueDraft={!hasSubmittedMyClue ? myClueInput : ''}
                      onClueDraftChange={
                        !hasSubmittedMyClue
                          ? (next) => {
                              setMyClueInput(next);
                              if (next) signalTyping();
                              else clearTyping();
                            }
                          : null
                      }
                      onClueDraftSubmit={!hasSubmittedMyClue ? handleGiveClue : null}
                      onBonk={handleBonkClueGiver}
                      bonkingPlayerKey={clueCardBonkingKey}
                      lockInPlayerKey={clueLockInKey}
                      staggerEnter
                    />
                  )}

                  {/* Clue rules: clue givers only, Give a Clue phase — below CLUE cards */}
                  {!cluePhaseClosed && <ClueRulesExpander />}

                  {/* Check clues: same CLUE card grid as clue-giving, then review + READY */}
                  {cluePhaseClosed && (
                    <>
                      <ClueCardsGrid
                        clues={submittedClues}
                        invalidClues={invalidClues}
                        normalizeClue={normalizeClue}
                        isExactDuplicateClue={isExactDuplicateClue}
                        getPlayerName={getPlayerName}
                        clueWordClass={clueWordClass}
                        interactive
                        isGuesser={isGuesser}
                        onToggleClue={handleToggleClueVisibility}
                      />

                      <div className="flex flex-col items-center gap-3 text-center">
                        <h3 className="text-sm text-slate-400">
                          Hide repeated or invalid clues
                        </h3>

                        {/* READY — muted + countdown text for READY_FOR_GUESSER_DELAY_SECONDS */}
                        <button
                          type="button"
                          onClick={handleConfirmCluesReady}
                          disabled={readyDelaySeconds > 0}
                          aria-busy={readyDelaySeconds > 0}
                          className={`px-5 py-2.5 bg-emerald-500 hover:bg-emerald-400 disabled:hover:bg-emerald-500 disabled:opacity-60 disabled:cursor-not-allowed disabled:active:scale-100 text-slate-950 font-extrabold rounded-xl transition-all cursor-pointer shadow-lg active:scale-95 text-sm select-none${
                            readyBtnPulse ? ' btn-success-pulse' : ''
                          }`}
                        >
                          {readyDelaySeconds > 0
                            ? `READY (${readyDelaySeconds})`
                            : 'READY'}
                        </button>
                      </div>

                      {/* Same shared Clue rules expander as Give a Clue — below READY */}
                      <ClueRulesExpander />
                    </>
                  )}
                </div>
              )}
            </div>
            {isGuesser && (
              <AddMoreKeywordsCard
                newWord={newWord}
                setNewWord={updateNewWord}
                onAddWord={handleAddWord}
                onAddRandomWord={handleAddRandomWord}
                onRemoveWord={handleRemoveWord}
                wordList={wordList}
                getPlayerName={getPlayerName}
                currentUserId={CLIENT_ID}
                keywordError={keywordError}
              />
            )}
            </>
          ) : gameStatus === 'lobby' ? (

            /* LOBBY VIEW: Word Submission & Start Game */
            <div className="flex flex-col gap-6">

              {/* Start Game Action Control */}
              <div className="flex flex-col items-center justify-center p-6 bg-slate-800 rounded-xl border border-slate-700 shadow-xl">
                {/* Scenario A: This player has clicked START GAME */}
                {hasClickedStart ? (
                  <button
                    disabled
                    className="w-full py-4 px-6 font-extrabold text-lg rounded-xl transition-all bg-slate-700 text-amber-400 border border-amber-500/30 shadow-lg cursor-not-allowed select-none tracking-wide"
                  >
                    STARTING SOON{animatedDots}
                  </button>
                ) : (
                  /* Scenario B: Button active or glowing call-to-action for other players */
                  <button
                    onClick={handleStartGame}
                    disabled={wordList.length < 5}
                    className={`w-full py-4 px-6 font-extrabold text-lg rounded-xl transition-all shadow-lg ${wordList.length < 5
                      ? 'bg-slate-700 text-slate-500 cursor-not-allowed border border-slate-600'
                      : startRequesters.size > 0
                        ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-[0_0_25px_rgba(16,185,129,0.7)] animate-pulse border-2 border-emerald-300 scale-[1.02] cursor-pointer'
                        : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-emerald-950/20 active:scale-[0.98] cursor-pointer'
                      }`}
                  >
                    START GAME
                  </button>
                )}

                {/* Status Helper Message (Only shown when under 5 words) */}
                {wordList.length < 5 && (
                  <p className="text-xs text-amber-400/80 mt-5 font-medium flex items-center gap-1.5">
                    5+ words to start ({wordList.length}/5 added)
                  </p>
                )}
              </div>

              <WordSubmissionWidget
                newWord={newWord}
                setNewWord={updateNewWord}
                onAddWord={handleAddWord}
                onAddRandomWord={handleAddRandomWord}
                onRemoveWord={handleRemoveWord}
                wordList={wordList}
                getPlayerName={getPlayerName}
                currentUserId={CLIENT_ID}
                keywordError={keywordError}
              />

            </div>
          ) : null}
        </div>

        {/* Players column */}
        <div className="flex flex-col gap-6">
          <div id="players-panel" className="scroll-mt-4 bg-slate-800 border border-slate-700 rounded-xl p-5 flex flex-col h-fit">
            <div className="text-sm font-semibold mb-4 text-slate-200 flex items-center gap-2">
              <span className="uppercase">Players ({onlinePlayers.length})</span>
            </div>

            <div className="flex flex-col gap-2.5">
              {onlinePlayers.map((playerObj) => {
                const isMe = playerObj.key === CLIENT_ID;
                const isGuesserPlayer = playerObj.key === currentGuesserId;
                const stats = playerStats[playerObj.key] || emptyPlayerStat();
                const clueSuccessPct = statPercent(
                  stats.successfulClues,
                  stats.cluesGiven
                );
                const guessSuccessPct = statPercent(
                  stats.correctGuesses,
                  stats.guessesMade
                );
                const isEntering = enteringPlayerKeys.has(playerObj.key);

                return (
                  <div
                    key={playerObj.key}
                    className={`flex flex-col${isEntering ? ' player-row-enter' : ''}`}
                  >
                    {isMe && isEditingName ? (
                      <input
                        ref={editInputRef}
                        type="text"
                        value={tempName}
                        onChange={(e) => setTempName(e.target.value)}
                        onBlur={() => handleSaveUsername(tempName)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            handleSaveUsername(tempName);
                          }
                        }}
                        className="w-full bg-slate-900 text-amber-300 px-3 py-2 rounded-lg border-2 border-amber-400 focus:outline-none text-base md:text-sm font-medium shadow-inner"
                      />
                    ) : (
                      <div
                        onClick={() => {
                          if (isMe) {
                            setTempName(myUsername);
                            setIsEditingName(true);
                          }
                        }}
                        className={`p-2.5 rounded-lg border text-sm font-medium flex items-center justify-between gap-2 transition-all ${isMe
                          ? 'border-amber-500/30 bg-amber-500/10 text-amber-300 cursor-pointer hover:border-amber-400/80'
                          : 'border-slate-700/50 bg-slate-700/30 text-slate-300'
                          }`}
                      >
                        <span className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span
                            className="truncate min-w-0"
                            title={`${playerObj.username}${isMe ? ' (You)' : ''}`}
                          >
                            {playerObj.username} {isMe && '(You)'}
                          </span>
                          {(clueSuccessPct != null || guessSuccessPct != null) && (
                            <span className="flex items-center gap-1 shrink-0">
                              <PlayerStatPct
                                value={clueSuccessPct}
                                label="Successful clues given"
                                colorClass="text-sky-400"
                              />
                              <PlayerStatPct
                                value={guessSuccessPct}
                                label="Correct guesses"
                                colorClass="text-amber-500"
                              />
                            </span>
                          )}
                        </span>

                        <span className="flex items-center gap-1.5 shrink-0">
                          {/* Setup keyword typing stays on PLAYERS; clue typing lives on CLUE cards. */}
                          {playerObj.isTyping &&
                            (gameStatus === 'lobby' || gameStatus === 'game_over') && (
                            <span
                              className="typing-indicator"
                              aria-label="typing"
                              title="Typing"
                            >
                              <span className="typing-dot" />
                              <span className="typing-dot" />
                              <span className="typing-dot" />
                            </span>
                          )}
                          {isGuesserPlayer && (
                            <span className="text-xs sm:text-[10px] font-bold uppercase tracking-wider bg-amber-500 text-slate-950 px-1.5 py-0.5 rounded">
                              Guesser
                            </span>
                          )}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <PastKeywordsWidget
            keywords={pastKeywords}
            players={onlinePlayers.map((player) => ({
              key: player.key,
              username: player.username,
              isMe: player.key === CLIENT_ID,
            }))}
          />
        </div>
      </div>

      <RoomSettings
        guessTimer={guessTimer}
        clueTimer={clueTimer}
        timerVote={timerVote}
        onlinePlayers={onlinePlayers}
        myPlayerKey={CLIENT_ID}
        getPlayerName={getPlayerName}
        onPropose={proposeRoomTimer}
        onCastVote={castTimerVote}
      />
      {/* Phones: credit, feedback and version sit at the end of the page.
          Desktop: `contents` lets each keep its own fixed corner. */}
      <footer className="mt-auto pt-10 w-full flex flex-col items-center gap-2 md:contents">
        <a
          href="https://boardgamegeek.com/boardgame/254640/just-one"
          target="_blank"
          rel="noopener noreferrer"
          className="md:fixed md:bottom-3 md:left-1/2 z-20 md:w-max max-w-[calc(100%-2rem)] md:-translate-x-1/2 text-center text-xs italic leading-relaxed text-slate-400/60 underline-offset-2 hover:text-slate-200 hover:underline"
        >
          based on Just One designed by Ludovic Roudy & Bruno Sautter
        </a>
        <div className="flex items-center gap-3 md:contents">
          <FeedbackWidget />
          <VersionChangelogWidget />
        </div>
      </footer>

      {showGiveUpConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4"
          role="presentation"
          onClick={() => setShowGiveUpConfirm(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="give-up-title"
            className="w-full max-w-sm rounded-2xl border border-slate-700 bg-slate-800 p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="give-up-title" className="text-xl font-bold text-slate-100">
              Give up this round?
            </h2>
            <p className="mt-2 text-sm text-slate-400">
              The round ends as a loss. The keyword will be revealed.
            </p>
            <div className="mt-6 flex gap-3">
              <button
                type="button"
                onClick={() => setShowGiveUpConfirm(false)}
                className="flex-1 px-4 py-2.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-slate-100 font-semibold transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmGiveUp}
                className="flex-1 px-4 py-2.5 rounded-xl bg-slate-600 hover:bg-slate-500 text-slate-200 font-semibold border border-slate-500 transition-colors cursor-pointer"
              >
                Give up
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}