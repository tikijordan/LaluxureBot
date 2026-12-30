import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getMongoCollection } from './mongostore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCORES_FILE = path.join(__dirname, '../../data/stats/game-scores.json');

export const GAME_LABELS = {
  quiz: 'Quiz',
  trivia: 'Trivia',
  wordle: 'Wordle',
  akinator: 'Akinator',
  battle: 'Battle',
  hangman: 'Pendu',
  math: 'Calcul mental',
  scramble: 'Scramble',
  rpg: 'RPG',
  rps: 'Pierre-feuille-ciseaux',
};

let scores;
let indexedSessionsCollection;
let mongoScoreCollection;

function loadScores() {
  if (scores) return scores;
  try {
    scores = JSON.parse(fs.readFileSync(SCORES_FILE, 'utf8'));
    if (!scores || typeof scores !== 'object' || Array.isArray(scores)) {
      throw new Error('Format du classement invalide');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    scores = {};
  }
  return scores;
}

function saveScores(data) {
  fs.mkdirSync(path.dirname(SCORES_FILE), { recursive: true });
  const tempFile = `${SCORES_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(data, null, 2));
  fs.renameSync(tempFile, SCORES_FILE);
}

async function getScoreCollection() {
  const sessionsCollection = getMongoCollection();
  if (!sessionsCollection) return null;

  if (indexedSessionsCollection !== sessionsCollection) {
    mongoScoreCollection = sessionsCollection.db.collection('game_scores');
    await mongoScoreCollection.createIndex({ game: 1, player: 1 }, { unique: true });
    const localScores = loadScores();
    const migrations = Object.entries(localScores).flatMap(([game, board]) =>
      Object.entries(board || {}).map(([player, points]) => ({
        updateOne: {
          filter: { game, player },
          update: { $max: { points: Number(points) || 0 } },
          upsert: true,
        },
      }))
    );
    if (migrations.length) await mongoScoreCollection.bulkWrite(migrations, { ordered: false });
    indexedSessionsCollection = sessionsCollection;
  }
  return mongoScoreCollection;
}

export async function recordGameScore(game, player, points = 1) {
  const playerId = String(player || '').split('@')[0].split(':')[0].trim();
  if (!GAME_LABELS[game]) throw new Error(`Jeu inconnu pour le classement: ${game}`);
  if (!playerId) throw new Error('Identifiant joueur manquant pour le classement');
  if (!Number.isSafeInteger(points) || points <= 0) return;

  const collection = await getScoreCollection();
  const data = loadScores();
  if (!data[game]) data[game] = {};
  data[game][playerId] = (Number(data[game][playerId]) || 0) + points;
  saveScores(data);

  if (collection) {
    await collection.updateOne(
      { game, player: playerId },
      { $inc: { points } },
      { upsert: true }
    );
  }
}

export async function getGameLeaderboard(game, limit = 10) {
  if (!GAME_LABELS[game]) throw new Error(`Jeu inconnu pour le classement: ${game}`);
  const collection = await getScoreCollection();
  if (collection) {
    const results = await collection.find({ game }).sort({ points: -1, player: 1 }).limit(limit).toArray();
    return results.map(({ player, points }) => ({ player, points: Number(points) }));
  }

  const board = loadScores()[game] || {};
  return Object.entries(board)
    .map(([player, points]) => ({ player, points: Number(points) }))
    .filter(entry => Number.isFinite(entry.points) && entry.points > 0)
    .sort((a, b) => b.points - a.points || a.player.localeCompare(b.player))
    .slice(0, limit);
}

export async function formatGameLeaderboard(game) {
  const top = await getGameLeaderboard(game);
  if (top.length === 0) return `📊 Aucun score enregistré pour *${GAME_LABELS[game]}* pour le moment.`;

  const medals = ['🥇', '🥈', '🥉'];
  const rows = top.map(({ player, points }, index) =>
    `${medals[index] || `${index + 1}.`} @${player.split('@')[0]} — *${points} pt(s)*`
  );
  return `🏆 *Classement ${GAME_LABELS[game]}*\n\n${rows.join('\n')}`;
}
