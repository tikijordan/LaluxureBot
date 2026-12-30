import test from 'node:test';
import assert from 'node:assert/strict';
import { validateQuizResponse } from '../src/utils/quizFormat.js';
import { generateQuizQuestion } from '../src/utils/quiz.js';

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

test('tries the next Gemini key when a configured key fails', async () => {
  const attemptedKeys = [];
  const quiz = await generateQuizQuestion({
    env: { GEMINI_API_KEY_1: 'invalid-test-key', GEMINI_API_KEY_2: 'valid-test-key' },
    geminiRequest: async (_prompt, key) => {
      attemptedKeys.push(key);
      if (key === 'invalid-test-key') throw new Error('temporary provider error');
      return JSON.stringify({
        question: 'Quelle planète est surnommée la planète rouge ?',
        options: ['Vénus', 'Mars', 'Jupiter', 'Mercure'],
        answer: 'Mars',
      });
    },
  });

  assert.deepEqual(attemptedKeys, ['invalid-test-key', 'valid-test-key']);
  assert.equal(quiz.options[quiz.correctIndex], 'Mars');
});

test('falls through Gemini and rejected Groq keys to another Groq key', async () => {
  const attemptedKeys = [];
  const quiz = await generateQuizQuestion({
    env: {
      GEMINI_API_KEY_1: 'gemini-test-key',
      GROQ_API_KEY_1: 'rejected-groq-test-key',
      GROQ_API_KEY_2: 'valid-groq-test-key',
    },
    geminiRequest: async () => 'not JSON',
    groqRequest: async (_prompt, key) => {
      attemptedKeys.push(key);
      if (key === 'rejected-groq-test-key') {
        const error = new Error('request failed');
        error.response = { status: 401 };
        throw error;
      }
      return JSON.stringify({
        question: 'Quel est le plus grand océan ?',
        options: ['Atlantique', 'Indien', 'Pacifique', 'Arctique'],
        answer: 'Pacifique',
      });
    },
  });

  assert.deepEqual(attemptedKeys, ['rejected-groq-test-key', 'valid-groq-test-key']);
  assert.equal(quiz.options[quiz.correctIndex], 'Pacifique');
});

test('reports an invalid provider key when no AI provider can generate a quiz', async () => {
  await assert.rejects(generateQuizQuestion({
    env: { GEMINI_API_KEY_1: 'gemini-test-key', GROQ_API_KEY_1: 'groq-test-key' },
    geminiRequest: async () => 'not JSON',
    groqRequest: async () => {
      const error = new Error('request failed');
      error.response = { status: 401 };
      throw error;
    },
  }), /Groq: clé API refusée \(HTTP 401\)/);
});
