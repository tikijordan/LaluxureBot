import test from 'node:test';
import assert from 'node:assert/strict';
import { validateQuizResponse } from '../src/utils/quizFormat.js';

test('validates a four-choice quiz and locates its answer', () => {
  const parsed = validateQuizResponse(JSON.stringify({
    question: 'Quelle planète est surnommée la planète rouge ?',
    options: ['Vénus', 'Mars', 'Jupiter', 'Mercure'],
    answer: 'Mars',
  }));

  assert.equal(parsed.correctIndex, 1);
  assert.equal(parsed.options.length, 4);
});

test('rejects quiz output that reveals the answer in its question', () => {
  assert.throws(() => validateQuizResponse(JSON.stringify({
    question: 'Quelle planète rouge est Mars ?',
    options: ['Vénus', 'Mars', 'Jupiter', 'Mercure'],
    answer: 'Mars',
  })), /Question IA invalide/);
});

test('rejects duplicate choices or an answer outside the choices', () => {
  assert.throws(() => validateQuizResponse(JSON.stringify({
    question: 'Combien font deux plus deux ?',
    options: ['4', '4', '3', '5'],
    answer: '4',
  })), /Question IA invalide/);
  assert.throws(() => validateQuizResponse(JSON.stringify({
    question: 'Quelle planète est rouge ?',
    options: ['Vénus', 'Mars', 'Jupiter', 'Mercure'],
    answer: 'La Terre',
  })), /Question IA invalide/);
});
