import axios from 'axios';
import { randomInt } from 'crypto';
import { validateQuizResponse } from './quizFormat.js';

const TOPICS = [
  'sciences et nature',
  'histoire du monde',
  'géographie',
  'culture francophone',
  'arts et littérature',
  'technologie',
  'sport',
  'cinéma et musique',
  'animaux',
  'astronomie',
];

function shuffleOptions(options, correctIndex) {
  const indexed = options.map((text, index) => ({ text, correct: index === correctIndex }));
  for (let i = indexed.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [indexed[i], indexed[j]] = [indexed[j], indexed[i]];
  }
  return {
    options: indexed.map(option => option.text),
    correctIndex: indexed.findIndex(option => option.correct),
  };
}
async function requestGemini(prompt, key) {
  const response = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${key}`,
    {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 1, maxOutputTokens: 512, responseMimeType: 'application/json' },
    },
    { timeout: 15000 }
  );
  return response.data?.candidates?.[0]?.content?.parts?.[0]?.text;
}

async function requestGroq(prompt, key) {
  const response = await axios.post(
    'https://api.groq.com/openai/v1/chat/completions',
    {
      model: 'llama-3.3-70b-versatile',
      messages: [
        { role: 'system', content: 'Tu génères des questions de quiz en français et tu respectes strictement le JSON demandé.' },
        { role: 'user', content: prompt },
      ],
      max_tokens: 512,
      temperature: 1,
      response_format: { type: 'json_object' },
    },
    { headers: { Authorization: `Bearer ${key}` }, timeout: 15000 }
  );
  return response.data?.choices?.[0]?.message?.content;
}

export async function generateQuizQuestion() {
  const geminiKey = process.env.GEMINI_API_KEY_1 || process.env.GEMINI_API_KEY_5;
  const groqKey = process.env.GROQ_API_KEY_1 || process.env.GROQ_API_KEY_5;
  if (!geminiKey && !groqKey) throw new Error('Aucune clé IA configurée pour générer le quiz');

  const topic = TOPICS[randomInt(TOPICS.length)];
  const prompt = `Génère une question de quiz originale en français sur le thème « ${topic} ».
Ne révèle pas la réponse dans la formulation de la question et n'ajoute aucun indice.
Fournis exactement quatre choix distincts et une seule réponse correcte.
Réponds uniquement en JSON avec ce schéma:
{"question":"...","options":["...","...","...","..."],"answer":"..."}
La valeur de answer doit correspondre exactement à l'un des quatre choix.`;
  let lastError;

  if (geminiKey) {
    try {
      const generated = validateQuizResponse(await requestGemini(prompt, geminiKey));
      const shuffled = shuffleOptions(generated.options, generated.correctIndex);
      return { question: generated.question, ...shuffled };
    } catch (error) {
      lastError = error;
      console.warn(`[Quiz] Gemini indisponible ou réponse invalide: ${error.message}`);
    }
  }

  if (groqKey) {
    try {
      const generated = validateQuizResponse(await requestGroq(prompt, groqKey));
      const shuffled = shuffleOptions(generated.options, generated.correctIndex);
      return { question: generated.question, ...shuffled };
    } catch (error) {
      lastError = error;
      console.warn(`[Quiz] Groq indisponible ou réponse invalide: ${error.message}`);
    }
  }

  throw new Error(`Impossible de générer une question IA${lastError ? `: ${lastError.message}` : ''}`);
}
