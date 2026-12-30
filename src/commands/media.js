/**
 * ============================================================
 * @file        media.js
 * @project     WhatsApp Bot
 * @description Commandes médias optimisées : Sticker, PP et ViewOnce
 *
 * FIX (demande explicite) : TOUTE la logique d'extraction de vue unique
 * (commande !vo/!jolie, déclencheur par réaction, déclencheur texte sans
 * préfixe) vit maintenant ICI, dans runViewOnceExtraction(). Avant, cette
 * logique était dupliquée dans index.js (deux fois : réaction + texte sans
 * préfixe) avec de légères différences, ce qui causait des conflits de
 * priorité entre les différents déclencheurs. index.js n'appelle plus
 * désormais que cette fonction exportée, avec juste un destinataire différent
 * selon le déclencheur.
 * ============================================================
 */

import { getContentType, downloadContentFromMessage } from '@whiskeysockets/baileys';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import {
  extractViewOnceInner,
  downloadViewOnceBuffer,
  persistViewOnce,
  notifyOwnerViewOnce,
  resolveSessionOwner,
} from '../utils/viewonce.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Utilitaire de téléchargement de média
async function downloadMedia(mediaMsg, mediaType) {
  const stream = await downloadContentFromMessage(mediaMsg, mediaType);
  let buffer = Buffer.from([]);
  for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
  return buffer;
}

// Utilitaire d'extraction de média (incluant les messages cités)
function extractMedia(message) {
  if (!message) return null;
  const type = getContentType(message);
  if (type === 'imageMessage') return { mediaMsg: message.imageMessage, mediaType: 'image' };
  if (type === 'videoMessage') return { mediaMsg: message.videoMessage, mediaType: 'video' };
  if (type === 'audioMessage') return { mediaMsg: message.audioMessage, mediaType: 'audio' };
  if (type === 'stickerMessage') return { mediaMsg: message.stickerMessage, mediaType: 'sticker' };
  return null;
}

/**
 * Point d'entrée UNIQUE pour extraire un média à vue unique et le livrer.
 * Appelée par la commande !vo/!jolie ci-dessous ET par index.js pour les
 * déclencheurs sans préfixe (réaction, texte "vo"/"jolie") — jamais de
 * logique d'extraction dupliquée ailleurs.
 */
export async function runViewOnceExtraction({ sock, msg, quotedMessage, stanzaId, sendTo, senderNumber, isGroup, from, senderJid, owner }) {
  const cachedOriginal = stanzaId ? sock.state?.msgCache?.get(stanzaId)?.msg?.message : null;
  const sourceMessage = cachedOriginal || quotedMessage;

  if (!sourceMessage) {
    await sock.sendMessage(sendTo, { text: '❌ Réponds à un message à vue unique.' });
    return { ok: false, error: 'no-quote' };
  }

  const innerMsg = extractViewOnceInner(sourceMessage) || sourceMessage;
  const vct = getContentType(innerMsg);
  if (!vct || !/^(image|video|audio)Message$/.test(vct)) {
    await sock.sendMessage(sendTo, { text: '❌ Ce message ne contient pas de média valide (image, vidéo ou audio).' });
    return { ok: false, error: 'invalid-media' };
  }

  try {
    const ownerNum = resolveSessionOwner(owner, sock);
    const { buffer, kind, obj } = await downloadViewOnceBuffer(innerMsg);
    const { filename } = persistViewOnce(ownerNum, senderNumber, kind, buffer);

    const sendBuffer = async (jid, cap, quotedMsg) => {
      const opts = quotedMsg ? { quoted: quotedMsg } : {};
      if (kind === 'image') await sock.sendMessage(jid, { image: buffer, caption: cap }, opts);
      else if (kind === 'video') await sock.sendMessage(jid, { video: buffer, caption: cap }, opts);
      else await sock.sendMessage(jid, { audio: buffer, mimetype: 'audio/mp4' }, opts);
    };

    const caption = ` Vue unique extraite\nLégende : ${obj?.caption || 'Aucune'}`;
    await sendBuffer(sendTo, caption, msg);

    await notifyOwnerViewOnce(sock, ownerNum, { buffer, kind, obj }, {
      senderNumber, senderJid: senderJid || sendTo, isGroup, from: from || sendTo, rawJid: from || sendTo,
    }, { filename });

    return { ok: true };
  } catch (e) {
    console.error('[VO] Erreur extraction:', e.message);
    await sock.sendMessage(sendTo, { text: `❌ Échec de l'extraction : ${e.message}` }).catch(() => {});
    return { ok: false, error: e.message };
  }
}

const mediaCommands = {

  sticker: {
    description: 'Convertit une image ou une vidéo en sticker.',
    execute: async ({ sock, msg, from }) => {
      let found = extractMedia(msg.message);
      if (!found) {
        const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        found = extractMedia(quoted);
      }

      if (!found || !['image', 'video'].includes(found.mediaType)) {
        return sock.sendMessage(from, { text: '❌ Répondez à une image ou une vidéo pour créer un sticker.' });
      }

      const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const tempDir = path.join(__dirname, '../temp');
      const ext = found.mediaType === 'video' ? 'mp4' : 'jpg';
      const tempIn = path.join(tempDir, `${stamp}.${ext}`);
      const tempOut = path.join(tempDir, `${stamp}.webp`);

      try {
        const buffer = await downloadMedia(found.mediaMsg, found.mediaType);
        fs.mkdirSync(tempDir, { recursive: true });
        fs.writeFileSync(tempIn, buffer);

        const vf = 'scale=320:320:force_original_aspect_ratio=decrease,fps=15,format=rgba,'
                 + 'pad=320:320:(ow-iw)/2:(oh-ih)/2:color=#00000000';
        const args = ['-y', '-i', tempIn, '-t', '8', '-an', '-vcodec', 'libwebp',
                      '-vf', vf, '-loop', '0', '-preset', 'default', '-q:v', '60', tempOut];

        await new Promise((resolve, reject) => {
          execFile('ffmpeg', args, { timeout: 60_000 }, (err, _so, se) =>
            err ? reject(new Error(String(se || err.message).slice(-200))) : resolve());
        });

        await sock.sendMessage(from, { sticker: fs.readFileSync(tempOut) }, { quoted: msg });
      } catch (e) {
        console.error('[sticker]', e.message);
        await sock.sendMessage(from, { text: '❌ Impossible de créer le sticker (FFmpeg indisponible ou média invalide).' }, { quoted: msg }).catch(() => {});
      } finally {
        for (const f of [tempIn, tempOut]) { try { fs.unlinkSync(f); } catch {} }
      }
    },
  },

  pp: {
    description: "Affiche la photo de profil d'un utilisateur.",
    execute: async ({ sock, msg, from, sender }) => {
      const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid;
      const quotedSender = msg.message?.extendedTextMessage?.contextInfo?.participant;
      const isGroup = msg.key?.remoteJid?.endsWith('@g.us');
      const target = (mentioned && mentioned[0]) || quotedSender || (isGroup?sender :from);
      const sendTo = from;

      try {
        const ppUrl = await sock.profilePictureUrl(target, 'image');
        await sock.sendMessage(sendTo, { 
          image: { url: ppUrl }, 
          caption: `📸 Photo de profil de @${target.split('@')[0]}`,
          mentions: [target]
        }, { quoted: msg });
      } catch {
        await sock.sendMessage(sendTo, { text: '❌ Impossible de récupérer la photo (privée ou inexistante).' });
      }
    },
  },

  vo: {
    description: 'Extrait un média à vue unique.',
    execute: async ({ sock, msg, from, sender, senderNumber, isGroup, owner }) => {
      const contextInfo = msg.message?.extendedTextMessage?.contextInfo || {};
      const sendTo = isGroup ? sender : from;
      await runViewOnceExtraction({
        sock, msg, quotedMessage: contextInfo.quotedMessage, stanzaId: contextInfo.stanzaId, sendTo,
        senderNumber, isGroup, from, senderJid: sender, owner,
      });
    },
  },
};

mediaCommands.s = mediaCommands.sticker;
mediaCommands.jolie = mediaCommands.vo;

export default mediaCommands;