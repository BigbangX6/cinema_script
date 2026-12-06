// --- sync/extract.js ---
// Lecture du son d'un rush avec FFmpeg (directement en mémoire, sans fichier temporaire) et
// recherche du clap sur chaque canal de chaque piste audio.
'use strict';
const { spawn } = require('child_process');
const clap = require('./clap');

const MAX_CHANNELS = 8;

function run(ffmpeg, args) {
    return new Promise((resolve, reject) => {
        const p = spawn(ffmpeg, args, { windowsHide: true });
        const out = [], err = [];
        p.stdout.on('data', d => out.push(d));
        p.stderr.on('data', d => err.push(d));
        p.on('error', reject);
        p.on('close', code => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() }));
    });
}

// Pistes audio du fichier (ordre FFmpeg) d'après la sortie de `ffmpeg -i` ; streams.hasVideo
// indique une vraie piste vidéo (pas une simple pochette).
async function probeAudioStreams(ffmpeg, file) {
    const { stderr } = await run(ffmpeg, ['-hide_banner', '-nostdin', '-i', file]);
    const streams = [];
    let hasVideo = false;
    stderr.split(/\r?\n/).forEach(line => {
        const m = /Stream #\d+:(\d+)[^:]*: Audio: (.*)/.exec(line);
        if (m) {
            const hz = /(\d+) Hz/.exec(m[2]);
            streams.push({ index: +m[1], sampleRate: hz ? +hz[1] : null, description: m[2].trim() });
        }
        if (/Stream #\d+:\d+[^:]*: Video: /.test(line) && !/attached pic/.test(line)) hasVideo = true;
    });
    if (!streams.length && /No such file|Invalid data|Permission denied/i.test(stderr)) {
        throw new Error(stderr.split(/\r?\n/).filter(Boolean).pop());
    }
    streams.hasVideo = hasVideo;
    return streams;
}

// Décode `seconds` secondes de la piste audio n° k (parmi les pistes audio) en float 32 bits,
// à sa fréquence d'origine (pas de rééchantillonnage), canaux séparés. Si `onlyChannel` est donné,
// seul ce canal est extrait (FFmpeg fait le tri : mémoire divisée par le nombre de canaux).
async function readAudio(ffmpeg, file, k, seconds, onlyChannel) {
    const args = ['-v', 'error', '-nostdin', '-i', file, '-map', `0:a:${k}`, '-t', String(seconds), '-vn'];
    if (onlyChannel != null) args.push('-af', `pan=mono|c0=c${onlyChannel}`);
    const { code, stdout, stderr } = await run(ffmpeg, args.concat(['-c:a', 'pcm_f32le', '-f', 'wav', 'pipe:1']));
    if (code !== 0 || stdout.length < 44) throw new Error((stderr || 'FFmpeg a échoué').trim().split(/\r?\n/).pop());
    // En-tête WAV (taille inconnue en sortie pipe : on lit jusqu'à la fin)
    let pos = 12, channels = 0, sampleRate = 0, dataStart = -1;
    while (pos + 8 <= stdout.length) {
        const id = stdout.toString('ascii', pos, pos + 4);
        const size = stdout.readUInt32LE(pos + 4);
        if (id === 'fmt ') { channels = stdout.readUInt16LE(pos + 10); sampleRate = stdout.readUInt32LE(pos + 12); }
        if (id === 'data') { dataStart = pos + 8; break; }
        pos += 8 + size + (size & 1);
    }
    if (dataStart < 0 || !channels) throw new Error('flux audio illisible');
    const frames = Math.floor((stdout.length - dataStart) / (4 * channels));
    const data = new Float32Array(stdout.buffer.slice(stdout.byteOffset + dataStart, stdout.byteOffset + dataStart + frames * channels * 4));
    if (channels === 1) return { sampleRate, channels: [data] };
    const out = [];
    for (let c = 0; c < channels; c++) {
        const x = new Float32Array(frames);
        for (let i = 0; i < frames; i++) x[i] = data[i * channels + c];
        out.push(x);
    }
    return { sampleRate, channels: out };
}

// Nombre de canaux de la piste audio n° k (lecture d'un instant seulement)
async function channelCount(ffmpeg, file, k) {
    return (await readAudio(ffmpeg, file, k, 0.05)).channels.length;
}

const pause = () => new Promise(r => setTimeout(r, 0));

// Horodatage (s) de la première image ou du premier bloc de son décodé du flux `map`
// (« 0:v:0 », « 0:a:1 »…), dans le temps du conteneur (-copyts). null si illisible.
async function firstPts(ffmpeg, file, map, isVideo) {
    const { stderr } = await run(ffmpeg, ['-hide_banner', '-nostdin', '-copyts', '-i', file, '-map', map,
        isVideo ? '-vf' : '-af', isVideo ? 'showinfo' : 'ashowinfo', isVideo ? '-frames:v' : '-frames:a', '1', '-f', 'null', '-']);
    const m = /pts_time:\s*(-?[\d.]+)/.exec(stderr);
    return m ? parseFloat(m[1]) : null;
}

// Décalage à ajouter à un instant mesuré dans la piste audio n° k (décodée depuis son premier
// échantillon) pour l'exprimer dans le temps du clip Premiere, qui part de la première image.
// Vérifié dans Premiere 2025 : clap Premiere = clap FFmpeg + (début audio - début vidéo).
async function audioToClipOffset(ffmpeg, file, k, hasVideo) {
    if (!hasVideo) return { offset: 0 };
    const v = await firstPts(ffmpeg, file, '0:v:0', true);
    const a = await firstPts(ffmpeg, file, `0:a:${k}`, false);
    if (v == null || a == null) return { offset: 0, warning: 'horodatages du conteneur illisibles : décalage son/image supposé nul' };
    return { offset: a - v };
}

// Cherche le clap dans un rush : chaque canal de chaque piste audio (8 canaux max), on s'arrête
// au premier résultat sûr. Les canaux qui contredisent un résultat entraînent un refus.
// Le clap est presque toujours au début : on cherche d'abord dans les 30 premières secondes, puis
// (seulement s'il n'y est pas) jusqu'à `seconds` (120 s par défaut). Un canal à la fois en mémoire.
async function analyzeFile(ffmpeg, file, opts) {
    opts = opts || {};
    const seconds = opts.seconds || 120;
    const streams = await probeAudioStreams(ffmpeg, file);
    if (!streams.length) return { status: 'error', reason: 'aucune piste audio' };
    const layout = [];
    for (let k = 0; k < streams.length && layout.length < MAX_CHANNELS; k++) {
        const n = await channelCount(ffmpeg, file, k);
        for (let c = 0; c < n && layout.length < MAX_CHANNELS; c++) layout.push({ k, c, n });
    }
    let tried = [];
    const passes = seconds > 30 ? [30, seconds] : [seconds];
    for (const span of passes) {
        tried = [];
        let found = null, reachedEnd = true;
        for (const L of layout) {
            const audio = await readAudio(ffmpeg, file, L.k, span, L.n > 1 ? L.c : null);
            const x = audio.channels[0];
            if (x.length >= Math.floor((span - 0.1) * audio.sampleRate)) reachedEnd = false;
            await pause(); // laisse le panneau se redessiner entre deux calculs
            const r = clap.detectChannel(x, audio.sampleRate, opts.detector);
            r.stream = L.k; r.channel = L.c; r.sampleRate = audio.sampleRate;
            tried.push(r);
            if (r.status === 'success') {
                if (found && found.text !== r.text) {
                    return { status: 'error', reason: `les canaux ne lisent pas le même clap (${found.text}, ${r.text})`, tried };
                }
                if (!found || r.confidence > found.confidence) found = r;
                if (found.confidence >= (opts.enoughConfidence || 0.5)) return Object.assign({}, found, { tried, scanned: span });
            }
        }
        if (found) return Object.assign({}, found, { tried, scanned: span });
        if (reachedEnd) break; // fichier plus court que la fenêtre : inutile de relire plus loin
    }
    const best = tried.find(t => /message/.test(t.reason || '')) || tried[0];
    return { status: 'error', reason: best ? best.reason : 'aucun canal analysé', tried };
}

// Comme analyzeFile, mais syncTime exprimé dans le temps du clip Premiere (décalage son/image
// du conteneur compensé). r.audioOffset garde la correction appliquée.
async function analyzeRush(ffmpeg, file, opts) {
    const streams = await probeAudioStreams(ffmpeg, file);
    const r = await analyzeFile(ffmpeg, file, opts);
    if (r.status !== 'success') return r;
    const off = await audioToClipOffset(ffmpeg, file, r.stream, streams.hasVideo);
    r.fileSyncTime = r.syncTime;
    r.audioOffset = off.offset;
    r.syncTime = r.fileSyncTime + off.offset;
    if (off.warning) r.warning = off.warning;
    return r;
}

module.exports = { probeAudioStreams, readAudio, analyzeFile, analyzeRush, firstPts, audioToClipOffset };
