// --- jsx/host.jsx ---

// Chemin du projet Premiere ouvert ("" s'il n'a jamais été enregistré).
// Le panneau s'en sert pour placer son fichier annexe <projet>_CinemaScript.json.
function getProjectPath() {
    if (!app.project || !app.project.path) return "";
    return app.project.path;
}

// ------------------------------------------------------------------
// Récupération blindée des rushs (sans utiliser JSON natif)
// ------------------------------------------------------------------
function getSelectionForAnalysis() {
    try {
        if (!app.project) return "[]";
        var items = [];
        var viewSel = app.getCurrentProjectViewSelection();

        if (viewSel && viewSel.length > 0) {
            for (var i = 0; i < viewSel.length; i++) {
                var item = viewSel[i];
                if (item.type === ProjectItemType.CLIP || item.type === ProjectItemType.FILE) {
                    var path = item.getMediaPath();
                    if (path && path !== "") {
                        var mType = getMediaType(item, path);

                        var cId = item.nodeId ? item.nodeId : i.toString();

                        // Construction manuelle de la chaîne JSON
                        items.push('{"id":' + jsonString(cId) + ', "name":' + jsonString(item.name) + ', "path":' + jsonString(path) + ', "mediaType":"' + mType + '"}');
                    }
                }
            }
        }
        return "[" + items.join(",") + "]";
    } catch(e) {
        return "ERROR|" + e.toString();
    }
}

// Vidéo ou Audio. ProjectItem n'a pas de hasVideo() : on lit les métadonnées du projet, où un
// média vidéo a un point d'entrée vidéo (vide pour un son). Indépendant de la langue de Premiere.
var VIDEO_EXTENSIONS = /\.(mov|mp4|m4v|mxf|avi|mts|m2ts|mkv|r3d|braw|crm|ari|mpg|mpeg|wmv|webm|dv|3gp)$/i;
function getMediaType(item, path) {
    try {
        var md = item.getProjectMetadata();
        var m = md.match(/Column\.Intrinsic\.VideoInPoint[^>]*>\s*<rdf:value(\/>|>([^<]*)<)/);
        if (m) return (m[2] && m[2].replace(/\s/g, "") !== "") ? "Video" : "Audio";
    } catch (e) {}
    return VIDEO_EXTENSIONS.test(path) ? "Video" : "Audio";
}

// Chaîne JSON échappée (ExtendScript n'a pas toujours JSON.stringify)
function jsonString(s) {
    s = String(s);
    var out = '"';
    for (var i = 0; i < s.length; i++) {
        var c = s.charAt(i);
        var code = s.charCodeAt(i);
        if (c === '"') out += '\\"';
        else if (c === '\\') out += '\\\\';
        else if (code < 32 || code === 0x2028 || code === 0x2029) {
            var hex = code.toString(16);
            while (hex.length < 4) hex = "0" + hex;
            out += "\\u" + hex;
        }
        else out += c;
    }
    return out + '"';
}

// Index = position dans le menu des libellés de Premiere (BE.Prefs.LabelColors.n, vérifié dans les
// préférences de Premiere 2025) : 0 Violet, 1 Iris, 2 Caraïbe, 3 Lavande, 4 Céruléen, 5 Forêt,
// 6 Rose, 7 Mangue, 8 Pourpre, 9 Bleu, 10 Bleu-vert, 11 Magenta, 12 Brun roux, 13 Vert, 14 Marron, 15 Jaune
function getLabelColorIndex(avisStr) {
    if (avisStr.indexOf("MASTER") !== -1) return 13;   // Parfaite → Vert
    if (avisStr.indexOf("OK") !== -1) return 9;        // Bonne → Bleu
    if (avisStr.indexOf("Moyen") !== -1) return 0;     // Moyen → Violet
    if (avisStr.indexOf("Bof") !== -1) return 7;       // Bof → Mangue
    if (avisStr.indexOf("KO") !== -1) return 12;       // Ratée → Brun roux
    if (avisStr.indexOf("vérifier") !== -1) return 6;  // À vérifier → Rose (comme le panneau)
    return 9;
}

function getOrCreateBin(parentBin, binName) {
    for (var i = 0; i < parentBin.children.numItems; i++) {
        var item = parentBin.children[i];
        if (item.type === ProjectItemType.BIN && item.name === binName) return item;
    }
    return parentBin.createBin(binName);
}

function findItemByPath(bin, searchPath) {
    for (var i = 0; i < bin.children.numItems; i++) {
        var item = bin.children[i];
        if (item.type === ProjectItemType.BIN) {
            var found = findItemByPath(item, searchPath);
            if (found) return found;
        } else if (item.getMediaPath && item.getMediaPath() === searchPath) {
            return item;
        }
    }
    return null;
}

// Séquence vide, rangée dans destBin, aux réglages du premier rush vidéo (sinon audio).
// createNewSequence(nom, "") ouvrirait la boîte de dialogue « Nouvelle séquence » et bloquerait
// le script : on part de createNewSequenceFromClips, puis on vide les pistes.
function createSyncSequence(name, timelineGroups, destBin) {
    var first = null;
    for (var k in timelineGroups) {
        if (!timelineGroups.hasOwnProperty(k)) continue;
        for (var i = 0; i < timelineGroups[k].length; i++) {
            var r = timelineGroups[k][i];
            if (r.mediaType === "Video") { first = r; break; }
            if (!first) first = r;
        }
        if (first && first.mediaType === "Video") break;
    }
    if (!first) return null;

    var seqObj = app.project.createNewSequenceFromClips(name, [first.pItem], destBin);
    if (!seqObj) return null;
    var trackLists = [seqObj.videoTracks, seqObj.audioTracks];
    for (var l = 0; l < trackLists.length; l++) {
        for (var t = 0; t < trackLists[l].numTracks; t++) {
            var clips = trackLists[l][t].clips;
            for (var c = clips.numItems - 1; c >= 0; c--) clips[c].remove(false, false);
        }
    }
    return seqObj;
}

var TICKS_PER_SECOND = 254016000000;

// Durée d'une image de la séquence, en ticks
function frameTicks(seqObj) {
    var t = parseFloat(seqObj.timebase);
    return t > 0 ? t : TICKS_PER_SECOND / 25;
}

function timeFromTicks(ticks) {
    var t = new Time();
    t.ticks = String(Math.round(ticks));
    return t;
}

function lastClipOf(track) {
    return track.clips.numItems ? track.clips[track.clips.numItems - 1] : null;
}

// Une piste audio est libre à partir de startTicks si son dernier clip finit avant
function audioTrackFree(track, startTicks) {
    var c = lastClipOf(track);
    return !c || parseFloat(c.end.ticks) <= startTicks + 1;
}

// Place les rushs d'une prise, alignés sur le clap, à partir de l'image `startFrame`.
// L'image d'un rush vidéo ne peut commencer que sur une image entière : on règle son point
// d'entrée (arrondi par Premiere à l'image), on relit le point retenu, et le « reste »
// (clap - point d'entrée) est reporté sur les sons, réglés eux à l'échantillon près.
// Ainsi le clap tombe au même instant (début + reste) sur toutes les pistes.
function placeTakeGroup(seqObj, groupRushes, startFrame, tpf) {
    var startTicks = startFrame * tpf;
    var startTime = timeFromTicks(startTicks);
    var videos = [], audios = [];
    for (var i = 0; i < groupRushes.length; i++) (groupRushes[i].mediaType === "Video" ? videos : audios).push(groupRushes[i]);

    var rest = 0;          // secondes entre le début du clip et le clap
    var endTicks = startTicks;
    var noteEnd = function (clip) { if (clip) endTicks = Math.max(endTicks, parseFloat(clip.end.ticks)); };

    for (var v = 0; v < videos.length && v < seqObj.videoTracks.numTracks; v++) {
        var vr = videos[v];
        // Caméra principale : point d'entrée sur l'image qui précède le clap. Caméras suivantes :
        // image la plus proche de (clap - reste), une image ne pouvant pas être coupée en deux.
        var target = v === 0 ? vr.beepTime : Math.max(0, vr.beepTime - rest + 0.5 * tpf / TICKS_PER_SECOND);
        vr.pItem.setInPoint(target, 4);
        var inV = vr.pItem.getInPoint(1).seconds;
        if (v === 0) rest = vr.beepTime - inV;
        seqObj.videoTracks[v].overwriteClip(vr.pItem, startTime);
        noteEnd(lastClipOf(seqObj.videoTracks[v]));
        vr.pItem.clearInPoint();
    }

    // Les sons des caméras occupent les premières pistes audio : les sons externes vont sur les
    // pistes encore libres à cet endroit.
    var skipped = 0;
    var track = 0;
    for (var a = 0; a < audios.length; a++) {
        var ar = audios[a];
        while (track < seqObj.audioTracks.numTracks && !audioTrackFree(seqObj.audioTracks[track], startTicks)) track++;
        if (track >= seqObj.audioTracks.numTracks) { skipped++; continue; }
        var exactIn = Math.max(0, ar.beepTime - rest);
        ar.pItem.setInPoint(exactIn, 2);
        seqObj.audioTracks[track].overwriteClip(ar.pItem, startTime);
        // overwriteClip arrondit le point d'entrée à l'image de la séquence : on le règle ensuite
        // sur le clip de la séquence, qui accepte la précision de l'échantillon.
        var placedClip = lastClipOf(seqObj.audioTracks[track]);
        if (placedClip) placedClip.inPoint = timeFromTicks(exactIn * TICKS_PER_SECOND);
        noteEnd(placedClip);
        ar.pItem.clearInPoint();
        track++;
    }
    // prise suivante : sur l'image entière qui suit la fin de la plus longue
    return { endFrame: Math.ceil((endTicks - 1) / tpf), skipped: skipped };
}

// ------------------------------------------------------------------
// Traitement des rushs. Les données du projet (.onefile, app_data) sont
// fournies par le panneau ; rien n'est lu ni écrit sur disque ici.
// Retour : "SUCCESS|<message>|<liste encodée des rushs renommés>"
// ------------------------------------------------------------------
function processAnalyzedRushes(matchedEncoded, unmatchedEncoded, scriptEncoded) {
    if (!app.project) return "Erreur|Aucun projet ouvert.";

    var matchedList = [];
    var unmatchedList = [];
    var script = null;

    // Utilisation de "eval" comme solution de secours robuste pour Premiere Pro
    try { matchedList = eval("(" + decodeURIComponent(matchedEncoded) + ")"); } catch(e){}
    try { unmatchedList = eval("(" + decodeURIComponent(unmatchedEncoded) + ")"); } catch(e){}
    try { script = eval("(" + decodeURIComponent(scriptEncoded) + ")"); } catch(e){}
    if (!script) return "Erreur|Impossible de lire les données du projet Cinema Script.";
    var takes = script.takes || [];

    if (unmatchedList.length > 0) {
        var unrecBin = getOrCreateBin(app.project.rootItem, "NON RECONNUS (Échecs Synchro)");
        for (var i = 0; i < unmatchedList.length; i++) {
            var pItem = findItemByPath(app.project.rootItem, unmatchedList[i].path);
            if (pItem) pItem.moveBin(unrecBin);
        }
    }

    if (matchedList.length === 0) return "SUCCESS|Organisation terminée (0 fichiers reconnus).|" + encodeURIComponent("[]");

    var renamed = [];
    var seqGroups = {};
    for (var i = 0; i < matchedList.length; i++) {
        var m = matchedList[i];
        if (!seqGroups[m.seqId]) seqGroups[m.seqId] = [];
        seqGroups[m.seqId].push(m);
    }

    var totalOrganized = 0;
    var skippedAudio = 0;

    for (var sIdStr in seqGroups) {
        if (!seqGroups.hasOwnProperty(sIdStr)) continue;
        var sId = parseInt(sIdStr);
        var rushesForSeq = seqGroups[sIdStr];

        var seqBin = getOrCreateBin(app.project.rootItem, "SEQUENCE " + sId);
        var videoBin = getOrCreateBin(seqBin, "VIDEO");
        var audioBin = getOrCreateBin(seqBin, "AUDIO");
        var timelineGroups = {};

        for (var j = 0; j < rushesForSeq.length; j++) {
            var rush = rushesForSeq[j];
            var pItem = findItemByPath(app.project.rootItem, rush.path);

            if (pItem) {
                pItem.moveBin(rush.mediaType === "Video" ? videoBin : audioBin);

                var take = null;
                for (var t = 0; t < takes.length; t++) {
                    if (takes[t].seqId === rush.seqId && takes[t].planId === rush.planId && takes[t].prise === rush.priseId) {
                        take = takes[t];
                        break;
                    }
                }

                // Renommé et trié d'après le clap dans tous les cas ; couleur seulement si la prise
                // (et donc son avis) existe dans le projet.
                if (take) pItem.setColorLabel(getLabelColorIndex(take.avis || ""));
                var newName = rush.seqId + "." + rush.planId + "." + rush.priseId + "_" + pItem.name.replace(/^\d+\.\d+\.\d+_/, '');
                pItem.name = newName;

                renamed.push('{"uid":' + (take && take.uid ? jsonString(take.uid) : 'null') +
                    ',"seqId":' + rush.seqId + ',"planId":' + rush.planId + ',"prise":' + rush.priseId +
                    ',"name":' + jsonString(newName) + '}');

                var takeKey = rush.planId + "_" + rush.priseId;
                if (!timelineGroups[takeKey]) timelineGroups[takeKey] = [];
                rush.pItem = pItem;
                timelineGroups[takeKey].push(rush);
                totalOrganized++;
            }
        }

        var newSeqName = "SÉQUENCE " + sId + " - SYNCHRO";
        var seqObj = createSyncSequence(newSeqName, timelineGroups, seqBin);
        if (seqObj) {
            var currentTime = 0;
            var keys = [];
            for (var k in timelineGroups) { if(timelineGroups.hasOwnProperty(k)) keys.push(k); }
            keys.sort(function(a, b) {
                var partA = a.split('_'); var partB = b.split('_');
                var pA = parseInt(partA[0]), prA = parseInt(partA[1]);
                var pB = parseInt(partB[0]), prB = parseInt(partB[1]);
                if (pA !== pB) return pA - pB;
                return prA - prB;
            });

            var tpf = frameTicks(seqObj);
            var currentFrame = 0;
            for (var x = 0; x < keys.length; x++) {
                var placed = placeTakeGroup(seqObj, timelineGroups[keys[x]], currentFrame, tpf);
                skippedAudio += placed.skipped;
                currentFrame = placed.endFrame;
            }
        }
    }

    var msg = "Organisation terminée ! " + totalOrganized + " rush(s) traité(s).";
    if (skippedAudio) msg += " ⚠️ " + skippedAudio + " son(s) non placé(s) dans la séquence : plus de piste audio libre.";
    return "SUCCESS|" + msg + "|" + encodeURIComponent("[" + renamed.join(",") + "]");
}
