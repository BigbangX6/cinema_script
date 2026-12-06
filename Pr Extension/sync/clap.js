// --- sync/clap.js ---
// Détection du clap audio de Cinema Script (One App, classe DigitalClapper) dans un enregistrement.
//
// Le clap joue le message `*S*P*T#*` : chaque caractère = 2 sinus simultanés (principe DTMF décalé
// vers 10–12 kHz), 80 ms de son, 120 ms de silence, un caractère toutes les 200 ms.
// Point de synchronisation : début du `*` final (celui qui suit le `#`).
//
// Étage 1 — décodage par ATTAQUES : on cherche les instants où les deux fréquences d'un caractère
//   montent ensemble (la traîne d'une salle réverbérante ne fait que décroître : elle ne gêne pas,
//   même pour des chiffres répétés), puis on enchaîne les attaques à la cadence de 200 ms et on lit
//   le message. Un message incomplet ou au rythme faux est refusé.
// Étage 2 — calage sur le FRONT DE MONTÉE de chaque ton (le son direct arrive avant les échos ;
//   pas de pics secondaires, contrairement à une corrélation de porteuse sur ces fréquences très
//   proches). Une droite passe par les attaques de tous les tons (absorbe la dérive d'horloge) ;
//   l'écart des tons à cette droite donne la précision. Synchro = attaque du dernier ton.
// Règle : en cas de doute, on refuse (status "error" + raison) plutôt que de se tromper.
//
// Module sans dépendance, utilisable dans le panneau CEP (require) et dans Node pour les tests.
'use strict';

const TONE = 0.080;
const PAUSE = 0.120;
const PERIOD = TONE + PAUSE;
const RAMP = 0.005;
const GAIN = 0.75;
const LEAD = 0.065;            // délai entre l'appui et le premier ton, dans l'app

const LOW = [10697, 10770, 10852, 10941];
const HIGH = [12209, 12336, 12477];
const KEYS = {
    '1': [0, 0], '2': [0, 1], '3': [0, 2],
    '4': [1, 0], '5': [1, 1], '6': [1, 2],
    '7': [2, 0], '8': [2, 1], '9': [2, 2],
    '*': [3, 0], '0': [3, 1], '#': [3, 2]
};
const CHAR_OF = {};
Object.keys(KEYS).forEach(c => { CHAR_OF[KEYS[c][0] + ',' + KEYS[c][1]] = c; });
// Fréquences de contrôle (bruit) : hors des tons et des produits d'intermodulation de l'écrêtage
const GUARDS = [10450, 11150, 11500, 11850, 12700];

const DEFAULTS = {
    frameHop: 0.005,      // pas d'analyse (s)
    halfWindow: 0.020,    // fenêtre triangulaire de 2 × 20 ms
    riseLag: 8,           // attaque = hausse sur 8 trames (40 ms)
    minSnr: 5,            // hausse ≥ 5 × bruit de fond (≈ 14 dB) dans la bande de 40 ms
    minDominance: 3,      // hausse ≥ 3 × celle de la 2e fréquence du groupe (≈ 9.5 dB)
    maxPairRatio: 20,     // écart max entre les 2 sinus d'un caractère (≈ 26 dB, perte d'aigus)
    cadenceTolerance: 0.040,
    minChoiceRatio: 3,    // un ton retenu doit être 3 × plus fort que tout rival d'un autre caractère
    minVerifyRatio: 2,    // contre-vérification : fréquence du caractère ≥ 2 × la suivante du groupe
    edgeSearch: 0.025,    // recherche du front à ± 25 ms de l'attaque
    earliestEdgeRatio: 0.5, // premier front ≥ 50 % du plus fort (son direct avant les échos)
    maxDrift: 0.01,       // dérive d'horloge max acceptée (1 % ; mesuré : enregistreur web à -0,22 %)
    maxResidual: 0.001,   // écart RMS max des tons à la droite (1 ms)
    maxCoarseFineGap: 0.025, // écart max entre les attaques (étage 1) et les fronts (étage 2)
    minContrast: 4,       // fronts ≥ 4 × leur plancher (banc : bons calages ≥ 9,9 ; fronts de bruit ≈ 1,5)
    minAgreeing: 0.75     // part minimale des tons d'accord avec la droite
};

function message(scene, shot, take) {
    return `*${scene}*${shot}*${take}#*`;
}

// Gain du GainNode de l'app pour un ton commencé à t = 0
function toneEnvelope(t) {
    if (t < 0 || t >= TONE) return 0;
    if (t < RAMP) return GAIN * t / RAMP;
    if (t < TONE - RAMP) return GAIN;
    return GAIN * (TONE - t) / RAMP;
}

// Synthèse du message : premier ton à `start` secondes. Reproduit DigitalClapper.play
// (sans l'écrêtage de la sortie, sauf opts.clip). opts.quadrature : cosinus au lieu de sinus.
function synthesize(msg, sampleRate, opts) {
    opts = opts || {};
    const start = opts.start || 0;
    const length = opts.length || Math.ceil((start + msg.length * PERIOD) * sampleRate);
    const out = opts.into || new Float32Array(length);
    const gain = opts.gain == null ? 1 : opts.gain;
    const rate = opts.rateFactor || 1; // dérive d'horloge de l'émetteur
    const fn = opts.quadrature ? Math.cos : Math.sin;
    for (let i = 0; i < msg.length; i++) {
        const k = KEYS[msg[i]];
        if (!k) continue;
        const f1 = LOW[k[0]], f2 = HIGH[k[1]];
        const t0 = (start + i * PERIOD * rate);
        const n0 = Math.max(0, Math.ceil(t0 * sampleRate));
        const n1 = Math.min(out.length, Math.ceil((t0 + TONE * rate) * sampleRate));
        for (let n = n0; n < n1; n++) {
            const t = (n / sampleRate - t0) / rate;
            let v = toneEnvelope(t) * (fn(2 * Math.PI * f1 * t) + fn(2 * Math.PI * f2 * t));
            if (opts.clip) v = Math.max(-1, Math.min(1, v));
            out[n] += gain * v;
        }
    }
    return out;
}

// Amplitude de la composante à `freq` autour de chaque trame : démodulation complexe puis deux
// moyennes glissantes de L échantillons (= fenêtre triangulaire de 2L-1). Trame k centrée sur
// l'échantillon (k+1)·hop - L.
function toneTrack(x, sampleRate, freq, L, hop) {
    const N = x.length;
    const frames = Math.floor(N / hop);
    const out = new Float32Array(frames);
    const w = 2 * Math.PI * freq / sampleRate;
    const dr = Math.cos(w), di = -Math.sin(w);
    let cr = 1, ci = 0;
    const r1 = new Float64Array(L), i1 = new Float64Array(L);
    const r2 = new Float64Array(L), i2 = new Float64Array(L);
    let s1r = 0, s1i = 0, s2r = 0, s2i = 0;
    const norm = 2 / (L * L);
    let idx = 0;
    for (let n = 0; n < N; n++) {
        const vr = x[n] * cr, vi = x[n] * ci;
        s1r += vr - r1[idx]; r1[idx] = vr;
        s1i += vi - i1[idx]; i1[idx] = vi;
        s2r += s1r - r2[idx]; r2[idx] = s1r;
        s2i += s1i - i2[idx]; i2[idx] = s1i;
        if (++idx === L) idx = 0;
        if ((n + 1) % hop === 0) out[(n + 1) / hop - 1] = norm * Math.sqrt(s2r * s2r + s2i * s2i);
        const t = cr * dr - ci * di;
        ci = cr * di + ci * dr;
        cr = t;
        if ((n & 1023) === 1023) { const m = 1 / Math.sqrt(cr * cr + ci * ci); cr *= m; ci *= m; }
    }
    return out;
}

function median(a) {
    const s = Array.from(a).sort((p, q) => p - q);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Étage 1 : attaques de tons { char, onset (s, estimation grossière), snr }
function findTones(x, sampleRate, o) {
    const L = Math.round(o.halfWindow * sampleRate);
    const hop = Math.round(o.frameHop * sampleRate);
    const freqs = LOW.concat(HIGH);
    const mag = freqs.map(f => toneTrack(x, sampleRate, f, L, hop));
    const guards = GUARDS.map(f => toneTrack(x, sampleRate, f, L, hop));
    const frames = mag[0].length;
    const centerTime = k => ((k + 1) * hop - L) / sampleRate;
    const d = o.riseLag;
    const nLow = LOW.length;

    const frameChar = new Array(frames).fill(null);
    const frameScore = new Float32Array(frames);
    const frameRise = new Float32Array(frames);
    const g = new Float64Array(GUARDS.length);
    const inc = new Float64Array(freqs.length);
    for (let k = d; k < frames; k++) {
        if (centerTime(k - d) < 0) continue;
        for (let j = 0; j < GUARDS.length; j++) g[j] = Math.max(guards[j][k], guards[j][k - d]);
        const noise = Math.max(median(g), 1e-9);
        for (let j = 0; j < freqs.length; j++) inc[j] = Math.max(0, mag[j][k] - mag[j][k - d]);
        let lb = -1, lv = 0, l2 = 0;
        for (let j = 0; j < nLow; j++) { const v = inc[j]; if (v > lv) { l2 = lv; lv = v; lb = j; } else if (v > l2) l2 = v; }
        let hb = -1, hv = 0, h2 = 0;
        for (let j = nLow; j < freqs.length; j++) { const v = inc[j]; if (v > hv) { h2 = hv; hv = v; hb = j - nLow; } else if (v > h2) h2 = v; }
        if (lv < o.minSnr * noise || hv < o.minSnr * noise) continue;
        if (lv < o.minDominance * l2 || hv < o.minDominance * h2) continue;
        if (lv > o.maxPairRatio * hv || hv > o.maxPairRatio * lv) continue;
        frameChar[k] = CHAR_OF[lb + ',' + hb];
        frameRise[k] = Math.min(lv, hv);
        frameScore[k] = Math.min(lv, hv) / noise;
    }

    // Une attaque = suite de trames du même caractère ; on garde la trame de plus forte hausse.
    // Avec la fenêtre de 40 ms et une hausse mesurée sur 40 ms, elle est centrée 20 ms après le
    // début du ton.
    const raw = [];
    let k = 0;
    while (k < frames) {
        const c = frameChar[k];
        if (!c) { k++; continue; }
        let best = k, j = k + 1;
        while (j < frames && frameChar[j] === c) { if (frameRise[j] > frameRise[best]) best = j; j++; }
        raw.push({ char: c, onset: centerTime(best) - 0.020, rise: frameRise[best], snr: frameScore[best] });
        k = j;
    }
    // Les flancs de la fenêtre d'analyse créent de petites « attaques » parasites dans les 100 ms
    // d'un vrai ton : on écarte une attaque 10 fois plus faible qu'une voisine à moins de 100 ms.
    const kept = raw.filter(t => !raw.some(u => u !== t && Math.abs(u.onset - t.onset) < 0.1 && u.rise > 10 * t.rise));
    // En salle, les premières réflexions font monter un même ton par paliers : les attaques du même
    // caractère à moins de 80 ms n'en font qu'une (instant de la première = son direct, force de
    // la plus forte).
    const merged = [];
    for (const t of kept) {
        const prev = merged[merged.length - 1];
        if (prev && prev.char === t.char && t.onset - prev.onset < 0.08) {
            prev.rise = Math.max(prev.rise, t.rise);
            prev.snr = Math.max(prev.snr, t.snr);
        } else merged.push(Object.assign({}, t));
    }
    return merged;
}

// Lit les messages : depuis chaque `*`, on suit la cadence. Le ton n° i est cherché à
// (début + i × 200 ms) ± 40 ms ; s'il y a plusieurs candidats, le plus fort, à condition qu'il
// domine nettement (×3) tout candidat d'un autre caractère — sinon le message est ambigu, donc
// refusé. Les attaques parasites plus faibles sont ignorées. Un ton manquant arrête la chaîne :
// le message est alors incomplet, donc refusé.
function findMessages(tones, o) {
    const messages = [];
    const used = new Set();
    for (let s = 0; s < tones.length; s++) {
        if (tones[s].char !== '*' || used.has(s)) continue;
        const chain = [s];
        let ambiguous = null;
        for (let i = 1; i <= 40; i++) {
            // instant attendu : début du message recalé sur les tons déjà trouvés
            const t0 = chain.reduce((acc, j, q) => acc + tones[j].onset - q * PERIOD, 0) / chain.length;
            const expected = t0 + i * PERIOD;
            const cands = [];
            for (let j = chain[chain.length - 1] + 1; j < tones.length && tones[j].onset <= expected + o.cadenceTolerance; j++) {
                if (tones[j].onset >= expected - o.cadenceTolerance) cands.push(j);
            }
            if (!cands.length) break;
            cands.sort((p, q) => tones[q].rise - tones[p].rise);
            const best = cands[0];
            const rival = cands.find(j => tones[j].char !== tones[best].char);
            if (rival !== undefined && (tones[rival].rise * o.minChoiceRatio > tones[best].rise || tones[rival].snr * o.minChoiceRatio > tones[best].snr)) {
                ambiguous = `${tones[best].char} ou ${tones[rival].char} en position ${i + 1}`;
                break;
            }
            chain.push(best);
        }
        const text = chain.map(j => tones[j].char).join('');
        const m = /^\*(\d+)\*(\d+)\*(\d+)#\*/.exec(text);
        if (m) {
            const n = m[0].length;
            chain.slice(0, n).forEach(j => used.add(j));
            messages.push({ text: m[0], scene: +m[1], shot: +m[2], take: +m[3], tones: chain.slice(0, n).map(j => tones[j]) });
        } else if (chain.length >= 4 || ambiguous) {
            messages.push({ text, invalid: true, ambiguous, tones: chain.map(j => tones[j]) });
        }
    }
    return messages;
}

// Filtre passe-haut Butterworth d'ordre 4 (2 biquads), appliqué aller-retour : phase nulle,
// donc aucun décalage temporel.
function highpassZeroPhase(x, sampleRate, fc) {
    const y = Float64Array.from(x);
    const qs = [0.5411961, 1.3065630];
    const pass = (buf) => {
        for (const q of qs) {
            const w0 = 2 * Math.PI * fc / sampleRate, cw = Math.cos(w0), al = Math.sin(w0) / (2 * q);
            const a0 = 1 + al;
            const b0 = (1 + cw) / 2 / a0, b1 = -(1 + cw) / a0, b2 = (1 + cw) / 2 / a0;
            const a1 = -2 * cw / a0, a2 = (1 - al) / a0;
            let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
            for (let n = 0; n < buf.length; n++) {
                const v = buf[n];
                const out = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
                x2 = x1; x1 = v; y2 = y1; y1 = out; buf[n] = out;
            }
        }
    };
    pass(y); y.reverse(); pass(y); y.reverse();
    return y;
}

function parabolicPeak(arr, i) {
    if (i <= 0 || i >= arr.length - 1) return 0;
    const y0 = arr[i - 1], y1 = arr[i], y2 = arr[i + 1];
    const den = y0 - 2 * y1 + y2;
    return den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / den)) : 0;
}

// Front de montée d'un ton de fréquences f1, f2 autour de l'échantillon `center` de `seg` :
// amplitude des 2 fréquences (démodulation, moyenne centrée de 1 ms), puis détecteur de marche
// D(n) = moyenne[n, n+R] - moyenne[n-R, n] (R = durée de la rampe) : maximum au milieu de la
// rampe de 5 ms. Renvoie la position (échantillons, fractionnaire) du DÉBUT de la rampe.
function edgeOnset(seg, sampleRate, f1, f2, center, search, earliestRatio) {
    // Moyenne glissante de longueur exactement 1/(f2-f1) : elle annule l'autre fréquence du ton,
    // qui sinon ferait onduler l'amplitude mesurée (battement à 1,3–1,8 kHz).
    const Lb = Math.max(3, Math.round(sampleRate / Math.abs(f2 - f1)));
    const h = Lb >> 1;
    const R = Math.round(RAMP * sampleRate);
    const M = Math.max(search, Math.round(0.025 * sampleRate)) + Math.round(0.025 * sampleRate); // marge pour le contraste
    const a = center - M - R - Lb - 1, b = center + M + R + Lb + 1;
    if (a < 0 || b >= seg.length) return null;
    const n = b - a + 1;
    const m = new Float64Array(n);
    for (const f of [f1, f2]) {
        const w = 2 * Math.PI * f / sampleRate;
        const pr = new Float64Array(n + 1), pi = new Float64Array(n + 1);
        for (let i = 0; i < n; i++) {
            const ph = w * (a + i);
            pr[i + 1] = pr[i] + seg[a + i] * Math.cos(ph);
            pi[i + 1] = pi[i] - seg[a + i] * Math.sin(ph);
        }
        // fenêtre [i-h, i-h+Lb-1], centrée sur i + ((Lb-1)/2 - h) ≈ i (à ½ échantillon près)
        for (let i = h; i + Lb - h <= n; i++) {
            const sr_ = pr[i - h + Lb] - pr[i - h], si = pi[i - h + Lb] - pi[i - h];
            m[i] += Math.sqrt(sr_ * sr_ + si * si) / Lb;
        }
    }
    const P = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) P[i + 1] = P[i] + m[i];
    const lo = Math.max(R + Lb, center - search - a), hi = Math.min(n - R - Lb - 1, center + search - a);
    const D = new Float64Array(n);
    let best = -1, bi = -1;
    for (let i = lo - 1; i <= hi + 1; i++) {
        D[i] = (P[i + R] - P[i]) / R - (P[i] - P[i - R]) / R;
        if (i >= lo && i <= hi && D[i] > best) { best = D[i]; bi = i; }
    }
    if (bi < 0 || best <= 0) return null;
    // Le son direct arrive avant ses échos : on prend le PREMIER vrai front significatif
    // (pic dominant sur ± 1 ms, ≥ earliestRatio × le plus fort), pas forcément le plus fort.
    if (earliestRatio) {
        const r1 = Math.round(0.001 * sampleRate);
        for (let i = lo; i < bi - r1; i++) {
            if (D[i] < earliestRatio * best) continue;
            let isPeak = true;
            for (let j = Math.max(lo - 1, i - r1); j <= Math.min(hi + 1, i + r1) && isPeak; j++) if (D[j] > D[i]) isPeak = false;
            if (isPeak) { bi = i; break; }
        }
    }
    const pos = a + bi + parabolicPeak(D, bi);
    // Contraste : hauteur du front retenu / plancher (médiane de |D|) à ± 25 ms autour, hors du
    // front lui-même. Un vrai front de ton ressort nettement, une fluctuation de bruit non.
    const Dat = i => (P[i + R] - P[i]) / R - (P[i] - P[i - R]) / R;
    const around = [], w25 = Math.round(0.025 * sampleRate), gap = R + Lb;
    for (let i = Math.max(R + Lb, bi - w25); i <= Math.min(n - R - Lb - 1, bi + w25); i += 3) {
        if (Math.abs(i - bi) > gap) around.push(Math.abs(Dat(i)));
    }
    const floor = around.length ? median(around) : 0;
    // le maximum de D est au milieu de la rampe (R/2) ; la somme de préfixe P et le centrage de
    // la moyenne glissante décalent d'½ échantillon chacun
    return { start: pos - R / 2 + 0.5 + ((Lb - 1) / 2 - h), strength: D[bi], contrast: D[bi] / Math.max(floor, 1e-12) };
}

// Amplitude des 7 fréquences du clap entre les échantillons `from` et `to` de `seg`
function toneLevels(seg, sampleRate, from, to) {
    from = Math.max(0, Math.round(from)); to = Math.min(seg.length, Math.round(to));
    return LOW.concat(HIGH).map(f => {
        const w = 2 * Math.PI * f / sampleRate;
        let re = 0, im = 0;
        for (let i = from; i < to; i++) { re += seg[i] * Math.cos(w * i); im -= seg[i] * Math.sin(w * i); }
        return 2 * Math.sqrt(re * re + im * im) / Math.max(1, to - from);
    });
}

// Étage 2 : calage fin d'un message
function refine(x, sampleRate, msg, o) {
    const n = msg.text.length;
    const first = msg.tones[0].onset;
    const margin = o.edgeSearch + 0.05;
    const a = Math.floor((first - margin) * sampleRate);
    const b = Math.ceil((first + (n - 1) * PERIOD + TONE + margin) * sampleRate);
    if (a < 0 || b > x.length) return { error: 'clap coupé par le début ou la fin du fichier' };
    const seg = highpassZeroPhase(x.subarray(a, b), sampleRate, 9000);
    const search = Math.round(o.edgeSearch * sampleRate);

    const edgesAround = (centerOf, searchSamples) => {
        const pts = [];
        for (let i = 0; i < n; i++) {
            const k = KEYS[msg.text[i]];
            const e = edgeOnset(seg, sampleRate, LOW[k[0]], HIGH[k[1]], Math.round(centerOf(i)), searchSamples, o.earliestEdgeRatio);
            if (e) pts.push({ i, t: (e.start + a) / sampleRate, contrast: e.contrast });
        }
        return pts;
    };
    // Droite t = t0 + p·i par moindres carrés, en écartant les tons trop éloignés (rejet itératif)
    const lineFit = (pts) => {
        let use = pts.slice(), fit = null;
        for (let iter = 0; iter < 5 && use.length >= 3; iter++) {
            const N = use.length;
            let si = 0, st = 0, sii = 0, sit = 0;
            for (const q of use) { si += q.i; st += q.t; sii += q.i * q.i; sit += q.i * q.t; }
            const p = (N * sit - si * st) / (N * sii - si * si);
            const t0 = (st - p * si) / N;
            const res = use.map(q => q.t - (t0 + p * q.i));
            const rms = Math.sqrt(res.reduce((s, r) => s + r * r, 0) / N);
            fit = { t0, p, rms, N };
            const lim = Math.max(3 * rms, 0.0003);
            const keep = use.filter((q, j) => Math.abs(res[j]) <= lim);
            if (keep.length === use.length) break;
            use = keep;
        }
        return fit;
    };

    // Passe 1 : fronts à ± 25 ms des attaques ; début du message = médiane de (t_i - i·200 ms),
    // insensible aux fronts aberrants (la cadence est connue, la dérive est négligeable ici).
    const pass1 = edgesAround(i => msg.tones[i].onset * sampleRate - a, search);
    if (pass1.length < 3) return { error: 'fronts des tons introuvables' };
    const t0m = median(pass1.map(q => q.t - q.i * PERIOD));
    const inliers = pass1.filter(q => Math.abs(q.t - q.i * PERIOD - t0m) < 0.002);
    const coarseFit = inliers.length >= 3 ? lineFit(inliers) : { t0: t0m, p: PERIOD };
    // Passe 2 : fronts recherchés à ± 3 ms de la droite, puis ajustement final
    const pts = edgesAround(i => (coarseFit.t0 + coarseFit.p * i) * sampleRate - a, Math.round(0.003 * sampleRate));
    const fit = lineFit(pts);
    if (!fit || fit.N < Math.max(3, Math.ceil(o.minAgreeing * n))) {
        return { error: `fronts des tons incohérents (${fit ? fit.N : pts.length}/${n} tons d'accord)` };
    }
    if (Math.abs(fit.p / PERIOD - 1) > o.maxDrift) return { error: 'cadence anormale (dérive d\'horloge > 1 %)' };
    // Les deux étages doivent concorder : des « fronts » dus au bruit (rafales…) peuvent être
    // cohérents entre eux par hasard, mais pas avec les attaques de l'étage 1.
    const coarseStart = median(msg.tones.map((t, i) => t.onset - i * PERIOD));
    if (Math.abs(fit.t0 - coarseStart) > o.maxCoarseFineGap) {
        return { error: `calage incohérent (${((fit.t0 - coarseStart) * 1000).toFixed(1)} ms entre attaques et fronts)` };
    }
    if (fit.rms > o.maxResidual) return { error: `calage imprécis (écart ${(fit.rms * 1000).toFixed(1)} ms entre les tons)` };
    const contrast = median(pts.map(q => q.contrast));
    if (contrast < o.minContrast) return { error: `fronts des tons peu nets (contraste ${contrast.toFixed(1)}), probablement du bruit` };

    // Contre-vérification indépendante du décodage : avec le calage fin, on remesure les 7
    // fréquences pendant chaque ton (10–70 ms après son début) moins juste avant (traîne du ton
    // précédent) ; le caractère lu doit dominer nettement dans ses deux groupes.
    for (let i = 0; i < n; i++) {
        const k = KEYS[msg.text[i]];
        const ti = (fit.t0 + fit.p * i) * sampleRate - a;
        const inc = toneLevels(seg, sampleRate, ti + 0.010 * sampleRate, ti + 0.070 * sampleRate)
            .map((v, j) => Math.max(0, v - toneLevels(seg, sampleRate, ti - 0.045 * sampleRate, ti - 0.005 * sampleRate)[j]));
        const lowInc = inc.slice(0, LOW.length), highInc = inc.slice(LOW.length);
        const dominates = (arr, idx) => arr.every((v, j) => j === idx || arr[idx] >= o.minVerifyRatio * v);
        if (!dominates(lowInc, k[0]) || !dominates(highInc, k[1])) {
            return { error: `contre-vérification : le ton n° ${i + 1} (« ${msg.text[i]} ») ne se confirme pas` };
        }
    }
    return {
        syncTime: fit.t0 + fit.p * (n - 1),
        messageStart: fit.t0,
        precision: fit.rms / Math.sqrt(fit.N),   // incertitude estimée (s)
        spread: fit.rms,
        agreeing: fit.N / n,
        contrast,
        drift: fit.p / PERIOD - 1
    };
}

// Analyse d'un canal. Renvoie { status: 'success', scene, shot, take, syncTime, ... } ou
// { status: 'error', reason }.
function detectChannel(x, sampleRate, options) {
    const o = Object.assign({}, DEFAULTS, options || {});
    const tones = findTones(x, sampleRate, o);
    const messages = findMessages(tones, o);
    const valid = messages.filter(m => !m.invalid);
    if (!valid.length) {
        const bad = messages.find(m => m.invalid);
        return {
            status: 'error',
            reason: bad ? (bad.ambiguous ? `message ambigu (${bad.ambiguous})` : `message incomplet ou illisible (« ${bad.text} »)`)
                : tones.length ? `${tones.length} ton(s) isolé(s), aucun message complet` : 'aucun clap détecté',
            tones: tones.length
        };
    }
    const results = [];
    for (const m of valid) {
        const f = refine(x, sampleRate, m, o);
        if (f.error) { results.push({ status: 'error', reason: f.error, text: m.text }); continue; }
        results.push(Object.assign({
            status: 'success', scene: m.scene, shot: m.shot, take: m.take, text: m.text,
            snr: Math.min.apply(null, m.tones.map(t => t.snr))
        }, f, {
            // confiance lisible : part des tons d'accord, pénalisée par l'écart entre tons
            confidence: f.agreeing * Math.min(1, 0.0005 / Math.max(f.spread, 0.0005))
        }));
    }
    const ok = results.filter(r => r.status === 'success');
    if (!ok.length) return results[0];
    const ids = new Set(ok.map(r => r.text));
    if (ids.size > 1) return { status: 'error', reason: `plusieurs claps différents (${Array.from(ids).join(', ')})` };
    const best = ok[0]; // premier clap du fichier
    best.claps = ok.length;
    return best;
}

// Analyse de plusieurs canaux : garde le plus sûr, refuse si les canaux se contredisent.
function detect(channels, sampleRate, options) {
    const per = channels.map((x, i) => Object.assign(detectChannel(x, sampleRate, options), { channel: i }));
    const ok = per.filter(r => r.status === 'success');
    if (!ok.length) return Object.assign({}, per[0], { channels: per });
    const ids = new Set(ok.map(r => r.text));
    if (ids.size > 1) return { status: 'error', reason: `les canaux ne lisent pas le même clap (${Array.from(ids).join(', ')})`, channels: per };
    ok.sort((p, q) => q.confidence - p.confidence || p.spread - q.spread);
    return Object.assign({}, ok[0], { channels: per });
}

module.exports = {
    TONE, PAUSE, PERIOD, RAMP, GAIN, LEAD, LOW, HIGH, KEYS, GUARDS, DEFAULTS,
    message, synthesize, toneEnvelope, toneTrack, findTones, findMessages, highpassZeroPhase, edgeOnset, refine,
    detectChannel, detect
};
