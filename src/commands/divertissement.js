/**
 * ============================================================
 * @file        divertissement.js
 * @project     WhatsApp Bot
 * @author      Bot Developer
 * @copyright   Copyright (c) 2026 Bot Developer
 * @license     MIT — See LICENSE file for details
 * @description Commandes de divertissement — Blagues, citations, devinettes
 * ============================================================
 *
 * Permission is hereby granted, free of charge, to any person
 * obtaining a copy of this software to use, copy, modify, merge,
 * publish, distribute, sublicense, and/or sell copies, subject
 * to the MIT License conditions. See LICENSE for full terms.
 * ============================================================
 */
// ============================================================
// COMMANDES: blague, citation, meme, 8ball, quiz
// ============================================================

import axios from 'axios';
import { formatGameLeaderboard, recordGameScore } from '../utils/gameScores.js';
import { generateQuizQuestion } from '../utils/quiz.js';

// Blagues locales de secours
const BLAGUES_FR = [
  'Pourquoi les plongeurs plongent-ils toujours en arrière ? Parce que sinon ils tomberaient dans le bateau ! 😂',
  'Un homme entre dans une bibliothèque et demande : "Avez-vous des livres sur la paranoïa ?" La bibliothécaire chuchote : "Ils sont derrière vous !"',
  'Comment appelle-t-on un chat tombé dans un pot de peinture le jour de Noël ? Un chat peint de Noël !',
  'Quelle est la différence entre un crocodile ? Plus il est vert !',
  'Comment appelle-t-on un canif ? Un petit fien ! 😂',
  'Pourquoi les canards ont-ils toujours des plumes ? Pour couvrir leur derrière ! 🦆',
  'Qu\'est-ce qu\'un crocodile qui surveille des bâtiments ? Un vigile reptile !',
  'Comment appelle-t-on un boomerang qui ne revient pas ? Un bâton !',
];

const CITATIONS = [
  '"La vie, c\'est ce qui arrive pendant qu\'on fait d\'autres projets." — John Lennon',
  '"Le succès c\'est tomber sept fois et se relever huit." — Proverbe japonais',
  '"Il n\'y a pas de vent favorable pour celui qui ne sait pas où il va." — Sénèque',
  '"Sois le changement que tu veux voir dans le monde." — Gandhi',
  '"L\'imagination est plus importante que la connaissance." — Albert Einstein',
  '"La seule façon de faire du bon travail est d\'aimer ce que vous faites." — Steve Jobs',
  '"Celui qui déplace des montagnes commence par déplacer de petites pierres." — Confucius',
  '"Chaque jour est une nouvelle chance de changer ta vie." — Anonyme',
];

const REPONSES_8BALL = [
  '🟢 Oui, absolument !',
  '🟢 C\'est certain.',
  '🟢 Sans aucun doute.',
  '🟢 Les signes indiquent oui.',
  '🟡 C\'est probable.',
  '🟡 Les perspectives sont bonnes.',
  '🟡 Réessaie plus tard.',
  '🟡 C\'est difficile à dire maintenant.',
  '🔴 Ne compte pas là-dessus.',
  '🔴 Ma réponse est non.',
  '🔴 Les perspectives ne sont pas bonnes.',
  '🔴 Très douteux.',
];

if (!global.quizGames) global.quizGames = new Map();

export async function handleQuizAnswer({ sock, from, sender, senderNumber, answer }) {
  const game = global.quizGames.get(from);
  if (!game) return false;

  const choice = String(answer || '').trim().toUpperCase();
  if (!['A', 'B', 'C', 'D'].includes(choice)) return false;
  const playerId = String(senderNumber || sender || '').split('@')[0];

  if (game.answered.has(playerId)) {
    await sock.sendMessage(from, { text: `⚠️ @${playerId}, tu as déjà répondu.`, mentions: [sender] });
    return true;
  }

  game.answered.add(playerId);
  if (choice === game.correctLetter) {
    await recordGameScore('quiz', playerId, 1);
    await sock.sendMessage(from, {
      text: `✅ *@${playerId}* Bonne réponse ! +1 point 🎉`,
      mentions: [sender],
    });
  } else {
    await sock.sendMessage(from, { text: `❌ *@${playerId}* Mauvaise réponse !`, mentions: [sender] });
  }
  return true;
}

export default {
  blague: {
    description: 'Blague aléatoire',
    execute: async ({ sock, from }) => {
      try {
        // Tenter API externe
        const res = await axios.get('https://official-joke-api.appspot.com/random_joke', { timeout: 4000 });
        await sock.sendMessage(from, {
          text: `😂 *Blague du jour*\n\n${res.data.setup}\n\n...${res.data.punchline}`,
        });
      } catch {
        const blague = BLAGUES_FR[Math.floor(Math.random() * BLAGUES_FR.length)];
        await sock.sendMessage(from, { text: `😂 *Blague du jour*\n\n${blague}` });
      }
    },
  },

  citation: {
    description: 'Citation inspirante',
    execute: async ({ sock, from }) => {
      const cit = CITATIONS[Math.floor(Math.random() * CITATIONS.length)];
      await sock.sendMessage(from, { text: `✨ *Citation du jour*\n\n${cit}` });
    },
  },

  randommeme: {
    description: 'Mème aléatoire',
    execute: async ({ sock, from }) => {
      try {
        const res = await axios.get('https://meme-api.com/gimme', { timeout: 6000 });
        const meme = res.data;
        await sock.sendMessage(from, {
          image: { url: meme.url },
          caption: `😂 *${meme.title}*\n👍 ${meme.ups} | r/${meme.subreddit}`,
        });
      } catch {
        await sock.sendMessage(from, { text: '😅 Impossible de récupérer un mème pour le moment. Réessaie !' });
      }
    },
  },

  '8ball': {
    description: 'Boule magique 8',
    execute: async ({ sock, from, text }) => {
      if (!text) {
        await sock.sendMessage(from, { text: `🎱 Usage: !8ball [ta question]` });
        return;
      }
      const rep = REPONSES_8BALL[Math.floor(Math.random() * REPONSES_8BALL.length)];
      await sock.sendMessage(from, {
        text: `🎱 *Boule Magique*\n\n❓ *Question:* ${text}\n\n🔮 *Réponse:* ${rep}`,
      });
    },
  },

  quiz: {
    description: 'Quiz aléatoire généré par IA',
    execute: async ({ sock, from, sender, senderNumber, args }) => {
      const action = args[0]?.toLowerCase();
      if (['score', 'classement', 'leaderboard'].includes(action)) {
        await sock.sendMessage(from, { text: await formatGameLeaderboard('quiz') });
        return;
      }
      if (action === 'stop') {
        global.quizGames.delete(from);
        await sock.sendMessage(from, { text: '🧠 Quiz arrêté.' });
        return;
      }
      if (['a', 'b', 'c', 'd'].includes(action)) {
        await handleQuizAnswer({ sock, from, sender, senderNumber, answer: action });
        return;
      }
      if (global.quizGames.has(from) || global.triviaGames?.has(from)) {
        await sock.sendMessage(from, { text: '⚠️ Un quiz est déjà en cours dans ce chat. Réponds A, B, C ou D.' });
        return;
      }

      let generated;
      try {
        generated = await generateQuizQuestion();
      } catch (error) {
        await sock.sendMessage(from, { text: `❌ Quiz indisponible : ${error.message}` });
        return;
      }

      const letters = ['A', 'B', 'C', 'D'];
      const roundId = `${Date.now()}-${Math.random()}`;
      const game = {
        question: generated.question,
        options: generated.options,
        correctLetter: letters[generated.correctIndex],
        answer: generated.options[generated.correctIndex],
        answered: new Set(),
        roundId,
      };
      global.quizGames.set(from, game);
      const choicesText = game.options.map((option, index) => `${letters[index]}) ${option}`).join('\n');

      await sock.sendMessage(from, {
        text: `🧠 *Quiz Time!*\n\n❓ ${game.question}\n\n${choicesText}\n\n_Réponds avec A, B, C ou D. Tu as 30 secondes._\n_Classement : !leaderboard quiz_`,
      });

      setTimeout(async () => {
        const activeGame = global.quizGames.get(from);
        if (!activeGame || activeGame.roundId !== roundId) return;
        global.quizGames.delete(from);
        const leaderboard = await formatGameLeaderboard('quiz');
        await sock.sendMessage(from, {
          text: `⏰ Temps écoulé !\n✅ La réponse était : *${activeGame.correctLetter}) ${activeGame.answer}*\n\n${leaderboard}`,
        }).catch(() => {});
      }, 30000);
    },
  },
};