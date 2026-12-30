function parseResponse(raw) {
  const text = String(raw || '')
    .replace(/```(?:json)?/gi, '')
    .trim();
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error('La réponse IA ne contient pas de JSON');

  const parsed = JSON.parse(json);
  const question = typeof parsed.question === 'string' ? parsed.question.trim() : '';
  const answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
  const options = Array.isArray(parsed.options)
    ? parsed.options.map(option => typeof option === 'string' ? option.trim() : '')
    : [];
  const uniqueOptions = new Set(options.map(option => option.toLocaleLowerCase('fr')));
  const correctIndex = options.findIndex(option => option.toLocaleLowerCase('fr') === answer.toLocaleLowerCase('fr'));

  if (!question || question.length > 300 || !answer
      || question.toLocaleLowerCase('fr').includes(answer.toLocaleLowerCase('fr'))
      || options.length !== 4
      || options.some(option => !option) || uniqueOptions.size !== 4 || correctIndex < 0) {
    throw new Error('Question IA invalide: quatre choix distincts et une bonne réponse sont requis');
  }
  return { question, options, correctIndex };
}

export function validateQuizResponse(raw) {
  return parseResponse(raw);
}
