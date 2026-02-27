/**
 * AudioChordDetector.js
 *
 * Detects guitar chords (Em, C, G, D) from microphone input using the Web Audio API.
 *
 * Algorithm: Chroma Vector Cosine-Similarity Matching
 * ────────────────────────────────────────────────────
 * 1. Capture microphone → AnalyserNode (FFT)
 * 2. Map FFT bins → 12 chroma bins (C … B) and sum linear energy
 * 3. Normalise the chroma vector (sum = 1)
 * 4. Compare against pre-normalised chord templates via dot-product (cosine sim)
 * 5. Temporal smoothing: average over HISTORY_FRAMES
 * 6. Return the best-matching chord if it clears the confidence threshold
 */

// ── Note & Chord Constants ────────────────────────────────────────────────────

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const A4_FREQ = 440;
const A4_MIDI = 69;

/**
 * Chord templates — binary 12-bin vectors (index = semitone C=0 … B=11).
 * Will be L2-normalised at load time.
 *
 *           C  C# D  D# E  F  F# G  G# A  A# B
 */
const RAW_TEMPLATES = {
    Em: [0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1],  // E G B
    C: [1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0],  // C E G
    G: [0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1],  // G B D
    D: [0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0],  // D F# A
};

/** Pre-compute L2-normalised templates once */
function normaliseTemplate(v) {
    const mag = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return v.map(x => x / mag);
}
const CHORD_TEMPLATES = {};
for (const [name, vec] of Object.entries(RAW_TEMPLATES)) {
    CHORD_TEMPLATES[name] = normaliseTemplate(vec);
}

/** Note sets for each chord (used for UI colouring) */
export const CHORD_NOTES = {
    Em: new Set(['E', 'G', 'B']),
    C: new Set(['C', 'E', 'G']),
    G: new Set(['G', 'B', 'D']),
    D: new Set(['D', 'F#', 'A']),
};

export const CHORD_DISPLAY_NAMES = {
    Em: 'E Minor',
    C: 'C Major',
    G: 'G Major',
    D: 'D Major',
};

// ── FFT / Analysis Config ─────────────────────────────────────────────────────

const FFT_SIZE = 8192;
const SMOOTHING = 0.80;              // more temporal smoothing
const CHROMA_MIN_MIDI = 28;          // E1 ≈ 41 Hz (catch low guitar strings)
const CHROMA_MAX_MIDI = 96;          // C7 ≈ 2093 Hz

// Silence gate: lowered to 0.00005 — phone speaker audio (RMS ~0.00011) now passes
const SILENCE_RMS_THRESHOLD = 0.00005;

const HISTORY_FRAMES = 8;           // ~1.6 s window

// Cosine similarity gate: lowered from 0.70 for noisy/indirect audio
const CONFIDENCE_THRESHOLD = 0.58;

// Confirm frames: reduced from 3 to 2 for faster response
const MIN_CONFIRM_FRAMES = 2;

// ── Helpers ───────────────────────────────────────────────────────────────────

function hzToMidi(hz) {
    return 12 * Math.log2(hz / A4_FREQ) + A4_MIDI;
}

/**
 * Compute a 12-element chroma energy vector from an FFT dB array.
 */
function computeChroma(fftDb, binSize) {
    const chroma = new Float32Array(12);
    let totalLinear = 0;

    for (let i = 1; i < fftDb.length; i++) {
        const freq = i * binSize;
        // Widened range: 40 Hz–3500 Hz to capture more harmonic content from speakers
        if (freq < 40 || freq > 3500) continue;

        const midi = hzToMidi(freq);
        if (midi < CHROMA_MIN_MIDI || midi > CHROMA_MAX_MIDI) continue;

        const db = fftDb[i];
        if (!isFinite(db) || db < -120) continue;

        const linear = Math.pow(10, db / 20);
        const noteIdx = ((Math.round(midi) % 12) + 12) % 12;
        chroma[noteIdx] += linear;
        totalLinear += linear;
    }

    return { chroma, totalLinear };
}

/** RMS of the 40–3500 Hz band (for silence gate). */
function computeBandRMS(fftDb, binSize) {
    let sumSq = 0, count = 0;
    const minBin = Math.floor(40 / binSize);
    const maxBin = Math.min(fftDb.length - 1, Math.floor(3500 / binSize));
    for (let i = minBin; i <= maxBin; i++) {
        const db = fftDb[i];
        if (!isFinite(db) || db < -120) continue;
        const linear = Math.pow(10, db / 20);
        sumSq += linear * linear;
        count++;
    }
    return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

/** L2-normalise a chroma vector in place and return it. */
function normaliseChroma(chroma, total) {
    const norm = new Float32Array(12);
    if (total <= 0) return norm;
    for (let i = 0; i < 12; i++) norm[i] = chroma[i] / total;
    return norm;
}

/**
 * Dot-product cosine similarity between two pre-normalised vectors.
 */
function cosineSim(a, b) {
    let s = 0;
    for (let i = 0; i < 12; i++) s += a[i] * b[i];
    return s;
}

/**
 * Match a normalised chroma against all chord templates.
 * Returns { chord, score, scores, detectedNotes }
 */
function matchChord(normChroma) {
    // L2-normalise the query chroma
    let mag = 0;
    for (let i = 0; i < 12; i++) mag += normChroma[i] * normChroma[i];
    mag = Math.sqrt(mag);

    const scores = {};
    if (mag < 1e-8) {
        for (const name of Object.keys(CHORD_TEMPLATES)) scores[name] = 0;
        return { chord: null, score: 0, scores, detectedNotes: [] };
    }

    const unit = normChroma.map(x => x / mag);
    let bestChord = null, bestScore = -Infinity;

    for (const [name, template] of Object.entries(CHORD_TEMPLATES)) {
        let dot = 0;
        for (let i = 0; i < 12; i++) dot += unit[i] * template[i];
        scores[name] = dot;
        if (dot > bestScore) { bestScore = dot; bestChord = name; }
    }

    // Top note names (for UI display)
    const indexed = Array.from(normChroma).map((v, i) => ({ v, i }));
    indexed.sort((a, b) => b.v - a.v);
    const detectedNotes = indexed.slice(0, 6).filter(x => x.v > 0.03).map(x => NOTE_NAMES[x.i]);

    return { chord: bestChord, score: bestScore, scores, detectedNotes };
}

// ── Class ─────────────────────────────────────────────────────────────────────

export class AudioChordDetector {
    constructor() {
        this.audioContext = null;
        this.analyser = null;
        this.micStream = null;
        this.micSource = null;
        this.fftData = null;
        this.binSize = 0;
        this.isRunning = false;
        this._intervalId = null;
        this._onResult = null;

        this._chromaHistory = [];
        this._chordHistory = [];  // last N best-chord strings for confirm-frames
    }

    /**
     * Start microphone capture and detection.
     * @param {function} onResult — called every ~200 ms
     * @returns {Promise<boolean>}
     */
    async start(onResult) {
        if (this.isRunning) return true;

        try {
            this.micStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: false,
                    noiseSuppression: false,
                    autoGainControl: false,
                },
                video: false,
            });
        } catch (err) {
            console.error('[AudioChordDetector] Mic denied:', err);
            return false;
        }

        this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
        this.analyser = this.audioContext.createAnalyser();
        this.analyser.fftSize = FFT_SIZE;
        this.analyser.smoothingTimeConstant = SMOOTHING;
        this.analyser.minDecibels = -120;
        this.analyser.maxDecibels = 0;

        this.micSource = this.audioContext.createMediaStreamSource(this.micStream);
        this.micSource.connect(this.analyser);
        // NOT connected to destination — no echo

        this.fftData = new Float32Array(this.analyser.frequencyBinCount);
        this.binSize = this.audioContext.sampleRate / FFT_SIZE;

        this._onResult = onResult;
        this._chromaHistory = [];
        this._chordHistory = [];
        this.isRunning = true;

        this._intervalId = setInterval(() => this._detect(), 200);
        return true;
    }

    /** Stop detection and release microphone. */
    stop() {
        if (!this.isRunning) return;
        this.isRunning = false;

        clearInterval(this._intervalId);
        this._intervalId = null;

        this.micSource?.disconnect();
        this.micSource = null;
        this.micStream?.getTracks().forEach(t => t.stop());
        this.micStream = null;
        this.audioContext?.close();
        this.audioContext = null;
        this.analyser = null;
        this.fftData = null;
        this._chromaHistory = [];
        this._chordHistory = [];
    }

    /** One detection tick at 200 ms interval. */
    _detect() {
        if (!this.analyser || !this.fftData) return;
        this.analyser.getFloatFrequencyData(this.fftData);

        // Silence gate
        const rms = computeBandRMS(this.fftData, this.binSize);

        // Debug: log RMS every ~2 s — open DevTools Console to watch this
        if (!this._dbgTick) this._dbgTick = 0;
        if (++this._dbgTick % 10 === 0) {
            console.log(`[AudioChordDetector] RMS=${rms.toFixed(6)}  gate=${SILENCE_RMS_THRESHOLD}  ${rms >= SILENCE_RMS_THRESHOLD ? '▶ AUDIBLE' : '🔇 silent'}`);
        }

        if (rms < SILENCE_RMS_THRESHOLD) {
            this._chromaHistory = [];
            this._chordHistory = [];
            if (this._onResult) {
                this._onResult({ status: 'silent', chord: null, score: 0, scores: {}, noteNames: [] });
            }
            return;
        }


        // Chroma computation
        const { chroma, totalLinear } = computeChroma(this.fftData, this.binSize);
        const norm = normaliseChroma(chroma, totalLinear);

        // Rolling chroma average
        this._chromaHistory.push(norm);
        if (this._chromaHistory.length > HISTORY_FRAMES) this._chromaHistory.shift();

        const avgChroma = new Float32Array(12);
        for (const frame of this._chromaHistory) {
            for (let i = 0; i < 12; i++) avgChroma[i] += frame[i];
        }
        const n = this._chromaHistory.length;
        for (let i = 0; i < 12; i++) avgChroma[i] /= n;

        // Chord matching
        const match = matchChord(avgChroma);

        // Confirm-frames: chord must win consistently
        this._chordHistory.push(match.score >= CONFIDENCE_THRESHOLD ? match.chord : null);
        if (this._chordHistory.length > HISTORY_FRAMES) this._chordHistory.shift();

        const last = this._chordHistory.slice(-MIN_CONFIRM_FRAMES);
        const confirmed = last.length === MIN_CONFIRM_FRAMES
            && last.every(c => c === match.chord && c !== null)
            ? match.chord
            : null;

        if (this._onResult) {
            this._onResult({
                status: 'detecting',
                chord: confirmed,
                rawChord: match.chord,
                score: match.score,
                scores: match.scores,
                noteNames: match.detectedNotes,
            });
        }
    }

    /** Audio volume (0–1) for the VU meter. */
    getVolume() {
        if (!this.analyser || !this.fftData) return 0;
        this.analyser.getFloatFrequencyData(this.fftData);
        const rms = computeBandRMS(this.fftData, this.binSize);
        return Math.min(1, rms / 0.01);
    }
}
