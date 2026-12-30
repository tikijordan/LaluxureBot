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
      generationConfig: {
        temperature: 1,
        maxOutputTokens: 512,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            question: { type: 'STRING' },
            options: { type: 'ARRAY', items: { type: 'STRING' } },
            answer: { type: 'STRING' },
          },
          required: ['question', 'options', 'answer'],
        },
      },
    },
    { timeout: 15000 }
  );
  const parts = response.data?.candidates?.flatMap(candidate => candidate.content?.parts || []) || [];
  const texts = parts.map(part => part.text).filter(text => typeof text === 'string' && text.trim());
  const jsonText = texts.find(text => text.includes('"question"') && text.includes('"options"'));
  if (jsonText) return jsonText;
  if (texts.length) return texts.join('\n');

  const reason = response.data?.promptFeedback?.blockReason
    || response.data?.candidates?.[0]?.finishReason
    || 'réponse vide';
  throw new Error(`Gemini n'a pas retourné de texte (${reason})`);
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

function getApiKeys(env, name) {
  return [...new Set([
    ...[1, 2, 3, 4, 5].map(index => env[`${name}_${index}`]),
    env[name],
  ].map(key => typeof key === 'string' ? key.trim() : '').filter(Boolean))];
}

function providerError(error) {
  const status = error?.response?.status;
  if (status === 401) return 'clé API refusée (HTTP 401)';
  if (status === 403) return 'accès refusé par le fournisseur (HTTP 403)';
  if (status === 429) return 'quota ou limite de requêtes atteint (HTTP 429)';
  if (status) return `erreur HTTP ${status}`;
  return error?.message || 'réponse invalide';
}

export async function generateQuizQuestion({
  env = process.env,
  geminiRequest = requestGemini,
  groqRequest = requestGroq,
} = {}) {
  const providers = [
    { name: 'Gemini', keys: getApiKeys(env, 'GEMINI_API_KEY'), request: geminiRequest },
    { name: 'Groq', keys: getApiKeys(env, 'GROQ_API_KEY'), request: groqRequest },
  ];
  if (!providers.some(provider => provider.keys.length)) {
    throw new Error('Aucune clé IA configurée pour générer le quiz');
  }

  const topic = TOPICS[randomInt(TOPICS.length)];
  const prompt = `Génère une question de quiz originale en français sur le thème « ${topic} ».
Ne révèle pas la réponse dans la formulation de la question et n'ajoute aucun indice.
Fournis exactement quatre choix distincts et une seule réponse correcte.
Réponds uniquement en JSON avec ce schéma:
{"question":"...","options":["...","...","...","..."],"answer":"..."}
La valeur de answer doit correspondre exactement à l'un des quatre choix.
Respecte exactement les noms de propriétés question, options et answer.`;
  const errors = [];

  for (const provider of providers) {
    for (const [index, key] of provider.keys.entries()) {
      try {
        const generated = validateQuizResponse(await provider.request(prompt, key));
        const shuffled = shuffleOptions(generated.options, generated.correctIndex);
        return { question: generated.question, ...shuffled };
      } catch (error) {
        const detail = providerError(error);
        errors.push(`${provider.name}: ${detail}`);
        console.warn(`[Quiz] ${provider.name} indisponible (${index + 1}/${provider.keys.length}): ${detail}`);
      }
    }
  }

  throw new Error(`Impossible de générer une question IA: ${errors.join('; ')}`);
}
