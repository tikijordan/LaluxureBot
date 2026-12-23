import axios from 'axios';
import { KeyManager, extractGeminiText } from './ai.js';

// Utilisation du cache global ou local pour éviter les doublons
const msgCache = new Set();
const chatSessions = new Map();
const CHATBOT_TIMEOUT = 30 * 60 * 1000;

// FIX (fuite mémoire confirmée dans les logs Render — crashes "JavaScript
// heap out of memory" de plus en plus fréquents) : chatSessions et
// global.activeChatbotSessions n'étaient JAMAIS nettoyés automatiquement —
// seul un "!chatbot off/reset" explicite retirait une entrée. Chaque
// combinaison (chat, utilisateur) qui utilise un jour le chatbot restait
// donc en mémoire pour toujours, avec son historique de conversation.
// Nettoyage toutes les 15 min : une session inactive depuis plus de
// 2×CHATBOT_TIMEOUT (1h) est entièrement retirée des deux structures.
setInterval(() => {
    const now = Date.now();
    const maxIdle = CHATBOT_TIMEOUT * 2;
    for (const [key, session] of chatSessions) {
        if (now - (session.lastActivity || 0) > maxIdle) {
            chatSessions.delete(key);
            global.activeChatbotSessions?.delete(key);
        }
    }
}, 15 * 60 * 1000).unref?.();

// ── Réponses IA déjà envoyées (par chat) ──────────────────────
// Permet, comme dans Ely, de répondre automatiquement quand l'utilisateur
// cite (reply) un message de l'IA, sans qu'il ait à la mentionner.
const aiReplyIds = new Map(); // chatJid → Map(messageId → timestamp)
const AI_REPLY_TTL = 60 * 60 * 1000;

// Clé de session du chatbot : par utilisateur en privé, par (groupe, utilisateur)
// en groupe — pour que le mode « conversation libre » et la mémoire ne fuient
// pas d'un groupe à l'autre.
export function chatbotKey(chatJid, senderJid) {
    return String(chatJid || '').endsWith('@g.us') ? `${chatJid}__${senderJid}` : senderJid;
}

export function addAIReply(chatJid, id) {
    if (!chatJid || !id) return;
    let ids = aiReplyIds.get(chatJid);
    if (!ids) { ids = new Map(); aiReplyIds.set(chatJid, ids); }
    ids.set(id, Date.now());
}

export function isReplyToAI(chatJid, id) {
    if (!chatJid || !id) return false;
    const ids = aiReplyIds.get(chatJid);
    const at = ids?.get(id);
    if (!at) return false;
    if (Date.now() - at > AI_REPLY_TTL) { ids.delete(id); return false; }
    return true;
}

// Nettoyage périodique des identifiants expirés.
setInterval(() => {
    const now = Date.now();
    for (const [chatJid, ids] of aiReplyIds) {
        for (const [id, at] of ids) if (now - at > AI_REPLY_TTL) ids.delete(id);
        if (ids.size === 0) aiReplyIds.delete(chatJid);
    }
}, 10 * 60 * 1000).unref?.();

// Importation de la logique de rotation depuis ton fichier principal ai.js 
// (Ou copier/coller la classe KeyManager ici si les fichiers sont isolés)
// Pour l'exemple, j'utilise une fonction simplifiée qui respecte tes clés GEMINI_API_KEY_1, 2, 3...

const geminiKeys2 = new KeyManager(
  [process.env.GEMINI_API_KEY_1, process.env.GEMINI_API_KEY_2, process.env.GEMINI_API_KEY_3].filter(Boolean),
  'Gemini2'
);
async function callAI(messages, temperature = 0.7) {
    let key = geminiKeys2.getKey();
    if (!key) return null;

    try {
        const contents = messages.map(m => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }]
        }));
        const res = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${key}`,
            { contents, generationConfig: { temperature, maxOutputTokens: 4096 } },
            { timeout: 20000 }
        );
        return extractGeminiText(res.data);
    } catch (e) {
        const status = e.response?.status;
        console.error("Erreur IA:", e.message);
        if (status === 429 || status === 400 || status === 403) geminiKeys2.markExhausted();
        return null;
    }
}

export async function runChatbotTurn({ sock, from, sender, text, quoted }) {
    // L'IA conversationnelle répond PARTOUT (privé et groupes).
    const sKey = chatbotKey(from, sender);
    let session = chatSessions.get(sKey) || { history: [], lastActivity: Date.now() };
    if (Date.now() - session.lastActivity > CHATBOT_TIMEOUT) session.history = [];

    // Comme Ely : la réponse est envoyée directement, sans message temporaire
    // édité. L'édition avant réception de l'original provoque le fameux
    // « En attente de ce message… » côté WhatsApp. L'indicateur « en train
    // d'écrire » remplace le placeholder, sans envoyer de message vide.
    const sendOpts = quoted ? { quoted } : undefined;
    sock.sendPresenceUpdate('composing', from).catch(() => {});

    const messages = [
        { role: 'system', content: 'Tu es un assistant WhatsApp utile qui fait ce qu\'on te demande, sans trop parler. Tu te présentes sous le nom lalxureAi. Réponds de façon détaillée et naturelle, complètement, sans te couper. Dans un groupe, réponds à la personne qui t\'écrit.' },
        ...session.history.slice(-10),
        { role: 'user', content: text }
    ];

    const reply = await callAI(messages);
    sock.sendPresenceUpdate('paused', from).catch(() => {});
    if (reply && String(reply).trim()) {
        session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
        session.lastActivity = Date.now();
        chatSessions.set(sKey, session);
        const sent = await sock.sendMessage(from, { text: `${reply}` }, sendOpts);
        addAIReply(from, sent?.key?.id);
    } else {
        await sock.sendMessage(from, {
            text: '❌ Service IA indisponible. Réessaie plus tard ou utilise !chatbot reset.',
        }, sendOpts);
    }
}

export default {
    chatbot: {
        description: 'Mode conversation continue — une fois activé, plus besoin de retaper la commande, écris directement',
        // Mode « conversation libre » : après un premier "!chatbot", les messages
        // sans préfixe de cet utilisateur partent à l'IA (branchement dans index.js),
        // en privé comme dans les groupes, jusqu'à "!chatbot off".
        execute: async ({ sock, from, sender, text, args, msg, isGroup }) => {
            const msgId = msg.key.id;
            if (msgCache.has(msgId)) return;
            msgCache.add(msgId);
            setTimeout(() => msgCache.delete(msgId), 30000);

            const sKey = chatbotKey(from, sender);
            const sub = args[0]?.toLowerCase();

            if (sub === 'off') {
                global.activeChatbotSessions?.delete(sKey);
                return sock.sendMessage(from, { text: '🔕 Mode conversation libre désactivé. Retape !chatbot pour reprendre.' });
            }

            if (sub === 'reset') {
                chatSessions.delete(sKey);
                global.activeChatbotSessions?.delete(sKey);
                return sock.sendMessage(from, { text: '🔄 Mémoire effacée. Retape !chatbot pour reprendre.' });
            }

            // Active le mode conversation libre : les prochains messages de
            // cet utilisateur sans préfixe seront envoyés à l'IA directement.
            if (!global.activeChatbotSessions) global.activeChatbotSessions = new Set();
            const alreadyActive = global.activeChatbotSessions.has(sKey);
            global.activeChatbotSessions.add(sKey);

            if (!text) {
                return sock.sendMessage(from, {
                    text: alreadyActive
                        ? 'Le mode conversation libre est déjà actif — écris directement, sans !chatbot.'
                        : '*Mode conversation libre activé !*\n\nÉcris directement, plus besoin de retaper !chatbot avant chaque message.\n\n_!chatbot off pour arrêter, !chatbot reset pour effacer la mémoire._',
                });
            }

            await runChatbotTurn({ sock, from, sender, text, quoted: msg });
        }
    },

    ocr: {
        description: 'Extraire texte image',
        execute: async ({ sock, from, msg }) => {
            const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            const target = quoted || msg.message;
            if (!target?.imageMessage) return sock.sendMessage(from, { text: '❌ Cite une image.' });

            sock.sendPresenceUpdate('composing', from).catch(() => {});
            try {
                const { downloadContentFromMessage } = await import('@whiskeysockets/baileys');
                const stream = await downloadContentFromMessage(target.imageMessage, 'image');
                let buf = Buffer.from([]);
                for await (const chunk of stream) buf = Buffer.concat([buf, chunk]);

                const res = await axios.post(
                    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${process.env.GEMINI_API_KEY_1 || process.env.GEMINI_API_KEY_5}`,
                    {
                        contents: [{
                            parts: [
                                { text: 'Retranscris tout le texte de cette image.' },
                                { inlineData: { mimeType: 'image/jpeg', data: buf.toString('base64') } }
                            ]
                        }]
                    }
                );
                const result = extractGeminiText(res.data);
                sock.sendPresenceUpdate('paused', from).catch(() => {});
                await sock.sendMessage(from, { text: `🔍 *OCR*\n\n${result || 'Aucun texte.'}` }, { quoted: msg });
            } catch (e) {
                sock.sendPresenceUpdate('paused', from).catch(() => {});
                await sock.sendMessage(from, { text: '❌ Erreur OCR.' }, { quoted: msg });
            }
        }
    }
};