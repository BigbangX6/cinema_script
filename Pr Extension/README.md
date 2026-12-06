# Cinema Script — extension Premiere Pro

Panneau CEP pour Adobe Premiere Pro (`com.kino.derushage`, version 1.2.0).

Il affiche le projet Cinema Script de la scripte (découpage, plan de travail, prises et avis)
et, avec **🤖 Scanner & Synchro**, décode le clap audio des rushs sélectionnés pour les ranger,
les colorer, les renommer `S.P.T_…` et construire une séquence de synchro.

## Fonctionnement (One App)

Le projet Cinema Script est un fichier **`<Nom du projet>.onefile`** (JSON) que One App garde
dans Google Drive et que **Google Drive pour ordinateur** synchronise, par exemple :

```
G:\Mon Drive\One App\Cinema Script\Mon film.onefile
```

- **📂 Choisir le projet (.onefile)** : la boîte de dialogue s'ouvre dans
  `Mon Drive › One App › Cinema Script` (le lecteur Drive est détecté automatiquement).
  Le nom affiché est le nom du fichier.
- Le panneau relit le fichier à l'ouverture, quand il reprend le focus, toutes les 2 s s'il a
  changé (synchro Drive) et avant chaque « Scanner & Synchro ». Si la lecture échoue (fichier en
  cours d'écriture, « en ligne uniquement » sans connexion…), il réessaie 3 fois puis affiche
  l'erreur dans le journal en gardant l'affichage précédent.
- **L'extension n'écrit jamais dans le `.onefile`** : il appartient au téléphone de la scripte.

### Fichier annexe

Ce qui est propre au montage est enregistré à côté du projet Premiere (il faut donc que le
projet Premiere soit enregistré) :

```
<projet Premiere sans .prproj>_CinemaScript.json
{
  "onefilePath": "G:\\Mon Drive\\One App\\Cinema Script\\Mon film.onefile",
  "rushes": { "<uid de la prise>": ["2.1.3_A001C003.mov", "2.1.3_ZOOM0012.wav"] }
}
```

Clé de `rushes` : `uid` de la prise, ou `seqId.planId.prise` si elle n'en a pas. Un ancien
`<projet>_KinoData.json` est repris une seule fois (rushs sous `seqId.planId.prise`).

Un rush est associé à sa prise par `(séquence, plan, prise)` décodés du clap. Les numéros de
prise peuvent avoir des trous (une prise supprimée n'est pas renumérotée).

## Synchronisation audio (« Scanner & Synchro »)

Tout est en JavaScript dans le panneau (`sync/clap.js`, `sync/extract.js`) : plus de Python.
FFmpeg (`ffmpeg-static`) décode le son des rushs en mémoire, à leur fréquence d'origine, piste par
piste et canal par canal (8 canaux max, 120 premières secondes).

**Le clap** (app One App, classe `DigitalClapper`) joue `*S*P*T#*` : chaque caractère = 2 sinus
(10,7–12,5 kHz), 80 ms de son, 120 ms de silence. Point de synchro = début du `*` final.

**Détection** (`sync/clap.js`) :
1. *Décodage par attaques* : instants où les deux fréquences d'un caractère montent ensemble (une
   traîne de réverbération ne fait que décroître), lecture à la cadence de 200 ms.
2. *Calage sur le front de montée* de chaque ton (le son direct arrive avant les échos), droite
   passant par tous les tons (absorbe la dérive d'horloge du téléphone) ; l'écart des tons à la
   droite donne la précision affichée dans le journal.
3. *Contre-vérification* : avec le calage fin, les 7 fréquences sont remesurées pendant chaque ton ;
   le caractère lu doit dominer.

**Règle : refuser plutôt que se tromper.** Message incomplet, ambigu (deux caractères plausibles),
cadence anormale, tons incohérents (> 1 ms), fronts peu nets (bruit), désaccord entre les deux
étages, contre-vérification ratée, canaux en désaccord, ou **prise absente du projet** → le rush va
dans « NON RECONNUS » avec la raison dans le journal.

FFmpeg lit un canal à la fois (≈ 100 Mo de mémoire au plus) ; le clap est cherché d'abord dans les
30 premières secondes, puis jusqu'à 120 s.

**Placement dans Premiere** (`jsx/host.jsx`) : séquence créée avec les réglages de la première
caméra (`createNewSequenceFromClips`, sans boîte de dialogue), dans le chutier `SEQUENCE n`.
L'image ne pouvant commencer que sur une image entière, le point d'entrée vidéo est arrondi par
Premiere ; le reste (clap − point d'entrée) est reporté sur les sons, réglés à l'échantillon près
sur le clip de la séquence (`overwriteClip` arrondirait à l'image). V1 = caméra, A1 = son caméra,
A2… = sons externes. Le décalage son/image éventuel du conteneur caméra est compensé (horodatages
lus par FFmpeg).

**Mesures** (banc d'essai, 2 280 enregistrements simulés + vérification dans Premiere 2025) :
- 0 identification fausse ; dans Premiere, clap caméra / clap enregistreur alignés à 0,02–0,17 ms
  (25 / 23,976 / 29,97 / 50 i/s ; enregistreurs 44,1 / 48 / 96 kHz ; MOV avec son décalé).
- Reconnu à 100 % : AAC 64–256 kb/s, MP3, Opus, aigus coupés jusqu'à 6 kHz, clap à −50 dBFS,
  gain automatique, saturation, dérive d'horloge, clap tardif ; ≥ 90 % en salle réverbérante
  (RT60 0,3–1,5 s) ; jusqu'à −10/−20 dB de bruit selon le type (vent, musique…).
- Limites connues : bruit aigu continu (« s ») plus fort que le clap ; écho plus fort que le son
  direct (micro tourné vers un mur) → erreur possible de quelques ms ; saturation de l'enregistreur
  ≈ 1,4 ms de biais. Le son parcourt 1 m en 2,9 ms : une différence de distance entre le téléphone
  et les deux micros décale d'autant, comme avec une vraie claquette.

## Projets partagés (Google Drive pour ordinateur, Windows)

Un projet partagé par un autre compte apparaît dans « Mon Drive » sous forme de **raccourci
Drive**. Avec Google Drive pour ordinateur (testé en version 132, Windows 11), un raccourci vers
un **fichier** apparaît comme `Nom.onefile.lnk` de **0 octet**, sans cible exploitable : il
n'est pas lisible par l'extension (le panneau l'indique), et « Partagés avec moi » n'est pas
exposé sur le lecteur.

Piste (non vérifiée ici) : partager **un dossier** plutôt que le fichier. D'après Google, un
raccourci vers un dossier partagé est synchronisé comme un vrai dossier (le lecteur contient
déjà `G:\.shortcut-targets-by-id\` pour cela), ses `.onefile` seraient donc lisibles et mis à
jour. En attendant, le projet se choisit depuis l'ordinateur de son propriétaire.

## Installation

Premiere embarque son propre Node.js (activé par le manifest) : rien d'autre à installer pour
utiliser l'extension. Node.js / npm ne servent qu'à télécharger FFmpeg à l'installation.

1. Copier ce dossier dans le dossier des extensions CEP, sous le nom `cinema_script` :
   - Windows : `%APPDATA%\Adobe\CEP\extensions\cinema_script`
   - Mac : `~/Library/Application Support/Adobe/CEP/extensions/cinema_script`
2. Dans ce dossier (télécharge le FFmpeg du système, Windows ou Mac) :
   ```
   npm install
   ```
3. Autoriser les extensions non signées (PlayerDebugMode) — le numéro CSXS dépend de la version
   de Premiere (12 pour Premiere 2025), activer 10 à 12 ne coûte rien :
   - Windows :
     ```
     reg add HKCU\Software\Adobe\CSXS.12 /v PlayerDebugMode /t REG_SZ /d 1 /f
     ```
   - Mac :
     ```
     defaults write com.adobe.CSXS.12 PlayerDebugMode 1
     ```
4. Relancer Premiere Pro → menu **Fenêtre > Extensions > Cinema Script**.

## Développement

Un fichier `.debug` (non versionné) ouvre le débogage du panneau sur `http://localhost:8088` :

```xml
<?xml version="1.0" encoding="UTF-8"?>
<ExtensionList>
    <Extension Id="com.kino.derushage.panel">
        <HostList><Host Name="PPRO" Port="8088"/></HostList>
    </Extension>
</ExtensionList>
```
