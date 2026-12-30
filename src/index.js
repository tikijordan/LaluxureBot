import http from 'http';
import axios from 'axios';
import fs from 'fs';
import fse from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import makeWASocket, {
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    DisconnectReason,
    getContentType,
    downloadContentFromMessage,
 WAMessageStubType,
} from '@whiskeysockets/baileys';
import { isAntideleteEnabled } from './commands/security.js';
import { useDynamicMultiFileAuthState } from './utils/authState.js';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcodeterminal from 'qrcode-terminal';
import NodeCache from 'node-cache';
import { createKeyedSerialQueue } from './utils/keyedSerialQueue.js';
import { resetCiphertextFailures, trackCiphertextFailure } from './utils/sessionRecovery.js';
dotenv.config();
process.on('uncaughtException', (err) => {
    const msg = err?.message || String(err);
    console.error('❌ [Process] Uncaught Exception:', msg);
    if (msg.includes('Connection Closed') || msg.includes('Precondition Required')) {
        console.error('   → Baileys connection error (expected during reconnect)');
    } else {
        console.error('   → Stack:', err.stack);
    }
});

let _lastIgnoredRejectionLogAt = 0;
const _IGNORED_REJECTION_LOG_COOLDOWN_MS = 10_000;
function rejectionToString(err) {
    if (!err) return '';
    if (typeof err === 'string') return err;
    if (err instanceof Error) return `${err.message || ''}\n${err.stack || ''}`;
    if (typeof err === 'object') {
        const msg = err?.message || err?.reason || '';
        const stack = err?.stack || '';
        return `${msg}\n${stack}`;
    }

    return String(err);
}

function isExpectedConnectionCloseRejection(err) {
    const combined = rejectionToString(err);
    if (!combined) return false;
    const needles = [
        'Connexion Fermée',
        'Connection Closed',
        'close',
        'WebSocket was closed',
        'socket hang up',
        'ECONNRESET',
        'EPIPE',
    ];
    if (needles.some(n => combined.includes(n))) return true;
    const cause = err?.cause || err?.originalError || err?.error;
    if (cause && cause !== err) return isExpectedConnectionCloseRejection(cause);
    return false;
}

process.on('unhandledRejection', (err) => {
    if (isExpectedConnectionCloseRejection(err)) {
        const now = Date.now();
        if (now - _lastIgnoredRejectionLogAt > _IGNORED_REJECTION_LOG_COOLDOWN_MS) {
            _lastIgnoredRejectionLogAt = now;
            console.warn('[Baileys] Connexion fermée (reconnexion attendue)');
        }

        return;
    }

    console.error('❌ [Processus] Rejet Non Manipulé:', err?.message || err);
    if (err && err.stack) console.error(err.stack);
});

process.on('warning', (w) => {
    if (!w.message.includes('ExperimentalWarning')) {
        console.warn('⚠️  [Process] Warning:', w.message);
    }
});

const __dirname     = path.dirname(fileURLToPath(import.meta.url));
// Sessions stockées localement (dossier du projet, persistant). Mongo = sauvegarde seulement.
const SESSIONS_ROOT = process.env.SESSIONS_DIR
    ? path.resolve(process.env.SESSIONS_DIR)
    : path.join(__dirname, '../data/sessions');
const DATA_ROOT     = path.join(__dirname, '../data');
const DASH_DIR      = path.join(__dirname, '../dashboard');
// FIX (demande explicite) : un seul préfixe, celui du .env — plus de liste
// de préfixes alternatifs acceptés en silence (!, ., /, #, ♧...).
const PREFIX        = process.env.PREFIX || '!';
function detectCmdPrefix(text) {
    if (typeof text !== 'string') return null;
    return text.startsWith(PREFIX) ? PREFIX : null;
}
const PORT          = parseInt(process.env.PORT || '3000');
const BIND_HOST     = process.env.BIND_HOST || '0.0.0.0';
const startTime     = Date.now();
fse.ensureDirSync(SESSIONS_ROOT);
try {
    ensureBotModeFile();
} catch {}
fse.ensureDirSync(DATA_ROOT);
['stats','notes','banned'].forEach(d => fse.ensureDirSync(path.join(DATA_ROOT, d)));
if (!global.noTagGroups)  global.noTagGroups  = new Set();
if (!global.mutedMembers) global.mutedMembers  = new Set();
if (!global.botMessages)  global.botMessages   = new Map();
if (!global.automodGroups)    global.automodGroups    = new Set();
if (!global.floodGroups)      global.floodGroups      = new Map();
if (!global.floodTracker)     global.floodTracker     = new Map();
if (!global.maxMembersGroups) global.maxMembersGroups = new Map();
if (!global.lockdownGroups)   global.lockdownGroups   = new Set();
if (!global.antifakeGroups)   global.antifakeGroups   = new Set();
if (!global.slowmodeLastMsg)  global.slowmodeLastMsg  = new Map();
if (!global.captchaPending)   global.captchaPending   = new Map();
// Les sessions sont stockées sur disque et ne sont jamais effacées au démarrage/arrêt.

// Sauvegarde complète vers Atlas avant l'arrêt (plafonnée à 15 s)
async function saveAllToAtlasBeforeExit() {
    await Promise.race([
        saveAllActiveSessions(sessions),
        new Promise(r => setTimeout(r, 15000)),
    ]).catch(() => {});
}
// Arrêt propre (Ctrl+C, fermeture, SIGTERM) : copie finale de chaque session vers Atlas
// avant de quitter, pour que Atlas ait les dernières données si le disque est perdu ensuite.
let shuttingDown = false;
const gracefulExit = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Process] ${signal} — sauvegarde finale vers Atlas avant arrêt...`);
    await saveAllToAtlasBeforeExit();
    await releaseSessionInstanceLock();
    console.log('[Process] ✅ Sauvegarde finale terminée');
    process.exit(0);
};
process.on('SIGINT',  () => gracefulExit('SIGINT'));
process.on('SIGTERM', () => gracefulExit('SIGTERM'));
// nodemon redémarre avec SIGUSR2 : on sauvegarde puis on laisse le signal tuer le processus
process.once('SIGUSR2', async () => {
    await saveAllToAtlasBeforeExit();
    await releaseSessionInstanceLock();
    process.kill(process.pid, 'SIGUSR2');
});
const processedMsgIds = new Map(); // msgId → timestamp
const MSG_TTL = 10 * 60 * 1000;   // 10 minutes par message
setInterval(() => {
    const now = Date.now();
    for (const [id, ts] of processedMsgIds) {
        if (now - ts > MSG_TTL) processedMsgIds.delete(id);
    }
}, 60 * 1000); // check toutes les minutes

// FIX (messages en rafale dans le DM perso) : le handler 'messages.update'
// n'avait AUCUNE déduplication sur l'événement REVOKE (suppression). WhatsApp
// peut livrer le MÊME événement de suppression plusieurs fois (reconnexions,
// synchronisation multi-appareil) — et comme antidelete est maintenant
// toujours actif, chaque répétition renvoyait un NOUVEL exemplaire du
// message dans le DM personnel, en rafale. L'envoi rapide et répété de
// plusieurs messages à la suite semble aussi être ce qui les rend
// indéchiffrables (« En attente de ce message... ») côté WhatsApp.
// FIX (messages cassés quand plusieurs réponses IA partent vers le MÊME chat
// en même temps — ex. !chatbot + !ia + un message libre envoyés coup sur
// coup) : chaque appel IA est asynchrone (attente de Gemini), donc plusieurs
// réponses pour le même destinataire peuvent finir par s'envoyer en
// parallèle. Le chiffrement Signal est un ratchet SÉQUENTIEL par
// destinataire : deux envois concurrents vers le même JID peuvent
// désynchroniser ce compteur et rendre indéchiffrable un ou plusieurs des
// messages concernés — exactement le symptôme observé (la confirmation
// instantanée de !chatbot arrive bien, les 3 réponses IA qui se chevauchent
// arrivent cassées). On sérialise donc tous les envois PAR DESTINATAIRE :
// un seul en vol à la fois pour un même JID, sans bloquer les envois vers
// d'autres destinataires.
const queueSend = createKeyedSerialQueue(); // un seul envoi à la fois par destinataire

// RETIRÉ : assertSessions est rejeté par WhatsApp et ne répare pas les envois.
async function ensureFreshSession() { /* conservé pour compatibilité des appels existants */ }

const processedRevokeIds = new Map(); // key.id du message supprimé → timestamp

// FIX (le bot envoie des messages de bienvenue/au revoir en double, tout
// seul) : group-participants.update n'a AUCUNE déduplication, contrairement
// à messages.upsert (qui en a une depuis qu'on a découvert exactement ce
// problème pour les commandes rejouées après coupure). Si WhatsApp rejoue
// cet événement (reconnexion, resynchronisation), le bot renvoie le message
// de bienvenue/au revoir et relance le captcha pour des membres déjà
// traités depuis longtemps — sans qu'aucun message de l'utilisateur ne soit
// en cause. Clé = groupe + membre + action (pas d'identifiant unique propre
// à cet événement, donc une fenêtre de temps fait office de protection).
const processedParticipantEvents = new Map(); // "groupe|jid|action" → timestamp
const PARTICIPANT_EVENT_TTL = 10 * 60 * 1000; // 10 min
setInterval(() => {
    const now = Date.now();
    for (const [k, ts] of processedParticipantEvents) {
        if (now - ts > PARTICIPANT_EVENT_TTL) processedParticipantEvents.delete(k);
    }
}, 60 * 1000);
setInterval(() => {
    const now = Date.now();
    for (const [id, ts] of processedRevokeIds) {
        if (now - ts > MSG_TTL) processedRevokeIds.delete(id);
    }
}, 60 * 1000);
if (typeof global.gc === 'function') {
    setInterval(() => { try { global.gc(); } catch {} }, 5 * 60 * 1000);
}

// RETIRÉ : ce ping faisait doublon avec le mécanisme [SelfPing] déjà présent
// plus bas dans ce fichier (toutes les 4 min, repli Render/Railway/local plus
// complet). Deux pings séparés vers deux endpoints différents n'apportaient
// rien de plus et compliquaient le diagnostic.

const NOISE = ['Bad MAC','Session error','Failed to decrypt','libsignal',
    'MessageCounterError','Closing open session','Closing session:',
    'registrationId','_chains','currentRatchet','indexInfo',
    'ephemeralKeyPair','SessionEntry','chainKey','chainType',
    'rootKey','baseKey','RemoteIdentity'];
const _sw = process.stderr.write.bind(process.stderr);
process.stderr.write = (d, ...a) => { const s=d.toString(); if(NOISE.some(n=>s.includes(n))) return true; return _sw(d,...a); };
const _ce = console.error.bind(console);
console.error = (...a) => { const s=a.join(' '); if(NOISE.some(n=>s.includes(n))) return; _ce(...a); };
import { handleCommand } from './handler.js';
import { handleQuizAnswer } from './commands/divertissement.js';
import { handleTriviaAnswer } from './commands/games.js';
// isReplyToAI n'est plus utilisée : la réponse automatique en citant une
// ancienne réponse IA a été retirée (le chatbot ne se déclenche plus que via !chatbot).
import { runChatbotTurn, chatbotKey } from './commands/ai2.js';
import { trackMessage as trackGroupMsg } from './utils/groupstats.js';
// migrateSessionId n'est plus importée : plus aucun renommage de session (voir plus bas).
import { cleanupStaleSessionDocs, saveAllActiveSessions, restoreSessionFromAtlasIfNewer, listSessionsMongo, connectMongo, getMongoDb, saveSessionMongo, restoreAllSessions, deleteSessionMongo, deleteAllSessionsMongo, readSessionFiles } from './utils/mongostore.js';
import { getInstanceOwnerId, releaseLock, startLockHeartbeat, tryAcquireLock } from './utils/instancelock.js';
// getBotMode vient de utils/botmode.js, comme dans handler.js : une seule source de vérité
// pour le mode public/private (avant, index.js le lisait depuis commands/security.js).
import { isOwnerSender, ensureBotModeFile, canUseBot, getBotMode } from './utils/botmode.js';
import { cacheLidMapping, resolveIsOwner, extractMessageBody } from './utils/message.js';
import { autoSaveViewOnce, isViewOnceMessage } from './utils/viewonce.js';
// FIX (centralisation demandée) : toute la logique d'extraction de vue
// unique vit dans media.js — index.js ne fait plus qu'appeler cette seule
// fonction, pour les deux déclencheurs sans préfixe (réaction, texte).
import { runViewOnceExtraction } from './commands/media.js';
import { isAntilinkEnabled } from './utils/antilink.js';
import { getFilters as getBadWordFilters } from './utils/filter.js';
import { getSlowmode } from './utils/slowmode.js';
import { isBanned } from './utils/banned.js';
import { isFiltered as isMediaFiltered } from './utils/mediafilter.js';
import { addWarn, resetWarns } from './utils/warns.js';
import { isVip } from './utils/vip.js';
import { isWhitelisted } from './utils/whitelist.js';
import { getWelcomeConfig } from './utils/welcome.js';
import { isCaptchaEnabled, createChallenge } from './utils/captcha.js';
import { log as logGroupAction } from './utils/grouplogs.js';
const sessions = new Map();
const INSTANCE_LOCK_NAME = process.env.INSTANCE_LOCK_NAME || 'laluxurebot-whatsapp-session';
const INSTANCE_LOCK_OWNER_ID = getInstanceOwnerId();
const lockTtlEnv = Number.parseInt(process.env.INSTANCE_LOCK_TTL_MS || '90000', 10);
const INSTANCE_LOCK_TTL_MS = Number.isFinite(lockTtlEnv) ? Math.max(30_000, lockTtlEnv) : 90_000;
const lockHeartbeatEnv = Number.parseInt(process.env.INSTANCE_LOCK_HEARTBEAT_MS || '30000', 10);
const INSTANCE_LOCK_HEARTBEAT_MS = Number.isFinite(lockHeartbeatEnv)
    ? Math.min(Math.floor(INSTANCE_LOCK_TTL_MS / 2), Math.max(10_000, lockHeartbeatEnv))
    : 30_000;
const INSTANCE_LOCK_RETRY_MS = Math.min(15_000, INSTANCE_LOCK_HEARTBEAT_MS);
const INSTANCE_DEPLOY_ID = process.env.RENDER_INSTANCE_ID
    || process.env.RENDER_GIT_COMMIT
    || process.env.RAILWAY_REPLICA_ID
    || 'local';
let instanceLockHeartbeat = null;
let instanceLockRetryTimer = null;
let sessionStartupInProgress = false;
let lockWaitReason = null;
global.instanceLockHeld = false;

// Déballe les enveloppes WhatsApp : messages éphémères, vue unique, message modifié.
function unwrapMessage(m) {
    let cur = m || {};
    for (let i = 0; i < 4; i++) {
        const inner = cur.ephemeralMessage?.message
            || cur.viewOnceMessage?.message
            || cur.viewOnceMessageV2?.message
            || cur.viewOnceMessageV2Extension?.message
            || cur.editedMessage?.message;
        if (!inner) break;
        cur = inner;
    }
    return cur;
}

// Sauvegarde Atlas : au plus une fois toutes les 2 heures par session.
// Les fichiers locaux restent la source de vérité ; Mongo n'est qu'une copie.
const MONGO_BACKUP_INTERVAL_MS = 2 * 60 * 60 * 1000;
async function backupIfDue(st, number = st?.connectedNumber) {
    if (!st?.authPath || !number) return;
    if (Date.now() - (st.lastMongoBackupAt || 0) < MONGO_BACKUP_INTERVAL_MS) return;
    await backupSessionToMongo(st, number);
}
async function backupSessionToMongo(st, number = st?.connectedNumber || st?.id) {
    const saved = await saveSessionMongo(st.id, number, st.authPath).catch(() => false);
    if (saved) {
        st.lastMongoBackupAt = Date.now();
        st.lastMongoBackupWarningAt = null;
        return true;
    }

    if (process.env.NODE_ENV === 'production'
        && Date.now() - (st.lastMongoBackupWarningAt || 0) >= 5 * 60 * 1000) {
        st.lastMongoBackupWarningAt = Date.now();
        addLog('warn', `[${st.id}] Sauvegarde des clés de session vers MongoDB échouée — nouvelle tentative programmée`);
    }
    return false;
}
// Restaure depuis Atlas les sessions NON chargées dans ce processus, et seulement
// si la copie Atlas est plus récente que le disque. Une session active n'est jamais touchée.
async function restoreSessionsFromAtlas() {
    if (!global.instanceLockHeld) return;
    const docs = await listSessionsMongo();
    for (const d of docs) {
        const id = d._id;
        if (sessions.has(id)) continue;
        const r = await restoreSessionFromAtlasIfNewer(id, path.join(SESSIONS_ROOT, id));
        if (r === 'restored') addLog('success', `[Atlas] Session [${id}] mise à jour depuis la sauvegarde (plus récente que le disque)`);
    }
}
/** Résout ownerLid immédiatement (commandes groupe) — évite d'attendre lid-mapping ou le cooldown 60s. */
async function resolveOwnerLidIfNeeded(sock, state, ownerNum) {
    if (!ownerNum) return state.ownerLid || null;
    const envLid = (process.env.OWNER_LID || '').replace(/\D/g, '');
    if (envLid && !state.ownerLid) state.ownerLid = envLid;
    if (state.ownerLid) return state.ownerLid;
    try {
        if (sock.user?.lid) {
            state.ownerLid = sock.user.lid.split('@')[0].split(':')[0];
            return state.ownerLid;
        }
        const pairs = await sock.signalRepository.lidMapping.getLIDsForPNs([`${ownerNum}@s.whatsapp.net`]);
        if (pairs?.[0]?.lid) {
            state.ownerLid = pairs[0].lid.split('@')[0].split(':')[0];
            if (!state.lidCache) state.lidCache = {};
            state.lidCache[ownerNum] = state.ownerLid;
            state.lidCache[state.ownerLid] = ownerNum;
            addLog('info', `[${state.id}] ownerLid résolu à la demande: ${state.ownerLid}`);
        }
    } catch {}
    return state.ownerLid || null;
}

// Sessions supprimées volontairement : elles ne doivent plus être relancées automatiquement
const deletedSessionIds = new Set();
function forgetSession(sid) {
    deletedSessionIds.add(sid);
    clearReconnectTimer(sid);
    const st = sessions.get(sid);
    if (st?.atlasTimer) { clearTimeout(st.atlasTimer); st.atlasTimer = null; }
}

// RETIRÉ (demande explicite) : les constantes du watchdog proactif
// (CIPHER_STALL_*, RECEIVE_STALL_MS, STALL_RESTART_*, IQ_CHECK_TIMEOUT_MS)
// ont disparu avec lui. Il ne reste que les réglages du socket lui-même.
const WA_QUERY_TIMEOUT_MS    = 120 * 1000;       // jamais 0 : une requête perdue ne doit pas bloquer la réception
const WA_MAX_MSG_RETRY       = 5;                // demandes de renvoi d'un message illisible

// Cache des messages récents : sert à répondre aux « retry receipts » de WhatsApp.
// Sans ce cache, getMessage() renvoie undefined et WhatsApp ne peut pas récupérer un
// message : certains échanges restent indéchiffrables et le bot devient muet sur ce chat.
const recentMessages = new Map();
// FIX (placeholders « En attente de ce message ») : ce cache alimente
// getMessage(), la seule source que WhatsApp a pour resynchroniser un
// message déjà vu. 2000 peut s'épuiser trop vite avec beaucoup de groupes
// actifs — mais le service tourne avec seulement 400 Mo de heap autorisés
// (NODE_OPTIONS=--max-old-space-size=400) sur un conteneur à 512 Mo total
// (voir les crashes "JavaScript heap out of memory", code 139, dans les
// logs Render) : une limite trop haute (on l'avait montée à 10000)
// aggrave directement ce risque. 3000 est un compromis plus prudent tant
// que la mémoire disponible reste aussi serrée.
const RECENT_MESSAGES_MAX = 3000;
// IDs des messages envoyés par le bot : WhatsApp nous les renvoie en écho
// (fromMe=true). On les ignore pour ne jamais les traiter comme des reçus.
const sentMessageIds = new Map();
const SENT_IDS_MAX = 3000;
function rememberMessage(msg) {
    const id = msg?.key?.id;
    if (!id || !msg?.message) return;
    recentMessages.delete(id);
    recentMessages.set(id, msg);
    while (recentMessages.size > RECENT_MESSAGES_MAX) {
        const oldest = recentMessages.keys().next().value;
        recentMessages.delete(oldest);
    }
}

/** Activité RÉELLE reçue de WhatsApp (utilisée par le watchdog de réception). */
function touchSession(state) {
    if (!state) return;
    state.lastEventAt = Date.now();
    // Le trafic est revenu : on repart d'un backoff nul pour la surveillance.
    state.stallCooldownMs = 0;
    state.stallRestarts = 0;
}

/** Les handlers d'un ancien socket ne doivent jamais piloter la session courante. */
function isCurrentSocket(state, sock) {
    return !!state && state.sock === sock;
}

// Redémarre UNIQUEMENT le socket (creds.json, prekeys et clés de session sont conservés).
// C'est la seule action de récupération : elle rafraîchit le flux entrant sans casser
// l'appairage, sans supprimer de fichier et sans nouveau QR code.
function restartSocket(state, { reason = 'inconnu', delayMs = 2000 } = {}) {
    if (!global.instanceLockHeld || !state || state.restarting) return false;
    state.restarting = true;
    state.lastRestartReason = reason;
    state.lastRestartAt = Date.now();
    state.lastPing = null;
    state.pingFailures = 0;
    addLog('warn', `[${state.id}] Redémarrage du socket (${reason}) — identifiants conservés`);
    clearReconnectTimer(state.id);
    if (state.pingInterval) { clearInterval(state.pingInterval); state.pingInterval = null; }
    if (state.healthCheckInterval) { clearInterval(state.healthCheckInterval); state.healthCheckInterval = null; }
    const old = state.sock;
    state.sock = null;              // libère immédiatement startSession()
    state.connection = 'connecting';
    try {
        const n = state.connectedNumber;
        if (n && activeSocketByNumber.get(n)?.sock === old) activeSocketByNumber.delete(n);
    } catch {}
    setTimeout(() => {
        try { old?.ws?.close(); } catch {}
        try { old?.end(new Error(`restart:${reason}`)); } catch {}
    }, 0);
    const t = setTimeout(async () => {
        state.restarting = false;
        try {
            await startSession(state.id);
        } catch (e) {
            addLog('error', `[${state.id}] Redémarrage impossible: ${e.message} — nouvelle tentative dans 15s`);
            scheduleReconnect(state.id, 15_000);
            return;
        }
        if (state.sock || state.connection === 'open' || state.needsRepair) return;
        if (deletedSessionIds.has(state.id)) return;
        addLog('warn', `[${state.id}] Aucun socket après redémarrage — nouvelle tentative dans 30s`);
        scheduleReconnect(state.id, 30_000);
    }, Math.max(500, delayMs));
    t.unref?.();
    return true;
}

// Sauvegarde Atlas différée : une écriture au plus toutes les 2 min par session
const ATLAS_DEBOUNCE_MS = 2 * 60 * 1000;
function scheduleAtlasBackup(st) {
    if (!st?.authPath || st.atlasTimer) return;
    st.atlasTimer = setTimeout(async () => {
        st.atlasTimer = null;
        if (!await backupSessionToMongo(st)) scheduleAtlasBackup(st);
    }, ATLAS_DEBOUNCE_MS);
    st.atlasTimer.unref?.();
}
// Nettoyage Atlas toutes les 5h : supprime les sessions obsolètes (7 jours sans mise à jour, non actives)
setInterval(() => {
    cleanupStaleSessionDocs([...sessions.keys()], 7)
        .then(n => { if (n) addLog('info', `[Atlas] Nettoyage : ${n} session(s) obsolète(s) supprimée(s)`); })
        .catch(() => {});
}, 5 * 60 * 60 * 1000).unref?.();
// Vérification toutes les 10 min : sauvegarde seulement si 2h se sont écoulées
setInterval(() => {
    for (const st of sessions.values()) backupIfDue(st).catch(() => {});
}, 10 * 60 * 1000).unref?.();
global.sessions = sessions; // exposé pour que les commandes accèdent aux sockets de toutes les sessions
const logs = [];
const activeSocketByNumber = new Map(); // number -> { sessionId, sock }
const reconnectTimerBySessionId = new Map(); // sessionId -> timeout
// (reconnectBackoffBySessionId retiré : plus de backoff, voir getNextBackoffMs / logique Ely)
const recent440BySessionId = new Map(); // sessionId -> { count, firstAt }
function note440(sessionId) {
    const windowMs = 2 * 60 * 1000; // 2 minutes
    const now = Date.now();
    const e = recent440BySessionId.get(sessionId) || { count: 0, firstAt: now };
    if (now - e.firstAt > windowMs) {
        e.count = 0;
        e.firstAt = now;
    }

    e.count++;
    recent440BySessionId.set(sessionId, e);
    return e;
}

function getCooldownAfterRepeated440Ms(sessionId) {
    const e = recent440BySessionId.get(sessionId);
    if (!e) return 0;
    if (e.count >= 3) return 5 * 60 * 1000;
    return 0;
}

// FIX (boucle de reconnexion infinie — « le bot ne répond plus ») : notre
// backoff exponentiel « maison » avait un bug (428 remettait le délai à 3s,
// 408 seul doublait), et même corrigé, restait plus fragile que l'approche
// d'Ely bot : un délai FIXE de 15s pour toute déconnexion « classique »
// (tout code hors 401/440/500, déjà traités à part). Simple, et c'est le
// comportement dont Ely bot se sert déjà de façon stable. On aligne dessus :
// plus d'escalade ni de calcul, juste 15s, toujours.
const ELY_RECONNECT_DELAY_MS = 15000;

function getNextBackoffMs() {
    return ELY_RECONNECT_DELAY_MS;
}

function clearReconnectTimer(sessionId) {
    const t = reconnectTimerBySessionId.get(sessionId);
    if (t) {
        clearTimeout(t);
        reconnectTimerBySessionId.delete(sessionId);
    }
}

function scheduleReconnect(sessionId, delayMs = 3000) {
    clearReconnectTimer(sessionId);
    const t = setTimeout(async () => {
        reconnectTimerBySessionId.delete(sessionId);
        try {
            await startSession(sessionId);
        } catch (e) {
            // Ne jamais laisser une session morte sans nouvelle tentative : c'est
            // exactement ce qui donne un bot « connecté » mais totalement muet.
            const st = sessions.get(sessionId);
            if (st && !st.sock) st.connection = 'close';
            addLog('error', `[${sessionId}] Échec du démarrage/reconnexion: ${e.message} — nouvelle tentative dans 15s`);
            scheduleReconnect(sessionId, 15_000);
        }
    }, delayMs);
    reconnectTimerBySessionId.set(sessionId, t);
}

function ensureSingleActiveSocketForNumber(number, currentSessionId, currentSock) {
    if (!number) return;
    const prev = activeSocketByNumber.get(number);
    if (prev && prev.sock && prev.sock !== currentSock) {
        addLog('warn', `[${currentSessionId}] Un autre socket est déjà actif pour ${number} — fermeture de l'ancien (${prev.sessionId})`);
        try { prev.sock.ws?.close(); } catch {}
        try { prev.sock.end(); } catch {}
    }

    activeSocketByNumber.set(number, { sessionId: currentSessionId, sock: currentSock });
}

function addLog(level, msg) {
    const entry = { level, msg, time: new Date().toISOString() };
    logs.push(entry);
    if (logs.length > 200) logs.shift();
    const icon = { error:'❌', warn:'⚠️', success:'✅', info:'ℹ️' }[level] || 'ℹ️';
    console.log(`[${entry.time.slice(11,19)}] ${icon} ${msg}`);
}

function scheduleSessionStartupRetry(reason, delayMs = INSTANCE_LOCK_RETRY_MS) {
    if (reason && reason !== lockWaitReason) {
        lockWaitReason = reason;
        addLog('warn', reason);
    }
    if (instanceLockRetryTimer) return;
    instanceLockRetryTimer = setTimeout(() => {
        instanceLockRetryTimer = null;
        loadExistingSessions().catch(error => {
            addLog('error', `[Lock] Nouvelle tentative de démarrage: ${error.message}`);
            scheduleSessionStartupRetry(null);
        });
    }, delayMs);
    instanceLockRetryTimer.unref?.();
}

function stopSessionsAfterLockLoss() {
    for (const state of sessions.values()) {
        clearReconnectTimer(state.id);
        if (state.pingInterval) {
            clearInterval(state.pingInterval);
            state.pingInterval = null;
        }
        const sock = state.sock;
        state.sock = null;
        state.connection = 'close';
        state.restarting = false;
        try { sock?.ws?.close(); } catch {}
        try {
            const ending = sock?.end();
            ending?.catch?.(() => {});
        } catch {}
    }
}

async function acquireSessionInstanceLock(db) {
    if (!db) {
        if (process.env.NODE_ENV === 'production') {
            global.instanceLockHeld = false;
            scheduleSessionStartupRetry('[Lock] MongoDB indisponible — session WhatsApp en attente', 60_000);
            return false;
        }
        global.instanceLockHeld = true;
        lockWaitReason = null;
        addLog('warn', '[Lock] MongoDB indisponible — verrou distribué désactivé en environnement local');
        return true;
    }

    const result = await tryAcquireLock({
        db,
        lockName: INSTANCE_LOCK_NAME,
        ownerId: INSTANCE_LOCK_OWNER_ID,
        ttlMs: INSTANCE_LOCK_TTL_MS,
        deployId: INSTANCE_DEPLOY_ID,
    });
    if (!result.ok) {
        global.instanceLockHeld = false;
        scheduleSessionStartupRetry(
            `[Lock] Une autre instance gère la session WhatsApp (${result.holderDeploy || result.holder}); démarrage en attente`
        );
        return false;
    }

    global.instanceLockHeld = true;
    lockWaitReason = null;
    instanceLockHeartbeat?.stop();
    instanceLockHeartbeat = startLockHeartbeat({
        db,
        lockName: INSTANCE_LOCK_NAME,
        ownerId: INSTANCE_LOCK_OWNER_ID,
        ttlMs: INSTANCE_LOCK_TTL_MS,
        intervalMs: INSTANCE_LOCK_HEARTBEAT_MS,
        deployId: INSTANCE_DEPLOY_ID,
        onLost: holder => {
            global.instanceLockHeld = false;
            instanceLockHeartbeat = null;
            addLog('error', `[Lock] Verrou perdu au profit de ${holder?.holderDeploy || holder?.holder || 'une autre instance'} — fermeture des sockets`);
            stopSessionsAfterLockLoss();
            scheduleSessionStartupRetry('[Lock] En attente de récupérer le verrou WhatsApp');
        },
    });
    addLog('success', `[Lock] Verrou WhatsApp acquis (${result.reason})`);
    return true;
}

async function releaseSessionInstanceLock() {
    if (instanceLockRetryTimer) {
        clearTimeout(instanceLockRetryTimer);
        instanceLockRetryTimer = null;
    }
    instanceLockHeartbeat?.stop();
    instanceLockHeartbeat = null;
    const db = getMongoDb();
    if (db) {
        await releaseLock({ db, lockName: INSTANCE_LOCK_NAME, ownerId: INSTANCE_LOCK_OWNER_ID });
    }
    global.instanceLockHeld = false;
}

async function startSession(sessionId, phoneNumber = null) {
    if (!global.instanceLockHeld) {
        addLog('warn', `[${sessionId}] Démarrage refusé : cette instance ne possède pas le verrou WhatsApp`);
        return false;
    }
    if (deletedSessionIds.has(sessionId)) {
        addLog('info', `[${sessionId}] Session supprimée — pas de redémarrage automatique`);
        return;
    }
    // Le verrou Mongo doit être détenu avant toute création de socket.
    const existing = sessions.get(sessionId);
    if (existing?.sock && (existing.connection === 'open' || existing.connection === 'connecting')) { 
        addLog('warn',`Session ${sessionId} ignorée : ${existing.connection}`); 
        return; 
    }

    clearReconnectTimer(sessionId);
    const authPath = path.join(SESSIONS_ROOT, sessionId);
    fse.ensureDirSync(authPath); // ← crée le dossier AVANT useMultiFileAuthState
    // Session non finalisée (jumelage avorté / processus coupé pendant le code
    // d'appairage) : creds.me existe sans registered=true. Baileys tenterait alors
    // un LOGIN au lieu d'une inscription → WhatsApp refuse et aucun nouveau QR/code
    // n'est proposé. Même garde que la version Ely (Images/index.js).
    try {
        const credsPath = path.join(authPath, 'creds.json');
        if (fs.existsSync(credsPath)) {
            const creds = JSON.parse(fs.readFileSync(credsPath, 'utf-8'));
            if (creds && creds.registered !== true && creds.me) {
                delete creds.me;
                delete creds.pairingCode;
                fs.writeFileSync(credsPath, JSON.stringify(creds));
                addLog('warn', `[${sessionId}] Jumelage non finalisé détecté → réinitialisation, nouveau QR/code à venir`);
            }
        }
    } catch {}
    let state = sessions.get(sessionId);
    if (!state) {
        state = {
            id: sessionId, connection: 'connecting', qrCode: null, pairingCode: null,
            connectedNumber: null, sock: null, pingInterval: null, healthCheckInterval: null,
            commandsCount: 0, messagesCount: 0, recentCommands: [],
            lastPing: null, createdAt: new Date().toISOString(),
            authPath, // ← on stocke le chemin courant dans le state
        };

        sessions.set(sessionId, state);
    }

    state.connection = 'connecting';
    state.restarting = false;
    state.qrCode = null;
    state.pairingCode = null;
    state.authPath = authPath;
    state.lastEventAt = Date.now();
    state.startedAt = Date.now();
    addLog('info', `Démarrage session [${sessionId}]${phoneNumber ? ' (pairing: '+phoneNumber+')' : ''}...`);
    // Le dossier est résolu à chaque écriture : si la session est renommée après
    // connexion (sess_xxx → numéro), les creds suivent le nouveau dossier au lieu
    // d'échouer en ENOENT sur l'ancien dossier supprimé.
    const { state: auth, saveCreds: _saveCreds } = await useDynamicMultiFileAuthState(
        () => state.authPath || authPath,
        () => scheduleAtlasBackup(state)
    );
    const saveCreds = async () => {
        try { fse.ensureDirSync(state.authPath); } catch {}
        return _saveCreds();
    };

    const { version } = await fetchLatestBaileysVersion();
    const logger = pino({ level: 'silent' });
    if (!state.groupMetaCache) state.groupMetaCache = new NodeCache({ stdTTL: 5 * 60, useClones: false });
    const groupMetaCache = state.groupMetaCache;
    const sock = makeWASocket({
        version, logger, printQRInTerminal: false,
        auth: { creds: auth.creds, keys: makeCacheableSignalKeyStore(auth.keys, logger) },
        browser: ['Ubuntu','Chrome','20.0.0'],
        syncFullHistory: false, markOnlineOnConnect: true,
        // Repris de la version Ely (Images/index.js) : évite de charger l'historique
        // et d'écouter les newsletters/broadcasts inutiles → reconnexions plus rapides.
        shouldSyncHistoryMessage: () => false,
        shouldIgnoreJid: (jid) => !!jid && (jid.includes('@newsletter') || jid.endsWith('@@broadcast')),
        // Timeout fini (et non 0) : une requête sans réponse ne doit jamais bloquer
        // indéfiniment la file de déchiffrement (symptôme « connecté mais muet »).
        connectTimeoutMs: 60000, defaultQueryTimeoutMs: WA_QUERY_TIMEOUT_MS,
        // FIX (déconnexions 408 très régulières, toutes les ~80s) : un ping
        // toutes les 30s laisse 2-3 cycles sans trafic entre deux pings — si
        // un proxy/pare-feu entre le serveur et WhatsApp coupe les connexions
        // inactives après un délai plus court que ça (fréquent sur certains
        // hébergeurs), la coupure n'est détectée qu'au prochain ping, laissant
        // la session « morte » un moment avant le 408. Un ping plus fréquent
        // (10s) réduit la fenêtre d'inactivité et le délai de détection —
        // mitigation, pas une garantie si la plateforme impose une durée
        // maximale de connexion WebSocket quoi qu'il arrive.
        retryRequestDelayMs: 2000, maxMsgRetryCount: WA_MAX_MSG_RETRY, keepAliveIntervalMs: 10000,
        cachedGroupMetadata: async (jid) => groupMetaCache.get(jid),
        // Indispensable aux retry receipts : on doit pouvoir renvoyer un message déjà
        // envoyé/reçu quand WhatsApp le demande (sondages + messages non déchiffrés).
        getMessage: async (key) =>
            recentMessages.get(key?.id)?.message
            || global.pollStore?.get(key?.id)?.msg?.message
            || undefined,
    });

    state.sock = sock;
    sock.state = state;
    if (!sock.__sendMessageWrapped) {
        const _origSendMessage = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, options) => {
            // REVERT (preuve que ça causait le problème qu'on voulait éviter) :
            // forcer systématiquement un NOUVEAU jeu de clés (assertSessions)
            // avant CHAQUE premier envoi après 5 min d'inactivité, vers
            // N'IMPORTE QUEL destinataire, détruit une session qui fonctionnait
            // peut-être très bien — pour la remplacer par une nouvelle qui doit
            // se re-synchroniser avec l'appareil du destinataire, ce qui peut
            // elle-même échouer et produire EXACTEMENT le symptôme qu'on
            // voulait soigner. On revient à un usage ciblé : seulement pour
            // les automatisations où on a la PREUVE d'un problème récurrent
            // (anti-delete et interception vue unique vers le DM perso), pas
            // pour chaque commande normale vers un contact qui n'a jamais rien
            // montré d'anormal.
            // Une citation ne peut référencer qu'un message du MÊME chat. Quand
            // une commande tapée dans un autre DM/groupe est redirigée vers ton
            // chat perso, le « quoted » vient d'une autre conversation :
            // WhatsApp affiche alors « En attente de ce message... ». On retire
            // la citation dans ce cas (le texte/média reste intact).
            if (options?.quoted && jid) {
                const quotedChat = options.quoted.key?.remoteJid;
                if (quotedChat && quotedChat !== jid) {
                    options = { ...options, quoted: undefined };
                }
            }
            // FIX (messages vides) : filet de sécurité UNIQUE pour tous les
            // envois — TOUTES les commandes ET les automatisations (anti-delete,
            // interception vue unique vers le DM perso, etc.). Avant, chaque bug
            // du genre (déballage d'enveloppe trop court, média déjà expiré côté
            // WhatsApp, variable de texte mal construite, clé de contenu
            // simplement oubliée...) finissait par envoyer une bulle vide ou un
            // média cassé. On bloque ici n'importe quel envoi sans contenu
            // exploitable AVANT qu'il ne parte, plutôt que de corriger chaque
            // site d'appel un par un.
            if (content && typeof content === 'object'
                && !content.delete && !content.react && !content.edit) {
                const mediaKeys = ['image', 'video', 'audio', 'sticker', 'document'];
                const mediaKey = mediaKeys.find(k => k in content);
                const mediaVal = mediaKey ? content[mediaKey] : undefined;
                // Média valide = buffer non vide, OU objet { url } non vide, OU
                // flux déjà préparé par Baileys (stream).
                const hasUsableMedia = !!mediaKey && (
                    (Buffer.isBuffer(mediaVal) && mediaVal.length > 0)
                    || (mediaVal && typeof mediaVal === 'object'
                        && typeof mediaVal.url === 'string' && mediaVal.url.trim() !== '')
                    || (mediaVal && typeof mediaVal === 'object' && mediaVal.stream)
                );
                const hasText = typeof content.text === 'string' && content.text.trim() !== '';
                // Types de contenu valides SANS texte ni média classique.
                const OTHER_RENDERABLE = [
                    'location', 'contacts', 'buttonsMessage', 'templateMessage',
                    'listMessage', 'poll', 'product', 'groupInvite', 'pin',
                    'viewOnceMessage', 'forward',
                ];
                const hasOtherRenderable = OTHER_RENDERABLE.some(k => k in content);
                const isDegenerate = mediaKey
                    ? !hasUsableMedia                       // clé média présente mais vide/invalide
                    : (!hasText && !hasOtherRenderable);    // ni texte ni média ni autre contenu valide
                if (isDegenerate) {
                    addLog('warn', `[${sessionId}] Envoi bloqué (contenu vide/dégénéré) vers ${jid} — clés: ${Object.keys(content).join(',') || '(aucune)'}`);
                    return null;
                }
            }
            // Pas de limite de temps imposée ici : la réponse attend l'envoi réel.
            const t0 = Date.now();
            if (!sock.__sentJids) sock.__sentJids = new Set();
            const firstToJid = !sock.__sentJids.has(jid);
            sock.__sentJids.add(jid);
            let result;
            try {
                // FIX : un seul envoi en vol à la fois par destinataire (voir
                // sendQueueByJid plus haut) — évite la corruption de session
                // Signal par chevauchement d'envois concurrents vers le même JID.
                result = jid
                    ? await queueSend(jid, () => _origSendMessage(jid, content, options))
                    : await _origSendMessage(jid, content, options);
            } finally {
                const dt = Date.now() - t0;
                if (dt > 3000) addLog('warn', `[${sessionId}] envoi lent ${(dt/1000).toFixed(1)}s vers ${jid?.endsWith('@g.us') ? 'groupe' : 'privé'} (1er envoi vers ce chat: ${firstToJid})`);
            }
            try {
                // Conserve le message envoyé pour répondre aux retry receipts de WhatsApp.
                if (result?.key?.id && result?.message) rememberMessage({ key: result.key, message: result.message });
                // Mémorise l'ID pour ignorer l'écho de nos propres envois.
                if (result?.key?.id) {
                    sentMessageIds.set(result.key.id, Date.now());
                    while (sentMessageIds.size > SENT_IDS_MAX) {
                        sentMessageIds.delete(sentMessageIds.keys().next().value);
                    }
                }
                if (jid && jid.endsWith('@g.us') && result?.key) {
                    if (!global.botMessages.has(jid)) global.botMessages.set(jid, []);
                    const arr = global.botMessages.get(jid);
                    arr.push(result.key);
                    if (arr.length > 100) arr.splice(0, arr.length - 100);
                }
            } catch {}
            return result;
        };

        sock.__sendMessageWrapped = true;
    }

    function wrapHandler(name, handler) {
        return async (...args) => {
            try {
                return await handler(...args);
            } catch (err) {
                const msg = err?.message || String(err);
                if (msg.includes('Connection Closed') || msg.includes('Precondition Required')) {
                    console.error(`[${name}] Connection error (expected):`, msg);
                } else {
                    console.error(`[${name}] Unhandled error:`, msg);
                    if (err?.stack) console.error(err.stack);
                }
            }
        };
    }

    sock.ev.on('creds.update', wrapHandler('creds.update', async () => {
        if (!isCurrentSocket(state, sock)) return; // un ancien socket ne doit pas écraser les creds
        await saveCreds(); // Écriture disque local
        scheduleAtlasBackup(state); // Atlas : au plus une écriture toutes les 2 min, seulement si les identifiants ont changé
        try {
            const sessionData = readSessionFiles(state.authPath);
            if (Object.keys(sessionData).length > 0)
                state.sessionString = Buffer.from(JSON.stringify(sessionData)).toString('base64');
        } catch {}
    }));

    if (phoneNumber && !auth.creds.registered) {
        setTimeout(async () => {
            try {
                const num = phoneNumber.replace(/\D/g, '');
                const code = await sock.requestPairingCode(num);
                state.pairingCode = code;
                addLog('success', `[${sessionId}] Pairing code: ${code}`);
            } catch (e) {
                addLog('error', `[${sessionId}] Erreur pairing code: ${e.message}`);
            }
        }, 3000);
    }

    sock.ev.on('lid-mapping.update', ({ pn, lid }) => {
        if (!isCurrentSocket(state, sock)) return;
        if (!pn || !lid) return;
        const previousOwnerLid = state.ownerLid;
        const ownerNum = (state.connectedNumber || sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
        cacheLidMapping(state, pn, lid, [ownerNum, process.env.OWNER_NUMBER]);
        if (state.ownerLid && state.ownerLid !== previousOwnerLid) {
            addLog('info', `[${state.id}] ownerLid corrigé via lid-mapping.update: ${state.ownerLid}`);
        }
    });

    async function resendDeletedMessage(sock, chat, origMsg, deleterJid, ownerNumber) {
        // Le message est renvoyé dans la conversation personnelle du propriétaire
        const to = `${ownerNumber}@s.whatsapp.net`;
        // Rafraîchissement ciblé : seulement ici (anti-delete vers le DM
        // perso), où une session cassée qui ne se résout JAMAIS a déjà été
        // observée à plusieurs reprises — pas sur chaque envoi de commande.
        await ensureFreshSession(sock, to);
        // FIX : ne déballait qu'UN SEUL niveau d'ephemeralMessage (comme l'ancien
        // bug de viewonce.js). Un message supprimé doublement enveloppé
        // (éphémère + autre conteneur) ne trouvait ni texte ni média → `raw`
        // restait un objet vide, et le message renvoyé dans le DM perso était
        // soit vide, soit absent. On réutilise le déballage récursif déjà
        // utilisé pour les commandes.
        const raw = unwrapMessage(origMsg.message) || {};
        const who = deleterJid.split('@')[0].split(':')[0];
        let where = 'dans une conversation privée';
        if (chat.endsWith('@g.us')) {
            const subject = state.groupMetaCache?.get(chat)?.subject
                || await sock.groupMetadata(chat).then(m => m.subject).catch(() => null)
                || chat.split('@')[0];
            where = `dans le groupe "${subject}"`;
        }
        const pseudo = state.pushNames?.get(deleterJid)
            || ((origMsg.key?.participant || origMsg.key?.remoteJid) === deleterJid ? origMsg.pushName : null)
            || who;
        const text = raw.conversation || raw.extendedTextMessage?.text || '';
        const mediaType = ['imageMessage', 'videoMessage', 'audioMessage', 'stickerMessage', 'documentMessage']
            .find(t => raw[t]);
        const header = `🗑️ *Message supprimé* ${where}\n👤 Supprimé par : *${pseudo}* (${who})`;
        if (!mediaType) {
            if (!text) return;
            await sock.sendMessage(to, { text: `${header}\n\n${text}` });
            return;
        }
        const kind = mediaType.replace('Message', '');
        const caption = `${header}${raw[mediaType].caption ? `\n\n${raw[mediaType].caption}` : ''}`;
        let buffer;
        let downloadError = null;
        try {
            const stream = await downloadContentFromMessage(raw[mediaType], kind);
            const chunks = [];
            for await (const c of stream) chunks.push(c);
            buffer = Buffer.concat(chunks);
        } catch (e) {
            buffer = Buffer.alloc(0);
            downloadError = e.message; // FIX : on garde la vraie erreur au lieu de la jeter
        }
        // Le média d'un message déjà supprimé est souvent invalidé côté
        // WhatsApp (clé/CDN expirée) — le téléchargement réussit parfois tout
        // en renvoyant 0 octet, ce qui produisait une bulle image/vidéo
        // cassée dans le DM perso. On prévient avec un message texte plutôt
        // que d'envoyer un média vide, en montrant la vraie cause si on l'a.
        if (!buffer.length) {
            const reason = downloadError ? `(${downloadError})` : '(déjà expiré côté WhatsApp)';
            await sock.sendMessage(to, { text: `${header}\n\n⚠️ Média supprimé — impossible de le récupérer ${reason}.` });
            return;
        }
        if (kind === 'image') await sock.sendMessage(to, { image: buffer, caption });
        else if (kind === 'video') await sock.sendMessage(to, { video: buffer, caption });
        else if (kind === 'audio') await sock.sendMessage(to, { audio: buffer, mimetype: raw.audioMessage.mimetype || 'audio/ogg; codecs=opus', ptt: !!raw.audioMessage.ptt });
        else if (kind === 'sticker') await sock.sendMessage(to, { sticker: buffer });
        else await sock.sendMessage(to, { document: buffer, mimetype: raw.documentMessage.mimetype || 'application/octet-stream', fileName: raw.documentMessage.fileName || 'fichier', caption });
    }

    sock.ev.on('messages.update', (updates) => {
        if (!isCurrentSocket(state, sock)) return;
        touchSession(state);
        for (const { key, update } of updates) {
            // ── Anti-delete : message supprimé par un membre → on le renvoie dans le groupe ──
            if (update?.messageStubType === WAMessageStubType.REVOKE) {
                const chat = key?.remoteJid;
                const deleter = update.key?.participant || update.key?.remoteJid || '';
                // Toutes les conversations (groupes et privés). Les suppressions faites
                // par le bot ou par toi-même (fromMe) sont ignorées.
                if (chat && !update.key?.fromMe && isAntideleteEnabled()) {
                    // FIX : déduplication — sans ça, le même événement REVOKE
                    // livré plusieurs fois par WhatsApp renvoyait plusieurs
                    // fois le même message supprimé dans le DM perso.
                    const revokeId = key?.id;
                    if (revokeId && processedRevokeIds.has(revokeId)) { continue; }
                    if (revokeId) processedRevokeIds.set(revokeId, Date.now());
                    const cached = state.msgCache?.get(key.id);
                    if (!cached) { addLog('warn', `[${state.id}] Anti-delete: message supprimé inconnu du cache (id=${key.id})`); }
                    else {
                        resendDeletedMessage(sock, chat, cached.msg, deleter, state.connectedNumber).catch(e => addLog('warn', `[${state.id}] Anti-delete: ${e.message}`));
                    }
                }
                continue;
            }
            if (!update?.pollUpdates?.length) continue;
            const poll = global.pollStore?.get(key?.id);
            if (poll && !poll.closed) poll.updates.push(...update.pollUpdates);
        }
    });

    sock.ev.on('messages.reaction', async (events) => {
        if (!isCurrentSocket(state, sock)) return;
        touchSession(state);
        const OWNER = (state.connectedNumber || sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
        const OWNER_PERSONAL = (process.env.OWNER_NUMBER || '').replace(/\D/g, '').replace(/^0+/, '');
        for (const { key, reaction } of events) {
            try {
                if (!reaction?.text) continue;          // réaction retirée → ignorer
                // reaction.key = enveloppe de LA RÉACTION elle-même (qui a réagi) ;
                // key = clé du message CIBLE (celui sur lequel on a réagi).
                const reactorJid = reaction.key?.participant || reaction.key?.remoteJid || '';
                const reactorIsLid = reactorJid.endsWith('@lid');
                const reactorLidNum = reactorIsLid ? reactorJid.split('@')[0].split(':')[0] : null;
                const reactorNumber = reactorIsLid ? null : (reactorJid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
                // FIX : avant, seul fromMe (même compte que le bot) ou le LID du bot
                // étaient reconnus. Un propriétaire utilisant un numéro perso distinct
                // (OWNER_NUMBER) dans un groupe où le bot est un autre compte n'était
                // donc jamais reconnu comme owner — la réaction était ignorée en silence.
                const isOwnerReaction = !!reaction.key?.fromMe
                    || (state.ownerLid && reactorLidNum && reactorLidNum === state.ownerLid)
                    || (OWNER_PERSONAL && reactorNumber && reactorNumber === OWNER_PERSONAL)
                    || (reactorNumber && reactorNumber === OWNER);
                if (!isOwnerReaction) continue;          // seul l'owner (toi) peut déclencher — on ignore tout le reste AVANT de logger, pour ne pas spammer les logs avec les réactions des autres membres
                if (!key?.id) continue;
                const cached = state.msgCache?.get(key.id);
                addLog('info', `[${state.id}] REACTION (owner) reçue: text="${reaction?.text}" targetId=${key?.id} enCache=${!!cached} dejaVu=${processedMsgIds.has(key?.id)} remoteJid=${key?.remoteJid}`);
                if (!cached) continue; // message inconnu (pas reçu pendant cette session, ou trop ancien/évincé du cache)
                // FIX (centralisation demandée) : toute la logique d'extraction
                // vit désormais dans media.js (runViewOnceExtraction) — plus de
                // copie de cette logique ici, pour éviter les conflits de priorité
                // entre les différents déclencheurs (réaction, texte, commande).
                const voResult = await runViewOnceExtraction({
                    sock, msg: cached.msg, quotedMessage: cached.msg.message, stanzaId: key.id,
                    sendTo: `${OWNER}@s.whatsapp.net`,
                    senderNumber: cached.senderNumber, isGroup: cached.isGroup,
                    from: cached.from, senderJid: cached.senderJid, owner: OWNER,
                });
                if (voResult.ok) addLog('info', `[${state.id}] VO récupérée via réaction manuelle (secours)`);
                else if (voResult.error === 'invalid-media') {
                    addLog('warn', `[${state.id}] Réaction sur un message NON reconnu comme vue unique`);
                }
            } catch (e) {
                addLog('error', `[${state.id}] VO réaction: ${e.message}`);
            }
        }
    });

    setInterval(() => {
        if (!state.msgCache) return;
        const now = Date.now();
        for (const [id, entry] of state.msgCache) {
            if (now - entry.ts > 24 * 60 * 60 * 1000) state.msgCache.delete(id);
        }
    }, 60 * 60 * 1000);
    sock.ev.on('group-participants.update', wrapHandler('group-participants.update', async ({ id: from, participants, action }) => {
        if (!isCurrentSocket(state, sock)) return;
        touchSession(state);
        if (!from || !participants?.length) return;
        try {
            const meta = await sock.groupMetadata(from).catch(() => null);
            if (meta) state.groupMetaCache?.set(from, meta); // garder le cache à jour après un changement de membres
            const groupName = meta?.subject || '';
            if (action === 'add') {
                for (const jid of participants) {
                    const pKey = `${from}|${jid}|add`;
                    if (processedParticipantEvents.has(pKey)) continue;
                    processedParticipantEvents.set(pKey, Date.now());
                    const number = jid.split('@')[0];
                    const name = number;
                    if (global.antifakeGroups.has(from)) {
                        const isSuspect = !/^\d{8,15}$/.test(number) ||
                            /^(1|0)/.test(number); // formats manifestement invalides
                        if (isSuspect) {
                            try {
                                await sock.groupParticipantsUpdate(from, [jid], 'remove');
                                logGroupAction(from, 'antifake_kick', 'system', number);
                            } catch {}
                            continue;
                        }
                    }
                    const max = global.maxMembersGroups.get(from);
                    if (max && meta?.participants?.length > max) {
                        try {
                            await sock.groupParticipantsUpdate(from, [jid], 'remove');
                            await sock.sendMessage(from, { text: `👥 Groupe complet (limite: ${max}), *${number}* a été refusé.` });
                        } catch {}
                        continue;
                    }
                    if (global.lockdownGroups.has(from)) {
                        try { await sock.groupParticipantsUpdate(from, [jid], 'remove'); } catch {}
                        continue;
                    }
                    try {
                        const config = getWelcomeConfig(from);
                        if (config?.welcome) {
                            const text = config.welcome
                                .replace(/{nom}/g, name)
                                .replace(/{groupe}/g, groupName)
                                .replace(/{date}/g, new Date().toLocaleDateString('fr-FR'));
                            await sock.sendMessage(from, { text, mentions: [jid] });
                        }
                    } catch {}
                    if (isCaptchaEnabled(from)) {
                        try {
                            const challenge = createChallenge(from, jid);
                            if (challenge) {
                                await sock.sendMessage(jid, {
                                    text: `🔐 Vérification anti-bot pour rejoindre *${groupName}*\n\n${challenge.question}\n\n_Réponds en privé dans les 2 minutes, sinon tu seras expulsé._`,
                                });
                                const key = `${from}__${jid}`;
                                if (global.captchaPending.get(key)?.timer) clearTimeout(global.captchaPending.get(key).timer);
                                const timer = setTimeout(async () => {
                                    if (global.captchaPending.get(key)) {
                                        try { await sock.groupParticipantsUpdate(from, [jid], 'remove'); } catch {}
                                        global.captchaPending.delete(key);
                                    }
                                }, 2 * 60 * 1000);
                                global.captchaPending.set(key, { answer: challenge.answer, timer });
                            }
                        } catch {}
                    }
                }
            } else if (action === 'remove') {
                for (const jid of participants) {
                    const pKey = `${from}|${jid}|remove`;
                    if (processedParticipantEvents.has(pKey)) continue;
                    processedParticipantEvents.set(pKey, Date.now());
                    const number = jid.split('@')[0];
                    try {
                        const config = getWelcomeConfig(from);
                        if (config?.goodbye) {
                            const text = config.goodbye
                                .replace(/{nom}/g, number)
                                .replace(/{groupe}/g, groupName)
                                .replace(/{date}/g, new Date().toLocaleDateString('fr-FR'));
                            await sock.sendMessage(from, { text });
                        }
                    } catch {}
                    const key = `${from}__${jid}`;
                    if (global.captchaPending.has(key)) {
                        clearTimeout(global.captchaPending.get(key).timer);
                        global.captchaPending.delete(key);
                    }
                }
            }
        } catch (err) {
            addLog('error', `[${state.id}] group-participants.update: ${err.message}`);
        }
    }));

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (!isCurrentSocket(state, sock)) return; // événement d'un socket remplacé
        if (qr && !phoneNumber) {
            state.qrCode = qr;
            state.connection = 'connecting';
            qrcodeterminal.generate(qr, { small: true });
            addLog('info', `[${sessionId}] QR prêt — scannez avec WhatsApp`);
        }

        if (connection === 'open') {
            const num = sock.user?.id?.split(':')[0] || sock.user?.id || sessionId;
            state.ownerLid = sock.user?.lid ? sock.user.lid.split('@')[0].split(':')[0] : null;
            if (!state.ownerLid && num) {
                try {
                    const ownerPnJid = num + '@s.whatsapp.net';
                    const pairs = await sock.signalRepository.lidMapping.getLIDsForPNs([ownerPnJid]);
                    if (pairs && pairs.length > 0) {
                        state.ownerLid = pairs[0].lid.split('@')[0].split(':')[0];
                        addLog('info', `[${sessionId}] ownerLid résolu: ${state.ownerLid}`);
                    }
                } catch {}
            }
            if (!state.ownerLid && num) {
                [5000, 15000, 30000].forEach(delay => {
                    setTimeout(async () => {
                        if (state.ownerLid || state.connection !== 'open') return;
                        try {
                            if (sock.user?.lid) {
                                state.ownerLid = sock.user.lid.split('@')[0].split(':')[0];
                                addLog('info', `[${state.id}] ownerLid résolu (retry ${delay/1000}s, sock.user.lid): ${state.ownerLid}`);
                                return;
                            }
                            const pairs = await sock.signalRepository.lidMapping.getLIDsForPNs([`${num}@s.whatsapp.net`]);
                            if (pairs?.[0]?.lid) {
                                state.ownerLid = pairs[0].lid.split('@')[0].split(':')[0];
                                addLog('info', `[${state.id}] ownerLid résolu (retry ${delay/1000}s, getLIDsForPNs): ${state.ownerLid}`);
                            }
                        } catch {}
                    }, delay);
                });
            }
            state.connection = 'open';
            state.qrCode = null;
            state.pairingCode = null;
            state.connectedNumber = num;
            state.lastActivity    = Date.now();
            state.lastConnectedAt = Date.now(); // pour la reconnexion périodique
            // Le flux entrant est considéré sain au moment de la connexion.
            state.lastEventAt      = Date.now();
            state.restarting       = false;
            state.needsRepair      = false;
            state.pingFailures     = 0;
            state.lastPing         = null;
            // FIX : ne plus remettre le backoff à 3s ici inconditionnellement —
            // voir getNextBackoffMs (STABLE_UPTIME_MS) pour pourquoi.
            ensureSingleActiveSocketForNumber(num, state.id, sock);
            // RETIRÉ (demande explicite) : plus AUCUN renommage, ni sur le
            // disque, ni en mémoire, ni dans Mongo. L'identifiant de session
            // (state.id, clé dans la Map sessions, dossier sur le disque) reste
            // exactement celui attribué à la création, pour toute la durée de
            // vie de la session — rien n'est déplacé, copié, supprimé ou
            // renommé pendant ni après la connexion. state.connectedNumber
            // (déjà renseigné juste au-dessus) reste le seul moyen d'associer
            // cette session à un numéro WhatsApp, pour l'affichage et la
            // détection du propriétaire — sans jamais toucher à state.id.
            state.badSessionCount = 0;
            state.badSessionFirstAt = null;
            state.cipherCount = 0; // reset compteur messages illisibles après reconnexion réussie
            resetCiphertextFailures(state);
            addLog('success', `[${state.id}] Connecté — Owner auto: ${num}${state.ownerLid ? ` (LID: ${state.ownerLid})` : ''} | Préfixe: ${PREFIX}`);
            // Auto-réparation : si les prekeys privées manquent (ancienne logique qui les
            // supprimait, restauration partielle…), on publie un nouveau lot. Sans ça,
            // WhatsApp distribue des prekeys que le bot ne peut plus déchiffrer.
            setTimeout(async () => {
                if (!isCurrentSocket(state, sock)) return;
                try {
                    const prekeyFiles = fs.readdirSync(state.authPath).filter(f => /^pre-key-\d+\.json$/.test(f));
                    // 0 prekey après 15 s = Baileys n'en a pas non plus publié (session
                    // endommagée par l'ancienne logique) → on publie un lot neuf.
                    if (prekeyFiles.length === 0 && typeof sock.uploadPreKeys === 'function') {
                        await sock.uploadPreKeys();
                        addLog('warn', `[${state.id}] Aucune prekey locale — nouveau lot publié pour rétablir la réception`);
                    }
                } catch (e) {
                    addLog('warn', `[${state.id}] Réparation des prekeys impossible: ${e.message}`);
                }
            }, 15000);
// ⏳ PRÉCHAUFFAGE DIFFÉRÉ des groupes : le bot répond immédiatement, les métadonnées chargent en arrière-plan
            (async () => {
                await new Promise(r => setTimeout(r, 30_000)); // attendre 30s avant de charger les groupes
                try {
                    const allGroups = await sock.groupFetchAllParticipating();
                    let count = 0;
                    for (const [jid, meta] of Object.entries(allGroups || {})) {
                        state.groupMetaCache.set(jid, meta);
                        count++;
                    }
                    // Log silencieux pour éviter le spam — la première commande sera rapide
                } catch (e) {
                    // Silencieux — pas d'erreur critique si le chargage est retardé
                }
            })();
            try {
                const sessionData = readSessionFiles(state.authPath);
                if (Object.keys(sessionData).length > 0) {
                    const sStr = Buffer.from(JSON.stringify(sessionData)).toString('base64');
                    if (process.env.DEBUG_SESSION_STRING === '1') {
                        console.log(`\n========== SESSION_STRING [${state.id}] ==========\n${sStr}\n==================================================\n`);
                        addLog('info', `[${state.id}] SESSION_STRING loggée (DEBUG_SESSION_STRING=1)`);
                    } else {
                        addLog('info', `[${state.id}] SESSION_STRING prête (masquée) — active DEBUG_SESSION_STRING=1 pour l'afficher`);
                    }
                    state.sessionString = sStr;
                }
            } catch {}
            await backupIfDue(state, num).catch(e => addLog('warn', `[MongoDB] saveSession: ${e.message}`));
            if (state.pingInterval) clearInterval(state.pingInterval);
            let pingInFlight = false;
            state.pingInterval = setInterval(async () => {
                if (!isCurrentSocket(state, sock) || pingInFlight) return;
                pingInFlight = true;
                let timeout;
                try {
                    await Promise.race([
                        sock.sendPresenceUpdate('available'),
                        new Promise((_, reject) => {
                            timeout = setTimeout(() => reject(new Error('délai de réponse dépassé')), 45_000);
                            timeout.unref?.();
                        }),
                    ]);
                    state.lastPing = new Date().toISOString();
                    state.pingFailures = 0;
                } catch (error) {
                    state.pingFailures = (state.pingFailures || 0) + 1;
                    addLog('warn', `[${state.id}] Vérification WhatsApp échouée (${state.pingFailures}/3): ${error.message}`);
                    if (state.pingFailures >= 3) {
                        restartSocket(state, { reason: 'heartbeat WhatsApp sans réponse', delayMs: 2000 });
                    }
                } finally {
                    clearTimeout(timeout);
                    pingInFlight = false;
                }
            }, 30_000);
            // Après trois heartbeats sans réponse, restartSocket renouvelle le flux
            // entrant en conservant les identifiants de session.
        }

        if (connection === 'close') {
            state.connection = 'close';
            state.lastDisconnectAt = Date.now();
            if (state.sock === sock) state.sock = null; // libère startSession() pour la reconnexion
            if (state.pingInterval) { clearInterval(state.pingInterval); state.pingInterval = null; }
            if (state.healthCheckInterval) { clearInterval(state.healthCheckInterval); state.healthCheckInterval = null; }
            const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
            addLog('warn', `[${state.id}] Déconnecté (code: ${code})`);
            try {
                const n = state.connectedNumber;
                const prev = n ? activeSocketByNumber.get(n) : null;
                if (prev?.sock === sock) activeSocketByNumber.delete(n);
            } catch {}
            // REVERT (demande explicite) : badSession (500) et forbidden (403)
            // NE suppriment PLUS rien. L'alignement sur Ely tenté précédemment
            // a provoqué exactement le problème signalé : une session par
            // ailleurs fonctionnelle (messages reçus normalement) s'est fait
            // supprimer après un simple 500, obligeant à un réappairage complet
            // depuis le dashboard. Un code 500/403 peut être transitoire — on
            // retente indéfiniment, identifiants et dossier INTACTS, avec le
            // délai fixe « classique » (voir plus bas). SEUL loggedOut (401)
            // reste un signal définitif et déclenche encore la purge : c'est
            // WhatsApp qui annonce explicitement avoir retiré cet appareil —
            // retenter avec les mêmes identifiants ne peut jamais fonctionner.
            if (code === DisconnectReason.badSession || code === DisconnectReason.forbidden) {
                addLog('warn', `[${state.id}] Déconnexion (code ${code}) — nouvelle tentative, identifiants et session CONSERVÉS`);
                const delay = getNextBackoffMs();
                scheduleReconnect(state.id, delay);
            } else if (code === DisconnectReason.loggedOut) {
                addLog('warn', `[${state.id}] Session loggedOut (401) — appareil retiré par WhatsApp, réappairage nécessaire (session supprimée)`);
                try { await sock.end(); } catch {}
                forgetSession(state.id);
                // On supprime le VRAI dossier (state.authPath) plutôt qu'un chemin
                // reconstruit depuis state.id, par sécurité si les deux diffèrent un jour.
                try { fse.removeSync(state.authPath || path.join(SESSIONS_ROOT, state.id)); } catch {}
                sessions.delete(state.id);
                await deleteSessionMongo(state.id).catch(() => {});
                setTimeout(async () => {
                    await releaseSessionInstanceLock();
                    process.exit(0);
                }, 3000);
            } else if (code === DisconnectReason.connectionReplaced) {
                // Logique Ely : la session a été reprise sur un autre appareil
                // (440). Tenter de se reconnecter crée une tempête qui dutte
                // les deux instances. On arrête proprement le process : sur
                // Render, il redémarre avec un état frais (sessions rechargées
                // depuis le disque), et on ne se bat plus pour la session.
                addLog('warn', `[${state.id}] Session remplacée sur un autre appareil (440) — arrêt du process (redémarrage auto)`);
                setTimeout(async () => {
                    await releaseSessionInstanceLock();
                    process.exit(0);
                }, 1000);
            } else {
                // Logique Ely : déconnexion « classique » (408, 428, ou tout
                // autre code non spécialement géré) → délai fixe, pas de backoff.
                const delay = getNextBackoffMs();
                addLog('info', `[${state.id}] Déconnexion classique (code ${code}) — reconnexion dans ${Math.round(delay/1000)}s...`);
                scheduleReconnect(state.id, delay);
            }
        }
    });

    sock.ev.on('messages.upsert', wrapHandler('messages.upsert', async ({ messages, type }) => {
        if (!isCurrentSocket(state, sock)) return; // ignore les événements d'un ancien socket
        // Preuve que le flux ENTRANT fonctionne (quel que soit le type d'événement).
        touchSession(state);
        // Comme Ely (Images/index.js) : on traite 'notify' ET 'append'.
        // 'append' correspond aux messages reçus pendant une coupure : les
        // rejeter faisait perdre de vrais messages après un redéploiement.
        if (type !== 'notify' && type !== 'append') return;
        const nowSec = Date.now() / 1000;

        for (const msg of messages) {
            // Écho d'un message envoyé par le bot : on l'ignore totalement
            // (sinon il apparaît en fromMe=true et peut se répondre à lui-même).
            if (msg.key?.fromMe && sentMessageIds.has(msg.key.id)) continue;
            if (!msg.message) {
                // Un message illisible isolé est laissé au mécanisme de retry
                // de Baileys. Une série d'échecs déclenche plus bas un redémarrage
                // du socket, sans supprimer ni modifier les identifiants.
                if (msg.messageStubType === WAMessageStubType.CIPHERTEXT) {
                    state.cipherCount = (state.cipherCount || 0) + 1;
                    const shouldRepair = trackCiphertextFailure(state);
                    // FIX (diagnostic) : avant, ce cas ne laissait AUCUNE trace
                    // dans les logs — un message illisible disparaissait
                    // silencieusement, avant même d'atteindre la ligne « MSG
                    // REÇU ». On logge désormais explicitement, pour que
                    // l'absence totale de ligne « MSG REÇU » cesse d'être
                    // ambiguë (rien n'est arrivé VS c'est arrivé mais illisible).
                    addLog('warn', `[${state.id}] MSG ILLISIBLE (CIPHERTEXT, déchiffrement échoué) chat=${msg.key?.remoteJid} — cipherCount=${state.cipherCount}`);
                    if (shouldRepair) {
                        addLog('error', `[${state.id}] Trois messages chiffrés illisibles consécutifs — redémarrage du socket pour resynchroniser la réception`);
                        restartSocket(state, { reason: 'ciphertext illisibles répétés', delayMs: 2000 });
                        return;
                    }
                }
                continue;
            }
            resetCiphertextFailures(state);
            // FIX : avant, cette limite d'âge ne s'appliquait qu'au type
            // 'notify'. En 'append' (rejeu après coupure/reconnexion), TOUT
            // était traité sans limite — y compris des commandes VIEILLES DE
            // PLUSIEURS HEURES OU JOURS, déjà traitées une première fois en
            // direct. Comme processedMsgIds expire au bout de 10 min
            // (MSG_TTL), un rejeu arrivant plus tard n'était plus reconnu
            // comme « déjà vu » et la commande était réexécutée — exactement
            // le symptôme « le bot répond à d'anciennes commandes plusieurs
            // fois après avoir déjà répondu ». La limite s'applique
            // maintenant aux DEUX types, avec une marge un peu plus large en
            // 'append' pour quand même récupérer les messages manqués durant
            // une brève coupure, sans rejouer un historique entier.
            const maxAgeSec = type === 'append' ? 180 : 60;
            if (msg.messageTimestamp
                && (nowSec - Number(msg.messageTimestamp)) > maxAgeSec) {
                // FIX (diagnostic) : idem, ce filtre d'âge ne laissait non plus
                // aucune trace avant — un message légitime mais trop vieux
                // disparaissait sans explication.
                if (!msg.key?.fromMe) {
                    addLog('warn', `[${state.id}] MSG IGNORÉ (trop vieux, ${Math.round(nowSec - Number(msg.messageTimestamp))}s > ${maxAgeSec}s, type=${type}) chat=${msg.key?.remoteJid}`);
                }
                continue;
            }
            if (msg.key.remoteJid === 'status@broadcast') continue;
            // Cache de TOUS les messages (envoyés ET reçus) : WhatsApp (ou un
            // appareil lié) peut redemander n'importe quel message déjà vu pour
            // re-synchroniser une CITATION — y compris une citation du message
            // d'un AUTRE utilisateur (ex. le bot répond en citant la commande
            // !sticker de quelqu'un). Avant, seuls les messages ENVOYÉS par le
            // bot (fromMe) étaient mémorisés : citer le message d'un membre
            // laissait getMessage() renvoyer undefined pour lui, d'où le
            // fameux « En attente de ce message... » côté destinataire.
            // (rememberMessage() ne sert qu'à getMessage() ; l'anti-écho est
            // géré séparément par sentMessageIds, donc ceci ne réintroduit pas
            // de risque d'écho.)
            rememberMessage(msg);
            state.lastActivity = Date.now();
            state.lastDeliveryAt = Date.now();
            // FIX : avant, ce log n'apparaissait qu'en type 'notify' (message
            // en direct). Un message livré en 'append' (rattrapage après une
            // micro-coupure — fréquent si la connexion flanche) était traité
            // normalement plus bas mais JAMAIS loggé ici : impossible de
            // distinguer « rien n'est arrivé » de « c'est arrivé en rattrapage,
            // juste pas affiché ». Le log sort désormais pour les deux types,
            // avec le type affiché, pour pouvoir diagnostiquer une connexion
            // qui flanche (beaucoup d'« append » = beaucoup de micro-coupures).
            if (!msg.key.fromMe) {
                const who = msg.key.participant || msg.key.remoteJid;
                addLog('info', `[${state.id}] MSG REÇU (${type}) de=${who} chat=${msg.key.remoteJid} texte=${(msg.message?.conversation || msg.message?.extendedTextMessage?.text || '').slice(0,30)}`);
            }
            const msgId = msg.key.id;
            if (!msgId || processedMsgIds.has(msgId)) continue;
            processedMsgIds.set(msgId, Date.now());
            state.messagesCount++;
            try {
                const rawJid  = msg.key.remoteJid;
                const fromMe  = msg.key.fromMe;
                const isGroup = rawJid.endsWith('@g.us');
                const isLid   = rawJid.endsWith('@lid');
                const rawConnected = state.connectedNumber || sock.user?.id?.split(':')[0] || '';
                const connectedNum = rawConnected.includes(':') ? rawConnected.split(':')[0].replace(/\D/g, '') : rawConnected.replace(/\D/g, '');
                const OWNER = connectedNum;
                if (!OWNER) continue; // session pas encore connectée (QR/pairing en attente)
                const OWNER_PERSONAL = (process.env.OWNER_NUMBER || '').replace(/\D/g, '').replace(/^0+/, '');
                const from  = isGroup ? rawJid : rawJid;
                const participantRaw = msg.key.participant || '';
                const participantAlt = msg.key.participantAlt || '';
                let senderJid, senderNumber;
                const cleanPhone = jid => (jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
                const identityJids = isGroup
                    ? [participantRaw, participantAlt]
                    : [rawJid, msg.key.remoteJidAlt || ''];
                const identityLid = identityJids.find(jid => jid.endsWith('@lid'));
                const identityPn = identityJids.find(jid => jid.endsWith('@s.whatsapp.net'));
                if (identityLid && identityPn) {
                    const previousOwnerLid = state.ownerLid;
                    cacheLidMapping(state, identityPn, identityLid, [OWNER, OWNER_PERSONAL]);
                    if (state.ownerLid && state.ownerLid !== previousOwnerLid) {
                        addLog('info', `[${state.id}] ownerLid appris depuis le message owner: ${state.ownerLid}`);
                    }
                }
                const bodyEarly = extractMessageBody(msg).trimStart();
                const pfxEarly  = detectCmdPrefix(bodyEarly);
                const isCmdEarly = !!pfxEarly;
                if (fromMe) {
                    senderNumber = OWNER;
                    senderJid    = isGroup ? (participantRaw || OWNER + '@s.whatsapp.net') : OWNER + '@s.whatsapp.net';
                    if (isGroup && participantRaw.endsWith('@lid')) {
                        const lidNum = participantRaw.split('@')[0].split(':')[0];
                        state.ownerLid = lidNum;
                        if (!state.lidCache) state.lidCache = {};
                        state.lidCache[lidNum] = OWNER;
                        state.lidCache[OWNER] = lidNum;
                    }
                } else if (isGroup) {
                    senderJid = participantRaw || '';
                    const isParticipantLid = senderJid.endsWith('@lid');
                    if (isParticipantLid) {
                        const lidNum = senderJid.split('@')[0].split(':')[0];
                        if (state.lidCache?.[lidNum]) {
                            senderNumber = state.lidCache[lidNum];
                            senderJid    = senderNumber + '@s.whatsapp.net';
                        } else if (msg.key.participantAlt && !msg.key.participantAlt.endsWith('@lid')) {
                            senderNumber = msg.key.participantAlt.split(':')[0].split('@')[0].replace(/\D/g, '');
                            senderJid    = senderNumber + '@s.whatsapp.net';
                            if (!state.lidCache) state.lidCache = {};
                            state.lidCache[lidNum] = senderNumber;
                        } else if (
                            !isCmdEarly
                            && state.lidFailCache?.[lidNum]
                            && Date.now() - state.lidFailCache[lidNum] < 5 * 60_000
                        ) {
                            senderNumber = lidNum;
                        } else {
                            try {
                                // Délai plafonné : une résolution LID lente ne doit
                                // pas retarder la réponse à la commande.
                                const pn = await Promise.race([
                                    sock.signalRepository.lidMapping.getPNForLID(participantRaw || senderJid),
                                    new Promise(resolve => setTimeout(() => resolve(null), 1500)),
                                ]);
                                if (pn) {
                                    senderNumber = pn.split(':')[0].split('@')[0].replace(/\D/g, '');
                                    senderJid    = senderNumber + '@s.whatsapp.net';
                                    if (!state.lidCache) state.lidCache = {};
                                    state.lidCache[lidNum] = senderNumber;
                                } else {
                                    senderNumber = lidNum;
                                    if (!state.lidFailCache) state.lidFailCache = {};
                                    state.lidFailCache[lidNum] = Date.now();
                                }
                            } catch {
                                senderNumber = lidNum;
                                if (!state.lidFailCache) state.lidFailCache = {};
                                state.lidFailCache[lidNum] = Date.now();
                            }
                        }
                    } else {
                        senderNumber = cleanPhone(senderJid);
                    }
                } else {
                    // DM: rawJid peut être un LID (34347558133923@lid) ou un numéro
                    const rawIsLid = rawJid.endsWith('@lid');
                    senderNumber = cleanPhone(rawJid);
                    senderJid    = senderNumber + '@s.whatsapp.net';
                    // Pour la détection owner, on garde le LID original si c'en est un
                    if (rawIsLid) {
                        senderNumber = state.lidCache?.[senderNumber]
                            || (msg.key.remoteJidAlt && !msg.key.remoteJidAlt.endsWith('@lid')
                                ? cleanPhone(msg.key.remoteJidAlt)
                                : senderNumber);
                        senderJid = rawJid;
                    }
                }
                if (isGroup && isCmdEarly && !state.ownerLid) {
                    // Non bloquant : la résolution réseau du LID ne doit pas
                    // retarder la réponse. Elle profitera aux messages suivants.
                    resolveOwnerLidIfNeeded(sock, state, OWNER).catch(() => {});
                }
                let OWNER_LID = state.ownerLid || null;
                const ownerCheckJid = participantRaw || senderJid;
                let isOwner = resolveIsOwner({
                    fromMe,
                    senderNumber,
                    senderJid: ownerCheckJid,
                    OWNER,
                    OWNER_LID,
                    OWNER_PERSONAL,
                    lidCache: state.lidCache || {},
                });
                if (isOwner) {
                    senderNumber = OWNER;
                    senderJid    = OWNER + '@s.whatsapp.net';
                }
                const unwrapped = unwrapMessage(msg.message);
                const ct = getContentType(unwrapped);
                let body = (bodyEarly || extractMessageBody(msg)).trim();
                const voMsgContent = msg.message?.ephemeralMessage?.message || msg.message;
                const voCt = voMsgContent === msg.message ? ct : getContentType(voMsgContent);
                const isVOraw = /^viewOnceMessage/.test(voCt)
                    || voMsgContent?.imageMessage?.viewOnce === true
                    || voMsgContent?.videoMessage?.viewOnce === true
                    || voMsgContent?.audioMessage?.viewOnce === true;
                if (isVOraw && isViewOnceMessage(msg)) {
                    autoSaveViewOnce(sock, msg, OWNER, {
                        senderNumber, senderJid, isGroup, from, rawJid,
                    }).catch(e => addLog('error', `[${state.id}] AutoVO: ${e.message}`));
                }
                // ── Cache général de messages (pas seulement les vues uniques) ──
                // Sert au déclencheur par réaction : au lieu de pré-filtrer à
                // l'arrivée (risque de rater un format non prévu, comme observé),
                // on cache TOUT message et on applique extractViewOnceInner()
                // directement au moment de la réaction — exactement la même
                // logique que !vo avec le message cité. Taille plafonnée pour
                // éviter une fuite mémoire (les plus anciens sont évincés).
                if (msg.key?.id) {
                    if (!state.msgCache) state.msgCache = new Map();
                    state.msgCache.set(msg.key.id, {
                        msg, senderNumber, senderJid, isGroup, from, rawJid, ts: Date.now(),
                    });
                    // Pseudo WhatsApp de l'expéditeur (utilisé par l'anti-delete)
                    if (msg.pushName) {
                        if (!state.pushNames) state.pushNames = new Map();
                        state.pushNames.set(msg.key.participant || msg.key.remoteJid, msg.pushName);
                    }
                    if (state.msgCache.size > 2000) {
                        const oldestKey = state.msgCache.keys().next().value;
                        state.msgCache.delete(oldestKey);
                    }
                }
                if (!isGroup && !fromMe && body && global.captchaPending?.size) {
                    let handledCaptcha = false;
                    for (const [key, data] of global.captchaPending) {
                        const [gJid, pJid] = key.split('__');
                        if (pJid !== rawJid && pJid.split('@')[0] !== senderNumber) continue;
                        handledCaptcha = true;
                        if (body.trim() === String(data.answer)) {
                            clearTimeout(data.timer);
                            global.captchaPending.delete(key);
                            await sock.sendMessage(rawJid, { text: '✅ Vérification réussie ! Tu as maintenant accès au groupe.' });
                        } else {
                            await sock.sendMessage(rawJid, { text: '❌ Mauvaise réponse, réessaie.' });
                        }
                        break;
                    }
                    if (handledCaptcha) continue;
                }
                const pfxCmd = pfxEarly || detectCmdPrefix(body);
                const isCmd = !!pfxCmd && body.startsWith(pfxCmd);
                // Comme Ely : on répond TOUJOURS dans le chat d'origine.
                // Rediriger un DM vers un autre JID (PN vs @lid, self-chat)
                // provoquait les messages « En attente de ce message… ».
                const replyTo = from;
                if (!fromMe && !isCmd && /^[A-D]$/i.test(body.trim())) {
                    const answerContext = { sock, from, sender: senderJid, senderNumber, answer: body };
                    const handled = global.quizGames?.has(from)
                        ? await handleQuizAnswer(answerContext)
                        : global.triviaGames?.has(from)
                            ? await handleTriviaAnswer(answerContext)
                            : false;
                    if (handled) continue;
                }
                // ── Déclencheur SANS préfixe : "vo" / "jolie" (propriétaire
                // uniquement) ── Répondre juste "vo" ou "jolie" (sans le
                // préfixe de commande) à un message à vue unique l'extrait et
                // l'envoie TOUJOURS dans le DM personnel du propriétaire —
                // même logique et même destination que le déclencheur par
                // réaction (notifyOwnerViewOnce), juste activé par texte cité
                // au lieu d'une réaction emoji. Fonctionne en DM comme en groupe.
                if (isOwner && !isCmd && ['vo', 'jolie'].includes(body.trim().toLowerCase())) {
                    const quotedVO = (unwrapped?.[ct]?.contextInfo || {}).quotedMessage;
                    if (quotedVO) {
                        // FIX (centralisation demandée) : appel direct à la
                        // fonction unique de media.js — plus de copie de cette
                        // logique ici (évite les conflits de priorité entre
                        // les différents déclencheurs de vue unique).
                        runViewOnceExtraction({
                            sock, msg, quotedMessage: quotedVO, stanzaId: voContextInfo.stanzaId,
                            sendTo: `${OWNER}@s.whatsapp.net`,
                            senderNumber, isGroup, from, senderJid, owner: OWNER,
                        }).then(r => {
                            if (r.ok) addLog('info', `[${state.id}] VO récupérée via déclencheur texte « ${body.trim()} » (sans préfixe)`);
                        }).catch(e => addLog('error', `[${state.id}] VO texte (${body.trim()}): ${e.message}`));
                        continue;
                    }
                }
                // ── Mode conversation libre (!chatbot) ─────────────────
                // Une fois activé par !chatbot, les messages SANS préfixe de
                // cet utilisateur partent directement à l'IA (le commentaire
                // d'ai2.js citait cette branche, mais elle n'avait jamais été
                // branchée : seuls « !chatbot <texte> » fonctionnaient).
                if (!isGroup && !isCmd && body.trim()
                    && global.activeChatbotSessions?.has(senderJid)
                    && canUseBot(isOwner, false, senderNumber, OWNER, getBotMode())) {
                    const freeChatNum = String(rawJid || '').split('@')[0].split(':')[0];
                    const isSelfChatFree = !isGroup && (
                        rawJid === `${OWNER}@s.whatsapp.net`
                        || freeChatNum === OWNER
                        || (state.ownerLid && freeChatNum === String(state.ownerLid))
                    );
                    // On ignore les messages envoyés par le compte du bot vers
                    // d'autres contacts ; seul son propre chat est autorisé.
                    if (!fromMe || isSelfChatFree) {
                        // Non bloquant : les autres messages du lot ne doivent pas
                        // attendre la fin de l'appel IA.
                        runChatbotTurn({ sock, from: replyTo, sender: senderJid, text: body, quoted: msg })
                            .catch(e => addLog('error', `[${state.id}] Chatbot: ${e.message}`));
                        continue;
                    }
                }
                if (fromMe && !isCmd) continue;
                if (isGroup) trackGroupMsg(from, senderJid);
                if (isCmd) {
                    const cmd = body.slice(pfxCmd.length).trim().split(/\s+/)[0]?.toLowerCase()||'';
                    state.commandsCount++;
                    state.recentCommands.push({ cmd, user: senderNumber, time: new Date().toISOString() });
                    if (state.recentCommands.length > 50) state.recentCommands.shift();
                    addLog('info', `[${state.id}] CMD !${cmd} par ${senderNumber}`);
                }
                const currentBotMode = getBotMode();
                // Debug: log owner detection for troubleshooting
                if (isCmd) {
                    addLog('debug', `[${state.id}] isOwner=${isOwner} senderNumber=${senderNumber} senderJid=${senderJid} OWNER=${OWNER} OWNER_LID=${OWNER_LID} botMode=${currentBotMode}`);
                }
                if (isGroup && global.mutedMembers?.has(`${from}__${senderJid}`) && !isOwner) {
                    try { await sock.sendMessage(from, { delete: msg.key }); } catch {}
                    continue;
                }
                if (isGroup && !isOwner && !fromMe) {
                    try {
                        const exempt = isVip(senderNumber) || isWhitelisted(from, senderNumber);
                        if (!exempt) {
                            if (isBanned(from, senderNumber)) {
                                try { await sock.sendMessage(from, { delete: msg.key }); } catch {}
                                try { await sock.groupParticipantsUpdate(from, [senderJid], 'remove'); } catch {}
                                continue;
                            }
                            const automodOn = global.automodGroups.has(from);
                            let violation = null;
                            if ((isAntilinkEnabled(from) || automodOn) && /https?:\/\/|chat\.whatsapp\.com|wa\.me\//i.test(body)) {
                                violation = 'lien non autorisé';
                            }
                            if (!violation) {
                                const badWords = getBadWordFilters(from) || [];
                                if ((badWords.length > 0 || automodOn) && body) {
                                    const lower = body.toLowerCase();
                                    const hit = badWords.find(w => w && lower.includes(String(w).toLowerCase()));
                                    if (hit) violation = `mot interdit ("${hit}")`;
                                }
                            }
                            if (violation) {
                                try { await sock.sendMessage(from, { delete: msg.key }); } catch {}
                                const count = addWarn(from, senderNumber);
                                const MAX_WARNS = parseInt(process.env.MAX_WARNS || '3');
                                if (count >= MAX_WARNS) {
                                    await sock.sendMessage(from, {
                                        text: `🚫 @${senderNumber} a été expulsé automatiquement (${violation}, ${count}/${MAX_WARNS} avertissements).`,
                                        mentions: [senderJid],
                                    });
                                    try { await sock.groupParticipantsUpdate(from, [senderJid], 'remove'); resetWarns(from, senderNumber); } catch {}
                                } else {
                                    await sock.sendMessage(from, {
                                        text: `⚠️ @${senderNumber} — message supprimé (${violation}). Avertissement ${count}/${MAX_WARNS}.`,
                                        mentions: [senderJid],
                                    });
                                }
                                continue;
                            }
                            const mediaTypeMap = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'voice', pttMessage: 'voice' };
                            const mediaType = mediaTypeMap[ct];
                            if (mediaType && isMediaFiltered(from, mediaType)) {
                                try { await sock.sendMessage(from, { delete: msg.key }); } catch {}
                                await sock.sendMessage(from, { text: `🚫 Envoi de ${mediaType} bloqué dans ce groupe.` });
                                continue;
                            }
                            const slow = getSlowmode(from);
                            if (slow && slow > 0) {
                                const key = `${from}__${senderNumber}`;
                                const last = global.slowmodeLastMsg.get(key) || 0;
                                const now = Date.now();
                                if (now - last < slow * 1000) {
                                    try { await sock.sendMessage(from, { delete: msg.key }); } catch {}
                                    continue;
                                }
                                global.slowmodeLastMsg.set(key, now);
                            }
                            const floodCfg = global.floodGroups.get(from);
                            if (floodCfg) {
                                const fKey = `${from}__${senderNumber}`;
                                const now = Date.now();
                                const windowMs = floodCfg.window * 1000;
                                let timestamps = (global.floodTracker.get(fKey) || []).filter(t => now - t < windowMs);
                                timestamps.push(now);
                                global.floodTracker.set(fKey, timestamps);
                                if (timestamps.length > floodCfg.max) {
                                    try { await sock.sendMessage(from, { delete: msg.key }); } catch {}
                                    const count = addWarn(from, senderNumber);
                                    await sock.sendMessage(from, { text: `🌊 @${senderNumber} flood détecté, message supprimé. Avertissement ${count}.`, mentions: [senderJid] });
                                    global.floodTracker.set(fKey, []);
                                    continue;
                                }
                            }
                        }
                    } catch (modErr) {
                        addLog('error', `[${state.id}] Modération: ${modErr.message}`);
                    }
                }
                // ── Chatbot : UNIQUEMENT via la commande !chatbot ───────
                // FIX (demande explicite) : avant, le chatbot se déclenchait
                // aussi tout seul sur une @mention, sur le nom du bot en début
                // de message, ou sur la citation d'une ancienne réponse IA.
                // Ces trois déclencheurs automatiques sont retirés. Le SEUL
                // moyen d'activer la conversation libre est maintenant la
                // commande !chatbot (qui active ensuite global.activeChatbotSessions
                // pour cette conversation/cet utilisateur) — en DM comme en groupe.
                if (!isCmd && !fromMe && body.trim()) {
                    const estSessionLibre = !!global.activeChatbotSessions?.has(chatbotKey(from, senderJid));
                    if (estSessionLibre
                        && canUseBot(isOwner, isGroup, senderNumber, OWNER, currentBotMode)) {
                        runChatbotTurn({
                            sock, from: replyTo, sender: senderJid,
                            text: body, quoted: msg,
                        }).catch(e => addLog('error', `[${state.id}] IA auto: ${e.message}`));
                        continue;
                    }
                }
                if (!isCmd) continue;
                const mayUseBot = canUseBot(isOwner, isGroup, senderNumber, OWNER, currentBotMode);
                if (!mayUseBot) continue;
                // Non bloquant, comme Ely : un traitement lent ne doit pas
                // retarder les messages suivants.
                handleCommand(sock, msg, {}, {
                    body, from: replyTo, isGroup, isOwner, senderNumber, sender: senderJid,
                    noTagGroups: global.noTagGroups,
                    botMode: currentBotMode,
                    prefix: pfxCmd || PREFIX,
                    owner: OWNER,
                    ownerLid: state.ownerLid || null,
                    ownerPersonal: OWNER_PERSONAL,
                    lidCache: state.lidCache || {},
                    onCommand: (cmd, user) => {
                        if (typeof global.__trackDashboardCommand === 'function')
                            global.__trackDashboardCommand(cmd, user);
                    },
                }).catch(e => addLog('error', `[${state.id}] Commande: ${e.message}`));
            } catch(err) { addLog('error', `[${state.id}] ${err.message}`); }
        }
    }));
}

async function restoreFromEnvSessionString() {
    const vars = Object.entries(process.env)
        .filter(([k]) => k === 'SESSION_STRING' || /^SESSION_STRING_\d+$/.test(k))
        .sort(([a], [b]) => a.localeCompare(b));
    if (vars.length === 0) return;
    addLog('info', `[ENV] ${vars.length} SESSION_STRING trouvée(s) — restauration...`);
    for (const [envKey, b64] of vars) {
        try {
            const sessionData = JSON.parse(Buffer.from(b64.trim(), 'base64').toString('utf-8'));
            let sessionId = 'env_session';
            try {
                const creds = JSON.parse(sessionData['creds.json'] || '{}');
                const num = creds?.me?.id?.split(':')[0] || creds?.me?.id;
                if (num) sessionId = num;
            } catch {}
            if (vars.length > 1) {
                const suffix = envKey.replace('SESSION_STRING', '').replace('_', '');
                if (suffix && sessionId === 'env_session') sessionId = `env_session_${suffix}`;
            }
            const authPath = path.join(SESSIONS_ROOT, sessionId);
            if (fs.existsSync(path.join(authPath, 'creds.json'))) {
                addLog('info', `[ENV] Session [${sessionId}] déjà sur disque — skip`);
                continue;
            }
            fse.ensureDirSync(authPath);
            for (const [filename, content] of Object.entries(sessionData)) {
                fs.writeFileSync(path.join(authPath, filename), content, 'utf-8');
            }
            addLog('success', `[ENV] Session [${sessionId}] restaurée depuis ${envKey}`);
            saveSessionMongo(sessionId, sessionId, authPath).catch(e =>
                addLog('warn', `[ENV] Persistance MongoDB [${sessionId}]: ${e.message}`)
            );
        } catch (e) {
            addLog('warn', `[ENV] Erreur restauration ${envKey}: ${e.message}`);
        }
    }
}

async function loadExistingSessions() {
    if (sessionStartupInProgress || shuttingDown) return;
    sessionStartupInProgress = true;
    try {
        const mongoOk = await connectMongo();
        if (mongoOk) {
            if (!await acquireSessionInstanceLock(getMongoDb())) return;
            addLog('info', '[MongoDB] Sauvegarde disponible — restauration des sessions absentes du disque...');
            await restoreAllSessions(SESSIONS_ROOT).catch(e =>
                addLog('warn', `[Atlas] restoreAllSessions: ${e.message}`)
            );
        } else if (process.env.NODE_ENV === 'production') {
            global.instanceLockHeld = false;
            scheduleSessionStartupRetry('[Lock] MongoDB indisponible en production — sessions WhatsApp en attente', 60_000);
            return;
        } else {
            await acquireSessionInstanceLock(null);
            addLog('warn', '[MongoDB] Indisponible — démarrage avec les sessions locales uniquement');
            await restoreFromEnvSessionString();
        }

        let sessionsToStart = [];
        if (fs.existsSync(SESSIONS_ROOT)) {
            sessionsToStart = fs.readdirSync(SESSIONS_ROOT).filter(d => {
                try {
                    return fs.statSync(path.join(SESSIONS_ROOT, d)).isDirectory()
                        && fs.existsSync(path.join(SESSIONS_ROOT, d, 'creds.json'));
                } catch { return false; }
            });
        }

        if (sessionsToStart.length === 0) {
            addLog('info', 'Aucune session locale — créez-en une depuis le dashboard');
            return;
        }

        const byNumber = new Map();
        for (const id of sessionsToStart.sort()) {
            let num = id;
            try {
                const creds = JSON.parse(fs.readFileSync(path.join(SESSIONS_ROOT, id, 'creds.json'), 'utf-8'));
                const me = creds?.me?.id || creds?.me?.user || '';
                if (me) num = String(me).split('@')[0].split(':')[0];
            } catch {}
            const prev = byNumber.get(num);
            if (!prev) {
                byNumber.set(num, id);
                continue;
            }
            try {
                const newer = fs.statSync(path.join(SESSIONS_ROOT, id)).mtimeMs
                    > fs.statSync(path.join(SESSIONS_ROOT, prev)).mtimeMs;
                if (newer) byNumber.set(num, id);
            } catch {}
        }

        const list = [...new Set(byNumber.values())];
        addLog('info', `${list.length} session(s) locale(s) lancée(s): ${list.join(', ')}`);
        for (const [i, id] of list.entries()) {
            setTimeout(() => {
                startSession(id).catch(e => addLog('error', `[${id}] Démarrage: ${e.message}`));
            }, i * 1500);
        }
    } catch (error) {
        addLog('error', `[Boot] Erreur chargement session: ${error.message}`);
        scheduleSessionStartupRetry('[Lock] Échec du démarrage WhatsApp — nouvelle tentative programmée', 30_000);
    } finally {
        sessionStartupInProgress = false;
    }
}

function readBody(req) {
    return new Promise(r => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{r(JSON.parse(b));}catch{r({});} }); });
}

function getStatsData() {
    try { return JSON.parse(fs.readFileSync(path.join(DATA_ROOT,'stats','stats.json'),'utf8')); } catch { return {}; }
}

import { randomBytes, timingSafeEqual, createHash } from 'crypto';
import admin from './commands/admin.js';
const DASH_PASSWORD  = process.env.DASHBOARD_PASSWORD || 'changeme';
const ALLOWED_ORIGIN = process.env.DASHBOARD_ORIGIN  || null;
const MAX_BODY_BYTES = 512 * 1024;
const RATE_WINDOW    = 60 * 1000;
const RATE_MAX       = 80;
const LOGIN_WINDOW   = 15 * 60 * 1000;
const LOGIN_MAX      = 5;
const LOCKOUT_TIME   = 30 * 60 * 1000;
const SESSION_TTL    = 8 * 3600 * 1000;
const DASH_SESSIONS_FILE = path.join(DATA_ROOT, '.dash_sessions.json');
const IS_HTTPS = process.env.DASHBOARD_HTTPS === 'true';
const PASS_HASH = createHash('sha256').update(DASH_PASSWORD).digest();
const dashSessions = new Map();
function loadDashSessions() {
    try {
        const raw = JSON.parse(fs.readFileSync(DASH_SESSIONS_FILE,'utf8'));
        const now = Date.now();
        Object.entries(raw).forEach(([t,s]) => { if (s.expires>now) dashSessions.set(t,s); });
    } catch {}
}

function saveDashSessions() {
    const obj = {};
    dashSessions.forEach((v,k) => { obj[k]=v; });
    try { fs.writeFileSync(DASH_SESSIONS_FILE, JSON.stringify(obj)); } catch {}
}

loadDashSessions();
const rateLimiter  = new Map();
const loginTracker = new Map();
setInterval(() => {
    const now = Date.now();
    rateLimiter.forEach((v,k)  => { if (now>v.reset)      rateLimiter.delete(k); });
    loginTracker.forEach((v,k) => { if (v.lockedUntil && now>v.lockedUntil) loginTracker.delete(k); });
    dashSessions.forEach((v,k) => { if (now>v.expires)    dashSessions.delete(k); });
}, 5 * 60 * 1000);
function genToken() { return randomBytes(32).toString('hex'); }
function checkPassword(input) {
    try {
        const h = createHash('sha256').update(input).digest();
        return timingSafeEqual(PASS_HASH, h);
    } catch { return false; }
}

function isRateLimited(ip) {
    const now = Date.now();
    const e = rateLimiter.get(ip);
    if (!e || now>e.reset) { rateLimiter.set(ip,{count:1,reset:now+RATE_WINDOW}); return false; }
    return ++e.count > RATE_MAX;
}

function checkLoginAttempt(ip) {
    const now = Date.now();
    const e = loginTracker.get(ip) || { attempts:0, lockedUntil:0, windowStart:0 };
    if (e.lockedUntil > now) return { blocked:true, lockoutMins:Math.ceil((e.lockedUntil-now)/60000) };
    if (now - e.windowStart > LOGIN_WINDOW) { e.attempts=0; e.windowStart=now; }
    e.attempts++;
    if (e.attempts >= LOGIN_MAX) {
        e.lockedUntil = now + LOCKOUT_TIME;
        loginTracker.set(ip, e);
        addLog('warn', `[Auth] IP ${ip} bloquée 30 min (${LOGIN_MAX} tentatives)`);
        return { blocked:true, lockoutMins:30 };
    }

    loginTracker.set(ip, e);
    return { blocked:false, remaining: LOGIN_MAX - e.attempts };
}

function recordLoginSuccess(ip) { loginTracker.delete(ip); }
function isAuthenticated(req) {
    const token = (req.headers['cookie']||'').match(/dash_token=([^;]+)/)?.[1];
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return false;
    const s = dashSessions.get(token);
    if (!s || Date.now()>s.expires) { dashSessions.delete(token); return false; }
    return true;
}

function sanitizeId(raw) {
    const id = decodeURIComponent(raw||'');
    if (!/^[\w\-+]{1,50}$/.test(id)) return null;
    const resolved = path.resolve(SESSIONS_ROOT, id);
    if (!resolved.startsWith(path.resolve(SESSIONS_ROOT)+path.sep) &&
        resolved !== path.resolve(SESSIONS_ROOT)) return null;
    return id;
}

function readBodySafe(req) {
    return new Promise((resolve, reject) => {
        let b='', size=0;
        req.on('data', c => { size+=c.length; if(size>MAX_BODY_BYTES){req.destroy();reject(new Error('Payload trop grand'));return;} b+=c; });
        req.on('end', ()=>{ try{resolve(JSON.parse(b));}catch{resolve({});} });
        req.on('error', reject);
    });
}

function maskSensitive(msg) {
    return msg
        .replace(/(SESSION_STRING)[^\s,}]*/gi, '$1=[MASQUÉ]')
        .replace(/([A-Za-z0-9+/]{80,}={0,2})/g, m => m.slice(0,10)+'...[MASQUÉ]');
}

const SECURITY_HEADERS = {
    'X-Content-Type-Options':  'nosniff',
    'X-Frame-Options':         'DENY',
    'X-XSS-Protection':        '1; mode=block',
    'Referrer-Policy':         'strict-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://fonts.googleapis.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://fonts.gstatic.com; img-src 'self' data: https://api.qrserver.com; font-src https://fonts.gstatic.com; connect-src 'self'",
    ...(IS_HTTPS ? { 'Strict-Transport-Security': 'max-age=63072000; includeSubDomains' } : {}),
};

const SEC_HEADERS = SECURITY_HEADERS;
function getSessionToken(req) {
    return (req.headers['cookie']||'').match(/dash_token=([^;]+)/)?.[1] || null;
}

function recordFailedLogin(ip) {
    const now = Date.now();
    const e = loginTracker.get(ip) || { attempts:0, lockedUntil:0, windowStart:now };
    if (e.lockedUntil > now) return; // déjà bloqué
    if (now - e.windowStart > LOGIN_WINDOW) { e.attempts=0; e.windowStart=now; }
    e.attempts++;
    if (e.attempts >= LOGIN_MAX) {
        e.lockedUntil = now + LOCKOUT_TIME;
        addLog('warn', `[Auth] IP ${ip} bloquée 30 min (${LOGIN_MAX} tentatives)`);
    }

    loginTracker.set(ip, e);
}

function clearLoginAttempts(ip) {
    loginTracker.delete(ip);
}

const _addLogOrig = addLog;
global.addLog = function(level, msg) { _addLogOrig(level, maskSensitive(msg)); };
http.createServer(async (req, res) => {
    const ip       = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
    const url      = new URL(req.url, `http://localhost:${PORT}`);
    const pathname = url.pathname;
    const method   = req.method;
    if (isRateLimited(ip)) {
        res.writeHead(429, { 'Content-Type':'application/json', 'Retry-After':'60' });
        return res.end(JSON.stringify({ error:'Trop de requêtes. Réessaie dans 1 minute.' }));
    }

    try {
    const origin = req.headers['origin'] || '';
    const corsOk = !ALLOWED_ORIGIN || origin === ALLOWED_ORIGIN || origin === `http://localhost:${PORT}`;
    const corsHeaders = {
        'Access-Control-Allow-Origin':  corsOk ? (origin || '*') : 'null',
        'Access-Control-Allow-Methods': 'GET,POST,DELETE',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Credentials': 'true',
    };

    if (method === 'OPTIONS') { res.writeHead(204, corsHeaders); return res.end(); }
    function sendJson(r, data, status=200) {
        r.writeHead(status, { ...SECURITY_HEADERS, ...corsHeaders, 'Content-Type':'application/json' });
        r.end(JSON.stringify(data));
    }

    function sendHtml(r, html, status=200) {
        r.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type':'text/html; charset=utf-8' });
        r.end(html);
    }

    if ((pathname==='/'||pathname==='/dashboard') && method==='GET') {
        if (!isAuthenticated(req)) { res.writeHead(302,{Location:'/login'}); return res.end(); }
        const hp = path.join(DASH_DIR,'index.html');
        if (fs.existsSync(hp)) { res.writeHead(200,{'Content-Type':'text/html; charset=utf-8',...SEC_HEADERS}); return res.end(fs.readFileSync(hp)); }
        res.writeHead(302,{Location:'/login'}); return res.end();
    }

    if (pathname==='/login' && method==='GET') {
        const errCode = url.searchParams.get('error');
        const lockMin = url.searchParams.get('min') || '30';
        const errMsg  = errCode === 'locked'
            ? `Trop de tentatives. IP bloquée ${lockMin} minutes.`
            : errCode ? 'Mot de passe incorrect.' : '';
        const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connexion — Bot Dashboard</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,sans-serif;background:#080b10;color:#c9d1d9;display:flex;align-items:center;justify-content:center;min-height:100vh}
.box{background:#0d1117;border:1px solid #21262d;border-radius:14px;padding:36px;width:340px;display:flex;flex-direction:column;gap:16px}
.logo{font-size:1.1rem;font-weight:700;color:#f0f6fc;display:flex;align-items:center;gap:8px}
.dot{width:9px;height:9px;border-radius:50%;background:#25d366;box-shadow:0 0 8px #25d366}
p{font-size:.78rem;color:#484f58;font-family:monospace}
input{background:#080b10;border:1px solid #21262d;border-radius:8px;padding:11px 14px;color:#c9d1d9;font-size:.9rem;width:100%;outline:none;transition:border-color .2s}
input:focus{border-color:#25d366}
button{background:#25d366;color:#000;font-weight:700;border:none;border-radius:8px;padding:12px;cursor:pointer;font-size:.9rem;transition:background .15s;width:100%}
button:hover{background:#1fb858}
.err{background:rgba(248,81,73,.1);border:1px solid rgba(248,81,73,.3);color:#f85149;font-size:.78rem;font-family:monospace;padding:9px 12px;border-radius:6px;${errMsg?'':'display:none'}}
</style></head><body><div class="box">
<div class="logo"><div class="dot"></div>Bot Dashboard</div>
<p>Accès protégé — mot de passe requis</p>
<form method="POST" action="/login">
<input type="password" name="password" placeholder="Mot de passe..." autofocus required autocomplete="current-password">
<button type="submit">Connexion</button>
</form>
<div class="err">${errMsg}</div>
</div></body></html>`;
        return sendHtml(res, html);
    }

    if (pathname==='/login' && method==='POST') {
        let b = '';
        await new Promise(r => { req.on('data',c=>b+=c.slice(0,500)); req.on('end',r); });
        const pwd = new URLSearchParams(b).get('password') || '';
        if (!checkPassword(pwd)) {
            recordFailedLogin(ip);
            addLog('warn', `[Auth] Échec login depuis ${ip}`);
            res.writeHead(302,{Location:'/login?error=1'}); return res.end();
        }

        const oldToken = getSessionToken(req);
        if (oldToken) dashSessions.delete(oldToken);
        clearLoginAttempts(ip);
        const token = genToken();
        dashSessions.set(token, { ip, expires: Date.now()+SESSION_TTL });
        addLog('success', `[Auth] Connexion dashboard depuis ${ip}`);
        // Restauration depuis Atlas en arrière-plan (ne retarde pas la connexion)
        restoreSessionsFromAtlas().catch(e => addLog('warn', `[Atlas] Restauration: ${e.message}`));
        const cookieFlags = [`dash_token=${token}`,'HttpOnly','SameSite=Strict',`Max-Age=${Math.floor(SESSION_TTL/1000)}`,'Path=/',...(IS_HTTPS?['Secure']:[])].join('; ');
        res.writeHead(302, { Location:'/', 'Set-Cookie': cookieFlags, ...SECURITY_HEADERS });
        return res.end();
    }

    if (pathname==='/logout' && method==='POST') {
        const token = (req.headers['cookie']||'').match(/dash_token=([^;]+)/)?.[1];
        if (token) { dashSessions.delete(token); saveDashSessions(); }
        addLog('info', `[Auth] Déconnexion depuis ${ip}`);
        res.writeHead(302, { Location:'/login', 'Set-Cookie':'dash_token=; HttpOnly; Max-Age=0; Path=/', ...SECURITY_HEADERS });
        return res.end();
    }

    if (pathname==='/api/status') return sendJson(res,{ status:'online', sessions:sessions.size, uptime:Math.floor((Date.now()-startTime)/1000) });
    if (pathname==='/api/health' && method==='GET') {
        const sessionsList = [...sessions.values()].map(s => ({
            id: s.id,
            status: s.connection,
            messagesCount: s.messagesCount,
            lastActivity: s.lastActivity,
            silentSeconds: s.lastEventAt ? Math.round((Date.now() - s.lastEventAt) / 1000) : null,
            cipherCount: s.cipherCount || 0,
            lastPing: s.lastPing || null,
            pingFailures: s.pingFailures || 0,
            cipherFailureCount: s.cipherFailureTimes?.length || 0,
            lastCipherRestartAt: s.lastCipherRestartAt || null,
            lastRestartReason: s.lastRestartReason || null,
            needsRepair: !!s.needsRepair,
        }));

        const connectedCount = sessionsList.filter(s => s.status === 'open').length;
        const strict = url.searchParams.get('strict') === '1' || process.env.STRICT_HEALTH_CHECK === '1';
        const httpStatus = (strict && connectedCount === 0) ? 503 : 200;
        return sendJson(res, {
            status: connectedCount > 0 ? 'ok' : 'degraded',
            uptime: Math.round((Date.now() - startTime) / 1000),
            sessions: sessionsList.length,
            connected: connectedCount,
            timestamp: new Date().toISOString()
        }, httpStatus);
    }

    if (!isAuthenticated(req)) return sendJson(res,{ error:'Non autorisé — connectez-vous sur /login' },401);
    if (pathname==='/api/logs' && method==='GET') {
        const since = Math.max(0, parseInt(url.searchParams.get('since')||'0'));
        const safeLogs = logs.slice(since).map(l => ({ ...l, msg: maskSensitive(l.msg) }));
        return sendJson(res,{ logs: safeLogs, total:logs.length });
    }

    if (pathname==='/api/sessions' && method==='GET') {
        const list = [...sessions.values()].map(s=>({
            id:s.id, connection:s.connection, connectedNumber:s.connectedNumber,
            ownerNumber:s.connectedNumber, ownerLid:s.ownerLid||null,
            qrCode:s.qrCode, pairingCode:s.pairingCode||null, commandsCount:s.commandsCount, messagesCount:s.messagesCount, createdAt:s.createdAt,
            // Diagnostic du flux entrant (utile pour voir une session « connectée mais muette »)
            silentSeconds: s.lastEventAt ? Math.round((Date.now() - s.lastEventAt)/1000) : null,
            cipherCount: s.cipherCount || 0,
            stallRestarts: s.stallRestarts || 0,
            lastPing: s.lastPing || null,
            pingFailures: s.pingFailures || 0,
            cipherFailureCount: s.cipherFailureTimes?.length || 0,
            lastCipherRestartAt: s.lastCipherRestartAt || null,
            lastRestartReason: s.lastRestartReason || null,
            needsRepair: !!s.needsRepair,
        }));

        return sendJson(res,{ sessions:list });
    }

    if (pathname==='/api/sessions' && method==='POST') {
        if (!global.instanceLockHeld) {
            return sendJson(res,{ error:'Cette instance ne possède pas le verrou WhatsApp' },503);
        }
        if (sessions.size >= 10) return sendJson(res,{ error:'Maximum 10 sessions simultanées' },429);
        let body = {};
        try { body = await readBodySafe(req); } catch {}
        const phone = (body.phone||'').replace(/\D/g,'');
        const id = 'sess_'+Date.now();
        deletedSessionIds.delete(id);
        if (await startSession(id, phone || null) === false) {
            return sendJson(res,{ error:'Cette instance ne possède pas le verrou WhatsApp' },503);
        }
        const msg = phone ? 'Session créée, pairing code en cours...' : 'Session créée, QR en cours...';
        return sendJson(res,{ ok:true, sessionId:id, message:msg });
    }

    if ((pathname==='/api/sessions' && method==='DELETE') || (pathname==='/api/sessions/purge-all' && method==='GET')) {
        const ids = [...sessions.keys()];
        for (const sid of ids) {
            const s = sessions.get(sid);
            // FIX (demande explicite : suppression réelle, y compris côté
            // WhatsApp) : sock.end() ferme seulement la connexion locale —
            // l'appareil reste listé dans « Appareils connectés » sur le
            // téléphone, bien après que le bot a tout effacé de son côté.
            // sock.logout() envoie la vraie demande de déliaison à WhatsApp,
            // comme le font déjà les suppressions individuelles plus bas.
            try { if (s?.sock) await s.sock.logout(); } catch {}
            try { if (s?.sock) await s.sock.end(); } catch {}
            try { fse.removeSync(s?.authPath || path.join(SESSIONS_ROOT, sid)); } catch {}
            sessions.delete(sid);
        }

        const result = await deleteAllSessionsMongo().catch(e => ({ deleted: 0, error: e.message }));
        addLog('info', `Purge totale : ${ids.length} session(s) locale(s), ${result.deleted||0} en MongoDB (IP: ${ip})`);
        return sendJson(res, { ok:true, sessionsCleared: ids.length, mongoDeleted: result.deleted||0 });
    }

    // GET /api/sessions/backup-now — sauvegarde immédiate de toutes les sessions vers Atlas
    // (à lancer avant de toucher au disque). Protégé par l'authentification dashboard.
    if (pathname==='/api/sessions/backup-now' && method==='GET') {
        const saved = await saveAllActiveSessions(sessions);
        addLog('success', `[Backup] Sauvegarde manuelle vers Atlas : ${saved} session(s) (IP: ${ip})`);
        return sendJson(res, { ok:true, saved });
    }

    const smatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (smatch && method==='GET') {
        const sid = sanitizeId(smatch[1]);
        if (!sid) return sendJson(res,{ error:'ID de session invalide' },400);
        const s = sessions.get(sid);
        if (!s) return sendJson(res,{ error:'Session introuvable' },404);
        const statsData = getStatsData();
        const totalCmds = Object.values(statsData).reduce((a,u)=>a+(u.total||0),0);
        const topMap    = {};
        Object.values(statsData).forEach(u => Object.entries(u.commands||{}).forEach(([c,n])=>{ topMap[c]=(topMap[c]||0)+n; }));
        const topCmds   = Object.entries(topMap).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([cmd,count])=>({cmd,count}));
        const users     = Object.entries(statsData).map(([n,d])=>({number:n,total:d.total,lastSeen:d.lastSeen,topCmd:Object.entries(d.commands||{}).sort((a,b)=>b[1]-a[1])[0]?.[0]})).sort((a,b)=>b.total-a.total).slice(0,50);
        const uptime    = Math.floor((Date.now()-startTime)/1000);
        return sendJson(res,{
            ...s, sock:undefined, pingInterval:undefined, healthCheckInterval:undefined,
            groupMetaCache:undefined, msgCache:undefined, lidCache:undefined, lidFailCache:undefined,
            atlasTimer:undefined, reconnectTimer:undefined, qrTimer:undefined,
            recentCommands:(s.recentCommands || []).slice(-20),
            uptime, uptimeHuman:`${Math.floor(uptime/3600)}h ${Math.floor((uptime%3600)/60)}m`,
            totalUsers:Object.keys(statsData).length, totalCommands:totalCmds,
            topCommands:topCmds, users, prefix:PREFIX,
            memory:Math.round(process.memoryUsage().heapUsed/1024/1024), node:process.version,
            // sessionString volontairement absent : identifiants WhatsApp, jamais exposés par l'API
        });
    }

    const pairmatch = pathname.match(/^\/api\/sessions\/([^/]+)\/pair$/);
    if (pairmatch && method==='POST') {
        if (!global.instanceLockHeld) {
            return sendJson(res,{error:'Cette instance ne possède pas le verrou WhatsApp'},503);
        }
        const sid = sanitizeId(pairmatch[1]);
        if (!sid) return sendJson(res,{error:'ID invalide'},400);
        let body;
        try { body = await readBodySafe(req); } catch { return sendJson(res,{error:'Payload trop grand'},413); }
        const phone = (body.phone||'').replace(/\D/g,'');
        if (!phone || phone.length < 7 || phone.length > 15) return sendJson(res,{error:'Numéro invalide'},400);
        const s = sessions.get(sid);
        if (!s) return sendJson(res,{error:'Session introuvable'},404);
        if (s.connection === 'open') return sendJson(res,{error:'Déjà connecté'},400);
        try {
            if (!s.sock) {
                deletedSessionIds.delete(sid);
                if (await startSession(sid, phone) === false) {
                    return sendJson(res,{error:'Cette instance ne possède pas le verrou WhatsApp'},503);
                }
                return sendJson(res,{ok:true, message:'Session démarrée, code en cours...'});
            }
            const code = await s.sock.requestPairingCode(phone);
            s.pairingCode = code;
            addLog('success',`[${sid}] Pairing code: ${code}`);
            return sendJson(res,{ok:true, code});
        } catch(e) {
            return sendJson(res,{error:e.message},500);
        }
    }

    const rmatch = pathname.match(/^\/api\/sessions\/([^/]+)\/restart$/);
    if (rmatch && method==='POST') {
        if (!global.instanceLockHeld) {
            return sendJson(res,{error:'Cette instance ne possède pas le verrou WhatsApp'},503);
        }
        const sid = sanitizeId(rmatch[1]);
        if (!sid) return sendJson(res,{error:'ID invalide'},400);
        const s = sessions.get(sid);
        if (!s) return sendJson(res,{error:'Session introuvable'},404);
        addLog('info',`[${sid}] Redémarrage depuis le dashboard (IP: ${ip}) — identifiants conservés`);
        // Redémarre uniquement le socket : creds.json et clés restent intacts.
        if (!restartSocket(s, { reason: 'dashboard', delayMs: 5000 })) {
            return sendJson(res,{ error:'Redémarrage déjà en cours' },409);
        }
        return sendJson(res,{ ok:true, message:'Reconnexion en cours...' });
    }

    const lmatch = pathname.match(/^\/api\/sessions\/([^/]+)\/logout$/);
    if (lmatch && method==='POST') {
        const sid = sanitizeId(lmatch[1]);
        if (!sid) return sendJson(res,{error:'ID invalide'},400);
        const s = sessions.get(sid);
        if (!s) return sendJson(res,{error:'Session introuvable'},404);
        addLog('info',`[${sid}] Déconnexion depuis le dashboard (IP: ${ip})`);
        forgetSession(sid);
        try { if(s.sock) await s.sock.logout(); } catch {}
        fse.removeSync(s?.authPath || path.join(SESSIONS_ROOT,sid));
        sessions.delete(sid);
        deleteSessionMongo(sid).catch(() => {});
        return sendJson(res,{ ok:true, message:'Session supprimée.' });
    }

    const dmatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (dmatch && method==='DELETE') {
        const sid = sanitizeId(dmatch[1]);
        if (!sid) return sendJson(res,{error:'ID invalide'},400);
        const s = sessions.get(sid);
        forgetSession(sid);
        try { if(s?.sock) await s.sock.logout(); } catch {}
        try { if(s?.sock) await s.sock.end(); } catch {}
        fse.removeSync(s?.authPath || path.join(SESSIONS_ROOT,sid));
        sessions.delete(sid);
        deleteSessionMongo(sid).catch(() => {});
        addLog('info',`Session [${sid}] supprimée (IP: ${ip})`);
        return sendJson(res,{ ok:true });
    }

    const sendmatch = pathname.match(/^\/api\/sessions\/([^/]+)\/send$/);
    if (sendmatch && method==='POST') {
        const sid  = sanitizeId(sendmatch[1]);
        if (!sid) return sendJson(res,{error:'ID invalide'},400);
        const s    = sessions.get(sid);
        let body;
        try { body = await readBodySafe(req); } catch { return sendJson(res,{error:'Payload trop grand'},413); }
        if (!s||s.connection!=='open') return sendJson(res,{error:'Session non connectée'},503);
        const toNum = (body.to||'').replace(/\D/g,'');
        if (!toNum || toNum.length < 7 || toNum.length > 15) return sendJson(res,{error:'Numéro invalide (7-15 chiffres)'},400);
        if (!body.text || typeof body.text !== 'string' || body.text.length > 4096) return sendJson(res,{error:'Message invalide (max 4096 chars)'},400);
        try {
            await s.sock.sendMessage(toNum+'@s.whatsapp.net',{ text:body.text });
            addLog('success',`[${sid}] Message → ${toNum.slice(0,-4)}**** (IP: ${ip})`);
            return sendJson(res,{ ok:true });
        } catch(e) { return sendJson(res,{error:e.message},500); }
    }

    sendJson(res,{ error:'Route inconnue' },404);
    } catch (e) {
        addLog('error', `[HTTP] Exception non gérée sur ${method} ${pathname}: ${e.message}`);
        try {
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Erreur serveur interne' }));
            }
        } catch {}
    }
}).listen(PORT, BIND_HOST, () => {
    const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN
        ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
        : null;
    addLog('success', `Dashboard démarré sur le port ${PORT} (${BIND_HOST}) — mot de passe requis`);
    if (railwayUrl) addLog('success', `URL publique Railway: ${railwayUrl}`);
    if (DASH_PASSWORD === 'changeme') {
        addLog('warn', 'SÉCURITÉ: Changez DASHBOARD_PASSWORD dans les variables d\'environnement !');
    }
});

loadExistingSessions().catch(e => console.error('[Boot] Erreur loadExistingSessions:', e.message));
(function startSelfPing() {
    if (process.env.SELF_PING === '0') return;
    const PING_INTERVAL_MS = 4 * 60 * 1000; // toutes les 4 min (< 15 min = seuil Render Free)
    function getPingUrl() {
        if (process.env.SELF_PING_URL) return process.env.SELF_PING_URL;
        if (process.env.RENDER_EXTERNAL_URL) return `${process.env.RENDER_EXTERNAL_URL}/api/status`;
        if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/api/status`;
        return `http://127.0.0.1:${PORT}/api/status`;
    }

    const doSelfPing = () => {
        const url = getPingUrl();
        axios.get(url, { timeout: 10000 })
            .then(() => { /* ping silencieux — garder le service éveillé */ })
            .catch(e => addLog('warn', `[SelfPing] Échec ping ${url}: ${e.message}`));
    };

    setTimeout(() => {
        doSelfPing();
        setInterval(doSelfPing, PING_INTERVAL_MS);
    }, 30_000);
    addLog('info', `[SelfPing] Keep-alive activé (toutes les ${PING_INTERVAL_MS / 60000} min) — désactive avec SELF_PING=0`);

////////////////////
// restartSession — Comme Ctrl+C : arrêt propre + redémarrage immédiat
////////////////////
function restartSession() {
    const active = [...sessions.values()].filter(s => s.connectedNumber || s.connection === 'open');
    if (!active.length) {
        addLog('warn', '[restart] Aucune session active à redémarrer');
        return;
    }
    let count = 0;
    for (const s of active) {
        if (restartSocket(s, { reason: 'restart manuel', delayMs: 5000 })) count++;
    }
    addLog('success', `[restart] ${count} session(s) relancée(s) — creds.json et clés intacts`);
}

})();