/**
 * ============================================================
 * @file        games.js
 * @project     WhatsApp Bot
 * @author      Bot Developer
 * @copyright   Copyright (c) 2026 Bot Developer
 * @license     MIT — See LICENSE file for details
 * @description Jeux interactifs — Quiz, pendu, morpion
 * ============================================================
 *
 * Permission is hereby granted, free of charge, to any person
 * obtaining a copy of this software to use, copy, modify, merge,
 * publish, distribute, sublicense, and/or sell copies, subject
 * to the MIT License conditions. See LICENSE for full terms.
 * ============================================================
 */
// ============================================================
// COMMANDES JEUX
// trivia multijoueur, wordle, akinator, battleship
// ============================================================
import axios from 'axios';
import { formatGameLeaderboard, recordGameScore } from '../utils/gameScores.js';
import { generateQuizQuestion } from '../utils/quiz.js';
import { getNextWordleHint, scoreWordleGuess, WORDLE_WORDS } from '../utils/wordle.js';

// ── État global des jeux ────────────────────────────────────
if (!global.triviaGames)     global.triviaGames     = new Map(); // groupId → game
if (!global.wordleGames)     global.wordleGames     = new Map(); // sender  → game
if (!global.akinatorGames)   global.akinatorGames   = new Map(); // sender  → game
if (!global.battleshipGames) global.battleshipGames = new Map(); // sender  → game

// ── Helpers ─────────────────────────────────────────────────
async function callAI(prompt) {
  const geminiKey = (process.env.GEMINI_API_KEY_1 || process.env.GEMINI_API_KEY_5);
  const groqKey   = (process.env.GROQ_API_KEY_1 || process.env.GROQ_API_KEY_5);
  if (geminiKey) {
    try {
      const res = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${geminiKey}`,
        { contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.8, maxOutputTokens: 2048 } },
        { timeout: 15000 }
      );
      return res.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    } catch {}
  }
  if (groqKey) {
    try {
      const res = await axios.post(
        'https://api.groq.com/openai/v1/chat/completions',
        { model: 'llama-3.3-70b-versatile', messages: [{ role: 'user', content: prompt }], max_tokens: 2048, temperature: 0.8 },
        { headers: { Authorization: `Bearer ${groqKey}` }, timeout: 15000 }
      );
      return res.data?.choices?.[0]?.message?.content?.trim();
    } catch {}
  }
  return null;
}

export async function handleTriviaAnswer({ sock, from, sender, senderNumber, answer }) {
  const game = global.triviaGames.get(from);
  if (!game) return false;

  const choice = String(answer || '').trim().toUpperCase();
  if (!['A', 'B', 'C', 'D'].includes(choice)) return false;
  const playerId = String(senderNumber || sender || '').split('@')[0];

  if (game.answered.has(playerId)) {
    await sock.sendMessage(from, { text: `⚠️ @${playerId}, tu as déjà répondu.`, mentions: [sender] });
    return true;
  }

  const correct = choice === game.correctLetter;
  game.answered.set(playerId, { sender: playerId, correct });
  if (correct) {
    await recordGameScore('trivia', playerId, 1);
    const timeSec = ((Date.now() - game.startTime) / 1000).toFixed(1);
    await sock.sendMessage(from, {
      text: `✅ *@${playerId}* Bonne réponse en *${timeSec}s* ! +1 point 🎉`,
      mentions: [sender],
    });
  } else {
    await sock.sendMessage(from, { text: `❌ *@${playerId}* Mauvaise réponse !`, mentions: [sender] });
  }
  return true;
}

export default {

  // ════════════════════════════════════════
  // TRIVIA — Quiz multijoueur
  // ════════════════════════════════════════
  trivia: {
    description: 'Quiz multijoueur dans le groupe',
    execute: async ({ sock, from, isGroup, args, sender, senderNumber }) => {
      const action = args[0]?.toLowerCase();

      if (action === 'stop') {
        global.triviaGames.delete(from);
        await sock.sendMessage(from, { text: '🎮 Trivia arrêté.' });
        return;
      }

      if (['score', 'classement', 'leaderboard'].includes(action)) {
        await sock.sendMessage(from, { text: await formatGameLeaderboard('trivia') });
        return;
      }

      if (['A', 'B', 'C', 'D'].includes(action?.toUpperCase())) {
        await handleTriviaAnswer({ sock, from, sender, senderNumber, answer: action });
        return;
      }

      if (!isGroup) { await sock.sendMessage(from, { text: '❌ Trivia fonctionne uniquement dans les groupes.' }); return; }
      if (global.quizGames?.has(from)) {
        await sock.sendMessage(from, { text: '⚠️ Un autre quiz est déjà en cours dans ce chat.' });
        return;
      }
      if (global.triviaGames.has(from)) { await sock.sendMessage(from, { text: '⚠️ Un Trivia est déjà en cours!\n!trivia stop pour l\'arrêter.' }); return; }

      let generated;
      try {
        generated = await generateQuizQuestion();
      } catch (error) {
        await sock.sendMessage(from, { text: `❌ Quiz indisponible : ${error.message}` });
        return;
      }

      const letters = ['A','B','C','D'];
      const { question, options, correctIndex } = generated;
      const correctLetter = letters[correctIndex];
      const roundId = `${Date.now()}-${Math.random()}`;
      global.triviaGames.set(from, {
        question, answer: options[correctIndex], correctLetter, options,
        answered: new Map(), startTime: Date.now(), roundId,
      });

      let msg = `🎮 *TRIVIA*\n${'═'.repeat(26)}\n\n❓ *${question}*\n\n`;
      options.forEach((opt, i) => { msg += `${letters[i]}. ${opt}\n`; });
      msg += `\n⏱️ *30 secondes !* Réponds avec A, B, C ou D.\n_Classement : !leaderboard trivia_`;

      await sock.sendMessage(from, { text: msg });

      // Timer 30s → révéler la réponse
      setTimeout(async () => {
        const game = global.triviaGames.get(from);
        if (!game || game.roundId !== roundId) return;
        global.triviaGames.delete(from);

        const winners = [...game.answered.values()].filter(answered => answered.correct);
        let endMsg = `⏰ *Temps écoulé !*\n\n✅ Bonne réponse : *${correctLetter}. ${game.answer}*\n\n`;
        if (winners.length > 0) {
          endMsg += `🏆 *Bonne(s) réponse(s) :*\n${winners.map(w => `• @${w.sender} (+1 pt)`).join('\n')}`;
        } else {
          endMsg += `😔 Personne n'a trouvé !`;
        }
        endMsg += `\n\n${await formatGameLeaderboard('trivia')}\n_!trivia pour rejouer_`;
        await sock.sendMessage(from, { text: endMsg }).catch(() => {});
      }, 30000);
    },
  },

  // Handler de réponses trivia (intégré dans index.js via message handler)
  triviaanswer: {
    description: 'Répondre au trivia en cours (interne)',
    execute: async ({ sock, from, sender, text, senderNumber, isGroup }) => {
      if (!isGroup) return;
      await handleTriviaAnswer({ sock, from, sender, senderNumber, answer: text });
    },
  },

  // ════════════════════════════════════════
  // WORDLE — Jeu de mots
  // ════════════════════════════════════════
  wordle: {
    description: 'Jeu Wordle en WhatsApp — Devine le mot en 6 essais',
    execute: async ({ sock, from, sender, senderNumber, args, text }) => {
      const action = args[0]?.toUpperCase();

      if (['STOP', 'QUIT', 'ABANDONNER'].includes(action)) {
        global.wordleGames.delete(sender);
        await sock.sendMessage(from, { text: '🟩 Partie Wordle abandonnée.' });
        return;
      }

      if (['SCORE', 'CLASSEMENT', 'LEADERBOARD'].includes(action)) {
        await sock.sendMessage(from, { text: await formatGameLeaderboard('wordle') });
        return;
      }

      if (['INDICE', 'HINT'].includes(action)) {
        const game = global.wordleGames.get(sender);
        if (!game) {
          await sock.sendMessage(from, { text: 'ℹ️ Aucune partie Wordle en cours. Envoie !wordle pour commencer.' });
          return;
        }
        const hint = getNextWordleHint(game);
        if (!hint) {
          await sock.sendMessage(from, { text: '💡 Tu as déjà utilisé les 3 indices de cette partie.' });
        } else {
          await sock.sendMessage(from, { text: `💡 *Indice ${game.hintsUsed}/3 :* ${hint}` });
        }
        return;
      }

      if (action === 'NEW') global.wordleGames.delete(sender);
      const activeGame = global.wordleGames.get(sender);

      if (activeGame && action !== 'NEW') {
        const game = activeGame;
        if (!action) {
          await sock.sendMessage(from, {
            text: `🟩 Partie en cours : mot de ${game.word.length} lettres, ${6 - game.attempts} essai(s) restant(s).\nEnvoie un mot ou !wordle indice.`,
          });
          return;
        }
        if (!/^[A-Z]+$/.test(action)) {
          await sock.sendMessage(from, { text: '❌ Entre un mot en lettres A-Z, ou utilise !wordle indice.' });
          return;
        }
        if (action.length !== game.word.length) {
          await sock.sendMessage(from, { text: `❌ Il faut proposer exactement ${game.word.length} lettres. Ta partie est conservée.` });
          return;
        }
        if (game.attempts >= 6) { await sock.sendMessage(from, { text: '❌ Partie terminée. !wordle new pour recommencer.' }); return; }

        const guess = action;
        const word = game.word;
        const marks = scoreWordleGuess(word, guess);

        game.attempts++;
        game.history.push({ guess, marks });

        let msg = `🟩 *WORDLE* — Essai ${game.attempts}/6\n\n`;
        game.history.forEach(h => { msg += `${h.marks.join('')} ${h.guess}\n`; });

        if (guess === word) {
          await recordGameScore('wordle', senderNumber || sender, Math.max(1, 7 - game.attempts));
          msg += `\n🎉 *BRAVO !* Tu as trouvé en ${game.attempts} essai(s) !`;
          msg += `\n🏆 +${Math.max(1, 7 - game.attempts)} point(s) au classement Wordle.`;
          global.wordleGames.delete(sender);
        } else if (game.attempts >= 6) {
          msg += `\n😔 *Perdu !* Le mot était: *${word}*\n!wordle pour rejouer`;
          global.wordleGames.delete(sender);
        } else {
          msg += `\n\n🟩 Bonne place | 🟨 Mauvaise place | ⬜ Absent\n_${6-game.attempts} essai(s) restant(s)_`;
        }
        await sock.sendMessage(from, { text: msg, mentions: [sender] });
        return;
      }

      // Démarrer une nouvelle partie
      const entry = WORDLE_WORDS[Math.floor(Math.random() * WORDLE_WORDS.length)];
      global.wordleGames.set(sender, {
        word: entry.word,
        hints: entry.hints,
        hintsUsed: 0,
        attempts: 0,
        history: [],
      });

      await sock.sendMessage(from, {
        text: `🟩 *WORDLE*\n${'═'.repeat(22)}\n\n` +
          `Devine le mot de *${entry.word.length} lettres* en *6 essais* !\n\n` +
          `🟩 = Bonne lettre, bonne place\n` +
          `🟨 = Bonne lettre, mauvaise place\n` +
          `⬜ = Lettre absente\n\n` +
          `Envoie !wordle [MOT] avec ${entry.word.length} lettres.\n` +
          `!wordle indice donne jusqu'à 3 indices sans consommer d'essai.\n\n` +
          `_!wordle new pour recommencer | !wordle stop pour abandonner_`,
      });
    },
  },

  // ════════════════════════════════════════
  // AKINATOR — Devine le personnage
  // ════════════════════════════════════════
  akinator: {
    description: 'Jeu Akinator — L\'IA devine ton personnage',
    execute: async ({ sock, from, sender, senderNumber, args, text }) => {
      const action = args[0]?.toLowerCase();

      if (['score', 'classement', 'leaderboard'].includes(action)) {
        await sock.sendMessage(from, { text: await formatGameLeaderboard('akinator') });
        return;
      }

      if (action === 'stop') {
        global.akinatorGames.delete(sender);
        await sock.sendMessage(from, { text: '🧞 Partie Akinator abandonnée.' });
        return;
      }

      const activeGame = global.akinatorGames.get(sender);
      if (activeGame?.awaitingConfirmation && ['oui', 'o', 'yes', 'non', 'n', 'no'].includes(action)) {
        const wasCorrect = ['oui', 'o', 'yes'].includes(action);
        if (wasCorrect) await recordGameScore('akinator', senderNumber || sender, 1);
        global.akinatorGames.delete(sender);
        await sock.sendMessage(from, {
          text: wasCorrect
            ? `🎉 J'ai trouvé ! +1 point au classement Akinator.\n_!leaderboard akinator_`
            : `😅 Bien joué, tu m'as eu ! La prochaine fois !\n_!akinator pour rejouer_`,
        });
        return;
      }

      // Réponse à une question en cours
      if (global.akinatorGames.has(sender) && ['oui','non','o','n','yes','no'].includes(action)) {
        const game = global.akinatorGames.get(sender);
        const isYes = ['oui','o','yes'].includes(action);
        game.answers.push({ q: game.currentQ, a: isYes ? 'oui' : 'non' });
        game.questionCount++;

        // Toutes les 5 questions, l'IA tente de deviner
        if (game.questionCount % 5 === 0 || game.questionCount >= 15) {
          const qa = game.answers.map(a => `Q: ${a.q} → R: ${a.a}`).join('\n');
          const guess = await callAI(
            `Tu joues à Akinator. Voici les réponses obtenues:\n${qa}\n\nQui est ce personnage ? Réponds avec:\nGUESS: [nom du personnage]\nou\nQUESTION: [prochaine question à poser]`
          );

          if (guess?.startsWith('GUESS:') || game.questionCount >= 15) {
            const character = guess?.replace('GUESS:', '').trim() || 'Inconnu';
            game.awaitingConfirmation = true;
            game.guessedCharacter = character;
            await sock.sendMessage(from, {
              text: `🧞 *Je pense que c'est...*\n\n🎯 *${character}* !\n\nAi-je raison ? Réponds avec !akinator oui ou !akinator non. 😄`,
            });
            return;
          }

          if (guess?.startsWith('QUESTION:')) {
            game.currentQ = guess.replace('QUESTION:', '').trim();
            await sock.sendMessage(from, {
              text: `🧞 *Question ${game.questionCount + 1}:*\n\n❓ ${game.currentQ}\n\n_Réponds avec !akinator oui ou !akinator non_`,
            });
            return;
          }
        }

        // Prochaine question
        const nextQ = await callAI(
          `Tu joues à Akinator. Réponses jusqu'ici:\n${game.answers.map(a=>`Q:${a.q}→${a.a}`).join(', ')}\n\nPose UNE seule question oui/non pour deviner le personnage. Réponds UNIQUEMENT avec la question, rien d'autre.`
        );
        game.currentQ = nextQ || 'Est-ce un personnage de fiction ?';
        await sock.sendMessage(from, {
          text: `🧞 *Question ${game.questionCount + 1}:*\n\n❓ ${game.currentQ}\n\n_Réponds avec !akinator oui ou !akinator non | !akinator stop pour arrêter_`,
        });
        return;
      }

      // Démarrer une nouvelle partie
      global.akinatorGames.set(sender, { answers: [], questionCount: 0, currentQ: '' });

      const firstQ = await callAI('Tu joues à Akinator. Pose la première question pour deviner un personnage. Réponds UNIQUEMENT avec la question, rien d\'autre.') || 'Est-ce un personnage réel (non fictif) ?';
      global.akinatorGames.get(sender).currentQ = firstQ;

      await sock.sendMessage(from, {
        text: `🧞 *AKINATOR*\n${'═'.repeat(22)}\n\n` +
          `Pense à un *personnage, animal ou objet*.\n` +
          `Je vais essayer de le deviner avec des questions oui/non !\n\n` +
        `❓ *${firstQ}*\n\n_Réponds avec !akinator oui ou !akinator non | !akinator stop pour arrêter_`,
      });
    },
  },

  // ════════════════════════════════════════
  // BATTLE — Défi entre membres
  // ════════════════════════════════════════
  battle: {
    description: 'Duel aléatoire entre deux membres',
    execute: async ({ sock, from, msg, isGroup, args, senderNumber }) => {
      if (!isGroup) { await sock.sendMessage(from, { text: '❌ Uniquement dans les groupes.' }); return; }
      if (['score', 'classement', 'leaderboard'].includes(args[0]?.toLowerCase())) {
        await sock.sendMessage(from, { text: await formatGameLeaderboard('battle') });
        return;
      }
      const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
      if (mentioned.length < 1) { await sock.sendMessage(from, { text: '⚔️ Usage: !battle @membre\nEx: !battle @Jean' }); return; }

      const p1 = msg.key.participant || msg.participant;
      const p2 = mentioned[0];
      const n1 = p1.split('@')[0];
      const n2 = p2.split('@')[0];

      // Stats aléatoires
      const s1 = { hp: 100, atk: Math.floor(Math.random()*40)+20 };
      const s2 = { hp: 100, atk: Math.floor(Math.random()*40)+20 };
      const moves = ['Coup de poing 👊','Coup de pied 🦵','Magie noire 🔮','Boule de feu 🔥','Éclair ⚡','Coup critique 💥'];

      let log = `⚔️ *DUEL !*\n👤 @${n1} VS 👤 @${n2}\n${'━'.repeat(24)}\n\n`;
      let round = 0;
      while (s1.hp > 0 && s2.hp > 0 && round < 10) {
        round++;
        const move1 = moves[Math.floor(Math.random()*moves.length)];
        const dmg1 = Math.floor(Math.random()*s1.atk);
        s2.hp = Math.max(0, s2.hp - dmg1);
        log += `🔴 @${n1}: ${move1} → *-${dmg1} HP* (${n2}: ${s2.hp}❤️)\n`;
        if (s2.hp <= 0) break;

        const move2 = moves[Math.floor(Math.random()*moves.length)];
        const dmg2 = Math.floor(Math.random()*s2.atk);
        s1.hp = Math.max(0, s1.hp - dmg2);
        log += `🔵 @${n2}: ${move2} → *-${dmg2} HP* (${n1}: ${s1.hp}❤️)\n`;
        if (round < 4) log += '\n';
      }

      const winner = s1.hp > s2.hp ? n1 : n2;
      const winnerId = s1.hp > s2.hp ? senderNumber || p1.split('@')[0] : p2.split('@')[0];
      await recordGameScore('battle', winnerId, 1);
      log += `\n${'━'.repeat(24)}\n🏆 *VAINQUEUR: @${winner}* 🎉`;
      log += `\n🏆 +1 point au classement Battle.`;

      await sock.sendMessage(from, { text: log, mentions: [p1, p2] });
    },
  },

};
