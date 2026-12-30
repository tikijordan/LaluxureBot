import assert from 'node:assert/strict';
import test from 'node:test';
import games from '../src/commands/games.js';
import { getNextWordleHint, scoreWordleGuess, WORDLE_WORDS } from '../src/utils/wordle.js';

test('scores duplicate letters without marking more copies than the answer contains', () => {
  assert.deepEqual(scoreWordleGuess('PAPAS', 'AAAAA'), ['⬜', '🟩', '⬜', '🟩', '⬜']);
  assert.throws(() => scoreWordleGuess('CHIEN', 'MOT'), /même longueur/);
});

test('wordle hint command gives three clues without consuming an attempt', async () => {
  const sender = 'wordle-hint-test';
  const game = {
    word: 'CHIEN',
    hints: ['Indice 1', 'Indice 2', 'Indice 3'],
    hintsUsed: 0,
    attempts: 0,
    history: [],
  };
  global.wordleGames.set(sender, game);
  const replies = [];
  const sock = { sendMessage: async (_chat, content) => replies.push(content.text) };

  try {
    for (let i = 0; i < 3; i++) {
      await games.wordle.execute({ sock, from: 'test-chat', sender, args: ['indice'] });
      assert.match(replies[i], new RegExp(`Indice ${i + 1}/3`));
    }
    await games.wordle.execute({ sock, from: 'test-chat', sender, args: ['indice'] });

    assert.match(replies[3], /déjà utilisé/);
    assert.equal(game.hintsUsed, 3);
    assert.equal(game.attempts, 0);
  } finally {
    global.wordleGames.delete(sender);
  }
});

test('a wrong-length Wordle guess does not restart the active game', async () => {
  const sender = 'wordle-length-test';
  const game = {
    word: 'CHIEN',
    hints: ['Indice'],
    hintsUsed: 0,
    attempts: 2,
    history: [],
  };
  global.wordleGames.set(sender, game);
  const replies = [];
  const sock = { sendMessage: async (_chat, content) => replies.push(content.text) };

  try {
    await games.wordle.execute({ sock, from: 'test-chat', sender, args: ['MOT'] });
    assert.match(replies[0], /exactement 5 lettres/);
    assert.equal(global.wordleGames.get(sender), game);
    assert.equal(game.attempts, 2);
  } finally {
    global.wordleGames.delete(sender);
  }
});

test('every word has exactly three progressive hints', () => {
  assert.ok(WORDLE_WORDS.length >= 25);
  assert.ok(WORDLE_WORDS.every(({ word, hints }) => /^[A-Z]+$/.test(word) && hints.length === 3));

  const game = { hints: ['one', 'two', 'three'], hintsUsed: 0 };
  assert.equal(getNextWordleHint(game), 'one');
  assert.equal(getNextWordleHint(game), 'two');
  assert.equal(getNextWordleHint(game), 'three');
  assert.equal(getNextWordleHint(game), null);
});
